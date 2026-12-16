// Resumable streams.
//
// A stream has exactly one producer, so the sequence number belongs to the writer,
// not to the database. The old implementation read SELECT MAX(seq) before every
// single chunk — two round trips per token, plus a race it did not need to have.
// Now the sequence is recovered once when the writer opens, and never read again.
//
// Chunks are also batched: "resumable" means a reader never sees a gap or a
// duplicate, not that every token is its own transaction.

import { dbStreamStore, memoryStreamStore } from './streamstore.ts'
import type { StreamStore, SinceResult } from './streamstore.ts'
import type { Adapter } from '../types.ts'

export type Chunk = { seq: number; data: unknown }
export type Since = { chunks: Chunk[]; done: boolean; summary: unknown; nextSeq: number }

export type StreamOptions = {
  store?: StreamStore
  /** Flush the buffer at least this often. Bounds how much a reader can replay. */
  flushMs?: number
  /** Flush early once this many chunks are buffered. At most 1000, so every chunk keeps its own sequence. */
  flushEvery?: number
}

export type Writer = {
  readonly id: string
  write(chunk: unknown): void
  /**
   * Store what is buffered. A write that failed, including one made in the
   * background, rejects here and in `end()`. Nothing after it is stored, because
   * a reader must never see a gap; open a new writer to continue the stream.
   */
  flush(): Promise<void>
  end(summary?: unknown): Promise<void>
}

// A chunk's sequence is its batch plus its position divided by this, so a batch
// holds at most this many chunks before two of them would share a sequence.
const BATCH_CHUNKS = 1000

/**
 * The chunks a cursor has not seen.
 *
 * A whole number is the next batch to read, which is what `nextSeq` returns. A
 * fraction is the sequence of one chunk inside a batch, so reading resumes after it.
 */
const expand = (r: SinceResult, from: number): Since => {
  const batch = Math.floor(from)
  const seen = from === batch ? -1 : Math.round((from - batch) * BATCH_CHUNKS)
  return {
    chunks: r.batches.flatMap((b) =>
      b.chunks.flatMap((data, i) =>
        b.seq === batch && i <= seen ? [] : [{ seq: b.seq + i / BATCH_CHUNKS, data }],
      ),
    ),
    done: r.done,
    summary: r.summary,
    nextSeq: r.nextSeq,
  }
}

export async function createStreams(store: StreamStore = memoryStreamStore(), o: StreamOptions = {}) {
  const flushMs = o.flushMs ?? 50
  const wanted = o.flushEvery ?? 32
  // No length reaches NaN, so it would let a batch grow past BATCH_CHUNKS.
  const flushEvery = Number.isNaN(wanted) ? 32 : Math.min(BATCH_CHUNKS, wanted)

  // The table is created on first use, not at construction. An app that never
  // streams should not find a stream table in its database.
  let inited: Promise<void> | null = null
  // A failure is not kept: a database that was briefly away must not leave every
  // later stream of this process failing with it.
  const ensure = (): Promise<void> =>
    (inited ??= store.init().catch((error: unknown) => {
      inited = null
      throw error
    }))

  return {
    store,

    async open(id: string): Promise<Writer> {
      await ensure()
      // The only sequence read there is: once, at open, so a writer that restarts
      // mid-stream continues after what is already durable instead of overwriting it.
      let seq = await store.head(id)
      let buffer: unknown[] = []
      let timer: NodeJS.Timeout | null = null
      let chain: Promise<void> = Promise.resolve()

      const flushNow = (): Promise<void> => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (!buffer.length) return chain
        const batch = buffer
        const at = seq++
        buffer = []
        // Once an append rejects the chain stays rejected, which skips every later
        // batch and hands the error to whoever awaits flush() or end(). Nobody
        // awaits a background flush, so the rejection is marked as handled here.
        chain = chain.then(() => store.append(id, at, batch))
        chain.catch(() => {})
        return chain
      }

      return {
        id,
        write(chunk) {
          buffer.push(chunk)
          if (buffer.length >= flushEvery) {
            void flushNow()
            return
          }
          timer ??= setTimeout(() => {
            void flushNow()
          }, flushMs)
        },
        flush: flushNow,
        async end(summary = null) {
          await flushNow()
          await store.markEnd(id, seq++, summary)
        },
      }
    },

    async since(id: string, fromSeq = 0): Promise<Since> {
      await ensure()
      return expand(await store.since(id, Math.floor(fromSeq)), fromSeq)
    },

    /**
     * Live tail. The reader is woken by the writer — on this instance through the
     * store's own bus, and on another through the database's notification channel
     * where the driver has one. The poll underneath is the fallback for the case
     * where neither reached: a store that cannot notify at all, or a notification
     * lost while a listener connection was down.
     *
     * `fromSeq` is either the `nextSeq` of `since()` or the fractional sequence of
     * the last chunk received, after which reading resumes.
     */
    async *tail(
      id: string,
      fromSeq = 0,
      opt: { pollMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
    ): AsyncGenerator<Chunk> {
      // How long to wait before reading again when nobody has said anything.
      //
      // A store that can reach every writer wakes this loop the moment a chunk
      // lands, so the read is a safety net for a missed notification rather than
      // the way news arrives. One that cannot — SQLite, where the database has no
      // way to tell another process — keeps the tight poll, because there the
      // read *is* the mechanism.
      const pollMs = opt.pollMs ?? (store.notifies ? 5_000 : 250)
      const timeoutMs = opt.timeoutMs ?? 30_000
      await ensure()
      let cursor = Math.floor(fromSeq)
      const started = Date.now()

      let wake: (() => void) | null = null
      // Remembered, because most of this loop's time is not spent asleep: a chunk
      // that lands during the read or while the consumer works has nobody to wake.
      let notified = false
      const unsubscribe = store.subscribe(id, () => {
        notified = true
        wake?.()
      })
      // A reader that has gone away must stop this loop where it is sleeping, not
      // at the next thing it would have read. The wait can be seconds long now
      // that a notification is what usually ends it, and a read taken after the
      // caller has finished is a read against a database that may be closing.
      const abort = () => wake?.()
      opt.signal?.addEventListener('abort', abort)
      try {
        for (;;) {
          if (opt.signal?.aborted) return
          notified = false
          const read = await store.since(id, cursor)
          const s = expand(read, fromSeq)
          const last = read.batches.at(-1)
          if (last) cursor = last.seq + 1
          for (const c of s.chunks) yield c
          if (s.done) return
          if (Date.now() - started > timeoutMs)
            throw new Error(`stream "${id}" timed out after ${timeoutMs}ms`)
          if (notified || opt.signal?.aborted) continue
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, pollMs)
            wake = () => {
              clearTimeout(t)
              wake = null
              resolve()
            }
          })
        }
      } finally {
        opt.signal?.removeEventListener('abort', abort)
        unsubscribe()
      }
    },

    /** Drop finished streams past their grace period. Nothing else expires them. */
    async sweep(olderThanMs = 10 * 60_000): Promise<number> {
      await ensure()
      return store.sweep(olderThanMs)
    },
  }
}

export type Streams = Awaited<ReturnType<typeof createStreams>>
export { memoryStreamStore, dbStreamStore } from './streamstore.ts'
export type { StreamStore } from './streamstore.ts'

/**
 * The streams of one database, made once.
 *
 * A stream is about something that lives in a database, so it belongs in that
 * database. Saying so here rather than at each call site is what lets a job in a
 * worker and a reader in a web process meet: given the same tenant adapter they
 * are handed the same `Streams`, which is also what makes the in-process bus
 * work between them when they do share a process.
 *
 * Keyed weakly, because the pool owns the adapter's life and a closed tenant
 * should take its streams with it rather than pin them.
 */
const streamsByAdapter = new WeakMap<Adapter, Promise<Streams>>()

export const streamsOf = (adapter: Adapter): Promise<Streams> => {
  let held = streamsByAdapter.get(adapter)
  if (!held) {
    held = createStreams(dbStreamStore(adapter))
    streamsByAdapter.set(adapter, held)
  }
  return held
}
