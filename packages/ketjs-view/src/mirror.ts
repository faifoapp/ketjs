// Mirror: a server-state cache on signals.
//
// The browser holds a mirror of what a server answered, never the truth. Mirror keeps
// those answers by key, shares one request between readers, shows the last answer
// while it asks again, and forgets everything when the scope (user, organization,
// tenant) changes. It performs no I/O of its own: every load and write is a function
// the application passes in, so any HTTP, GraphQL or SDK transport works. Nothing
// loads, polls or listens before attach(), so a server render stays pure.
import type { ReadonlySignal } from './form.ts'
import { share } from './mirror-share.ts'
import { batch, computed, effect, publish, signal, untracked } from './signal.ts'
import type { Signal } from './signal.ts'

/**
 * A JSON key whose first element names the resource: `['orders', { status }]`.
 *
 * @experimental
 */
export type MirrorKey = readonly [string, ...unknown[]]
/** @experimental */
export type MirrorStatus = 'idle' | 'loading' | 'ready' | 'failed'

/** @experimental */
export type MirrorRetry = {
  /** Retries after the first attempt. */
  attempts: number
  /** Wait before retry `attempt` (0-based). Defaults to 500 ms doubling, capped at 30 s. */
  delayMs?: (attempt: number) => number
  /** Whether an error is worth another attempt. Defaults to every error. */
  when?: (error: unknown) => boolean
}

/** @experimental */
export type MirrorOptions = {
  /** Identity the cached data belongs to. A different value drops every entry. */
  scope?: () => string
  /** How long an answer stays fresh. Defaults to 0: stale as soon as it lands. */
  staleMs?: number
  /** How long an unobserved entry is kept. Defaults to five minutes. */
  gcMs?: number
  /** Retry policy for reads. Defaults to none. */
  retry?: MirrorRetry
  /** Refetch observed stale entries when the page becomes visible or the network returns. */
  refetchOn?: { focus?: boolean; reconnect?: boolean }
  /** Keep unchanged parts of a new answer by reference. Defaults to true. */
  structuralSharing?: boolean
}

/** @experimental */
export type MirrorLoadContext = { signal: AbortSignal }

/** @experimental */
export type MirrorReadOptions<K extends MirrorKey, T> = {
  /** Reactive key; null disables the read. */
  key: () => K | null
  load: (key: K, context: MirrorLoadContext) => Promise<unknown>
  /** Validates the payload. A throw is a failed load, never a cached value. */
  parse: (raw: unknown) => T
  tags?: (key: K) => readonly string[]
  staleMs?: number
  /** Refetch while observed and attached. */
  pollMs?: number
  /** Show the previous key's data until the new key has its own. */
  keepPrevious?: boolean
  structuralSharing?: boolean
}

/** @experimental */
export type MirrorReading<T> = {
  data: ReadonlySignal<T | undefined>
  status: ReadonlySignal<MirrorStatus>
  /** A load for the current key is in flight, including a background refetch. */
  fetching: ReadonlySignal<boolean>
  stale: ReadonlySignal<boolean>
  /** data() belongs to the previous key (keepPrevious). */
  previous: ReadonlySignal<boolean>
  /** remove() took this key's answer away, and no newer one has landed. False for a key that never had data. */
  removed: ReadonlySignal<boolean>
  error: ReadonlySignal<unknown>
  updatedAt: ReadonlySignal<number | null>
  /** Load the current key again, superseding a load in flight. */
  refetch(): Promise<void>
  /** Resolves when the current key has no load in flight. */
  settled(): Promise<void>
  dispose(): void
}

/** @experimental */
export type MirrorPagesOptions<K extends MirrorKey, C, P> = Omit<
  MirrorReadOptions<K, P>,
  'load' | 'parse'
> & {
  /** The first page is loaded with a null cursor. */
  load: (key: K, cursor: C | null, context: MirrorLoadContext) => Promise<unknown>
  parse: (raw: unknown) => P
  /** The cursor after `last`, or null when there is no further page. */
  next: (last: P, pages: readonly P[]) => C | null | undefined
}

/** @experimental */
export type MirrorPaging<P> = MirrorReading<readonly P[]> & {
  more: ReadonlySignal<boolean>
  loadingMore: ReadonlySignal<boolean>
  loadMore(): Promise<void>
}

/** @experimental */
export type MirrorPatch = {
  /** Replace a cached value; skipped when the key has no entry or was removed. */
  update<T>(key: MirrorKey, fn: (current: T | undefined) => T): void
}

/** @experimental */
export type MirrorWriteContext = {
  signal: AbortSignal
  /** Stable across retries of one run(); send it as an Idempotency-Key header. */
  idempotencyKey: string
}

/** @experimental */
export type MirrorWriteOptions<I, R> = {
  run: (input: I, context: MirrorWriteContext) => Promise<R>
  /** Tags whose entries are stale after success; observed ones reload. */
  invalidates?: (input: I, result: R) => readonly string[]
  /** Patch cached entries before run(); rolled back if it fails. */
  optimistic?: (cache: MirrorPatch, input: I) => void
  /** exclusive (default) rejects a run while one is pending; queue runs them in order. */
  concurrency?: 'exclusive' | 'queue'
  retry?: MirrorRetry
}

/** @experimental */
export type MirrorWriteOutcome<R> =
  | { status: 'done'; value: R }
  | { status: 'failed'; error: unknown; rolledBack: boolean }
  | { status: 'rejected' }
  | { status: 'aborted' }

/** @experimental */
export type MirrorWriting<I, R> = {
  run(input: I): Promise<MirrorWriteOutcome<R>>
  pending: ReadonlySignal<boolean>
  error: ReadonlySignal<unknown>
  /** Abort runs in flight; their outcome is 'aborted'. */
  dispose(): void
}

/** @experimental */
export type MirrorSnapshotEntry = {
  key: MirrorKey
  data: unknown
  updatedAt: number | null
  tags: readonly string[]
  cursors?: readonly unknown[]
}

/**
 * JSON handoff of cached answers, for example from a server render to the browser.
 *
 * @experimental
 */
export type MirrorSnapshot = { version: 1; scope: string; entries: MirrorSnapshotEntry[] }

/**
 * A tag, or a predicate over an entry's tags and key.
 *
 * @experimental
 */
export type MirrorMatch = string | ((tags: readonly string[], key: MirrorKey) => boolean)

/** @experimental */
export type MirrorPrefetchOptions<K extends MirrorKey, T> = Omit<
  MirrorReadOptions<K, T>,
  'key' | 'keepPrevious' | 'pollMs'
> & { key: K }

/** @experimental */
export type MirrorProjection = {
  data: unknown
  tags?: readonly string[]
  cursors?: readonly unknown[]
}

/** @experimental */
export type MirrorStorage = {
  read(scope: string, key: MirrorKey): Promise<MirrorProjection | undefined>
  write(scope: string, key: MirrorKey, value: MirrorProjection): Promise<void>
  remove(scope: string, key: MirrorKey): Promise<void>
  /** Remove every answer of one scope, or only those `select` accepts. */
  clear(scope: string, select?: (tags: readonly string[], key: MirrorKey) => boolean): Promise<void>
}

/**
 * A point in time taken with capture(). It holds no data and is valid in one Mirror only.
 *
 * @experimental
 */
export type MirrorCapture = { readonly scope: string }

/** @experimental */
export type MirrorSaveOptions = {
  /** Return undefined to skip the write. */
  project?: (value: MirrorProjection) => MirrorProjection | undefined
  /**
   * Taken before the read. Refuses the save after a scope change, a clear, an invalidation of this key
   * through a controller, a removal of this key or any removal by tag or predicate, and after a time in
   * which the Mirror had no open controller.
   */
  since?: MirrorCapture
}

/** @experimental */
export type MirrorPersistence = {
  /** Offer a stale fallback. A bound reader validates it, even during a load. */
  restore(key: MirrorKey): Promise<boolean>
  /** Copy a confirmed answer. Return undefined from project to skip it. */
  save(key: MirrorKey, options?: MirrorSaveOptions | MirrorSaveOptions['project']): Promise<boolean>
  /** Mark this moment, before starting a read whose answer will be saved. Void once disposed. */
  capture(): MirrorCapture
  /** Remove the stored answer and invalidate this key in the live Mirror. */
  invalidate(key: MirrorKey): Promise<boolean>
  /** Remove matching answers from storage and, as Mirror.remove() does, from the live Mirror. */
  remove(match: MirrorKey | MirrorMatch): Promise<boolean>
  /**
   * Remove every stored answer of this controller's scope and the fallbacks shown from it. Live server
   * answers stay. Works after the scope changed or the controller was disposed.
   */
  clear(): Promise<boolean>
  dispose(): void
}

/** @experimental */
export type Mirror = {
  /** Explicit storage operations bound to the current scope. */
  persist(options: { storage: MirrorStorage }): MirrorPersistence
  read<K extends MirrorKey, T>(options: MirrorReadOptions<K, T>): MirrorReading<T>
  pages<K extends MirrorKey, C, P>(options: MirrorPagesOptions<K, C, P>): MirrorPaging<P>
  write<I, R>(options: MirrorWriteOptions<I, R>): MirrorWriting<I, R>
  /** Mark matching entries stale; observed ones reload while attached. */
  invalidate(match: MirrorMatch): Promise<void>
  /**
   * Forget the answers of a key, a tag or a predicate, including restored ones, and drop their loads.
   * Readers get no data and `removed()`; nothing reloads until a reader or invalidate() asks again.
   * Returns how many entries lost an answer or a load.
   */
  remove(match: MirrorKey | MirrorMatch): number
  /** Load a key now, attached or not; for server renders and route preloading. */
  prefetch<K extends MirrorKey, T>(options: MirrorPrefetchOptions<K, T>): Promise<void>
  peek<T>(key: MirrorKey): T | undefined
  /** Store an answer the application already holds. It is trusted, not parsed. */
  seed<T>(key: MirrorKey, value: T, options?: { updatedAt?: number; tags?: readonly string[] }): void
  snapshot(): MirrorSnapshot
  /** Adopt a snapshot taken in the same scope; its data is parsed by the read that binds it. */
  restore(snapshot: MirrorSnapshot): number
  /** Start loading, polling, refetch listeners and GC until lifetime aborts. */
  attach(lifetime: AbortSignal): void
  readonly attached: ReadonlySignal<boolean>
  dispose(): void
}

type Timer = ReturnType<typeof setTimeout>

type PagesState = {
  cursors: unknown[]
  next: (last: unknown, pages: readonly unknown[]) => unknown
  loadPage: (cursor: unknown, signal: AbortSignal) => Promise<unknown>
  parsePage: (raw: unknown) => unknown
}

type Entry = {
  key: MirrorKey
  hash: string
  kind: 'read' | 'pages' | null
  data: Signal<unknown>
  error: Signal<unknown>
  status: Signal<MirrorStatus>
  fetching: Signal<boolean>
  stale: Signal<boolean>
  removed: Signal<boolean>
  updatedAt: Signal<number | null>
  tags: readonly string[]
  observers: number
  /** Readers that fall back on this answer (keepPrevious). It stays reachable for remove() and clear(). */
  shown: number
  load: ((signal: AbortSignal) => Promise<unknown>) | null
  parse: ((raw: unknown) => unknown) | null
  pages: PagesState | null
  persisted: boolean
  invalidated: boolean
  restored: {
    persisted?: boolean
    data: unknown
    updatedAt: number | null
    cursors?: readonly unknown[]
  } | null
  staleMs: number
  sharing: boolean
  // `startedAt` marks a load of the whole entry, not of one more page.
  inflight: {
    promise: Promise<void>
    controller: AbortController
    startedAt?: number
    /** Dropped by remove(): its answer is void, its own error is still news. */
    removed?: boolean
  } | null
  staleTimer: Timer | null
  gcTimer: Timer | null
  /** Changes on every write to data, even one that keeps the same reference. */
  revision: number
  // Counted, so a load can tell that its answer was outdated when it landed.
  invalidations: number
  /** Patches of unsettled writes since the last confirmed answer, oldest first. */
  patches: Undo[]
  /** The data misses an answer: a patch dropped a load, or could not be undone on its own. */
  unsettled: boolean
}

/** Storage work of one scope, shared by every controller of the Mirror. */
type Device = {
  writes: Map<string, Promise<boolean>>
  clearing: Promise<boolean> | null
  /** The sequence number of the last clear(). */
  clearedAt: number
}

type Undo = {
  entry: Entry
  before: { data: unknown; status: MirrorStatus; revision: number }
  revision: number
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

function canonical(value: unknown, path: string): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map((item, i) => canonical(item, `${path}[${i}]`))
  if (isPlain(value)) {
    const out: Record<string, unknown> = {}
    for (const name of Object.keys(value).sort()) {
      if (value[name] !== undefined) out[name] = canonical(value[name], `${path}.${name}`)
    }
    return out
  }
  throw new TypeError(`A Mirror key holds JSON values only; ${path} is not one`)
}

/** Object keys are sorted, so `{ a, b }` and `{ b, a }` name the same entry. */
function hashKey(key: MirrorKey): string {
  if (!Array.isArray(key) || typeof key[0] !== 'string')
    throw new TypeError('A Mirror key is an array whose first element names the resource')
  return JSON.stringify(canonical(key, 'key'))
}

// About 24.8 days in milliseconds; a longer timer fires at once.
const MAX_TIMER = 2_147_483_647

const later = (fn: () => void, ms: number): Timer => {
  const timer = setTimeout(fn, Math.min(ms, MAX_TIMER))
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = later(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })

const shouldRetry = (
  policy: MirrorRetry | undefined,
  error: unknown,
  attempt: number,
): policy is MirrorRetry => !!policy && attempt < policy.attempts && (policy.when ?? (() => true))(error)

const retryDelay = (policy: MirrorRetry, attempt: number): number =>
  (policy.delayMs ?? ((n) => Math.min(30_000, 500 * 2 ** n)))(attempt)

// randomUUID exists only in secure contexts; getRandomValues exists everywhere.
function newIdempotencyKey(): string {
  const crypto = globalThis.crypto
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** @experimental */
export function createMirror(options: MirrorOptions = {}): Mirror {
  const defaultStaleMs = options.staleMs ?? 0
  const gcMs = options.gcMs ?? 300_000
  const defaultSharing = options.structuralSharing ?? true
  const scopeOf = options.scope ?? (() => '')
  const entries = new Map<string, Entry>()
  const attached = signal(false)
  const writeControllers = new Set<AbortController>()
  let listeners: AbortController | null = null
  let activeScope: string | null = null
  let scopeEpoch = 0
  let disposed = false
  let revisions = 0
  let sequence = 0
  // The last removal that may concern any key: by tag or predicate, or one nobody could watch.
  let filteredAt = 0
  // The last removal or stored invalidation by key hash. Kept apart from the entries, because the key
  // may have none yet, or lose it to GC, while an older answer is still on its way.
  const fences = new Map<string, number>()
  const captures = new WeakMap<MirrorCapture, { epoch: number; sequence: number }>()
  let devices: Map<string, Device> | undefined
  let stopStorageScope: (() => void) | undefined
  let storageUsers = 0

  const clearTimers = (entry: Entry) => {
    if (entry.staleTimer) clearTimeout(entry.staleTimer)
    if (entry.gcTimer) clearTimeout(entry.gcTimer)
    entry.staleTimer = entry.gcTimer = null
  }

  const forget = (entry: Entry) => {
    entry.inflight?.controller.abort()
    entry.inflight = null
    clearTimers(entry)
  }

  const fence = (hash: string) => {
    // Forgetting old fences refuses every capture they could have refused.
    if (fences.size >= 1_000) {
      fences.clear()
      filteredAt = sequence
    }
    fences.set(hash, ++sequence)
  }

  // A different scope never sees the previous one's data: drop it all, loads included.
  const enterScope = (scope: string) => {
    if (activeScope !== null && activeScope !== scope) {
      activeScope = scope
      scopeEpoch++
      for (const entry of entries.values()) forget(entry)
      entries.clear()
      for (const controller of [...writeControllers]) controller.abort()
    }
    activeScope = scope
  }

  const entryFor = (key: MirrorKey, scope: string): Entry => {
    const hash = hashKey(key)
    enterScope(scope)
    let entry = entries.get(hash)
    if (!entry) {
      entry = {
        key,
        hash,
        kind: null,
        data: signal<unknown>(undefined),
        error: signal<unknown>(null),
        status: signal<MirrorStatus>('idle'),
        fetching: signal(false),
        stale: signal(false),
        removed: signal(false),
        updatedAt: signal<number | null>(null),
        tags: [],
        observers: 0,
        shown: 0,
        load: null,
        parse: null,
        pages: null,
        restored: null,
        persisted: false,
        invalidated: false,
        staleMs: defaultStaleMs,
        sharing: defaultSharing,
        inflight: null,
        staleTimer: null,
        gcTimer: null,
        revision: 0,
        invalidations: 0,
        patches: [],
        unsettled: false,
      }
      entries.set(hash, entry)
    }
    return entry
  }

  const isStale = (entry: Entry): boolean => {
    const at = entry.updatedAt.peek()
    return entry.stale.peek() || at === null || Date.now() - at >= entry.staleMs
  }

  const needsLoad = (entry: Entry): boolean =>
    !entry.inflight && !!entry.load && (entry.data.peek() === undefined || isStale(entry))

  const scheduleStale = (entry: Entry) => {
    if (entry.staleTimer) clearTimeout(entry.staleTimer)
    entry.staleTimer = null
    const at = entry.updatedAt.peek()
    if (!attached.peek() || at === null || entry.stale.peek() || !Number.isFinite(entry.staleMs)) return
    const remaining = entry.staleMs - (Date.now() - at)
    if (remaining <= 0) entry.stale.set(true)
    else
      entry.staleTimer = later(() => {
        entry.staleTimer = null
        if (remaining > MAX_TIMER) scheduleStale(entry)
        else entry.stale.set(true)
      }, remaining)
  }

  const scheduleGc = (entry: Entry, remaining = gcMs) => {
    if (entry.gcTimer) clearTimeout(entry.gcTimer)
    entry.gcTimer = null
    if (!attached.peek() || entry.observers > 0 || entry.shown > 0 || !Number.isFinite(remaining)) return
    if (entries.get(entry.hash) !== entry) return
    entry.gcTimer = later(() => {
      entry.gcTimer = null
      if (entry.observers > 0 || entry.shown > 0 || entries.get(entry.hash) !== entry) return
      if (remaining > MAX_TIMER) return scheduleGc(entry, remaining - MAX_TIMER)
      forget(entry)
      entries.delete(entry.hash)
    }, remaining)
  }

  const retain = (entry: Entry) => {
    entry.observers++
    if (entry.gcTimer) clearTimeout(entry.gcTimer)
    entry.gcTimer = null
  }

  const release = (entry: Entry) => {
    entry.observers = Math.max(0, entry.observers - 1)
    if (entry.observers === 0) scheduleGc(entry)
  }

  const commit = (
    entry: Entry,
    value: unknown,
    updatedAt = Date.now(),
    outdated = false,
    persisted = false,
  ) => {
    // A confirmed answer is a new revision even when sharing keeps the same reference.
    entry.revision = ++revisions
    entry.patches = []
    entry.unsettled = false
    entry.persisted = persisted
    entry.invalidated = outdated
    publish(() => {
      entry.data.set(entry.sharing ? share(entry.data.peek(), value) : value)
      entry.removed.set(false)
      if (!persisted) {
        entry.error.set(null)
        entry.fetching.set(false)
      }
      if (!persisted || entry.status.peek() !== 'failed') entry.status.set('ready')
      entry.updatedAt.set(updatedAt)
      entry.stale.set(persisted || outdated || entry.staleMs <= 0 || Date.now() - updatedAt >= entry.staleMs)
    })
    scheduleStale(entry)
  }

  const fail = (entry: Entry, error: unknown) =>
    publish(() => {
      entry.error.set(error)
      entry.status.set('failed')
      entry.fetching.set(false)
    })

  const reloadable = (entry: Entry): boolean =>
    entries.get(entry.hash) === entry && entry.observers > 0 && attached.peek()

  // One load per entry at a time; force supersedes the one in flight (latest wins).
  const loadEntry = (entry: Entry, force: boolean): Promise<void> => {
    const load = entry.load
    const parse = entry.parse
    if (disposed || !load) return Promise.resolve()
    if (entry.inflight && !force) return entry.inflight.promise
    entry.inflight?.controller.abort()
    const controller = new AbortController()
    const { invalidations } = entry
    publish(() => {
      entry.fetching.set(true)
      if (entry.data.peek() === undefined) entry.status.set('loading')
    })
    const attempt = async (): Promise<void> => {
      // Application code starts on the next microtask, outside any binding effect.
      await undefined
      for (let n = 0; ; n++) {
        let value: unknown
        try {
          const raw = await load(controller.signal)
          if (controller.signal.aborted) return
          value = parse ? parse(raw) : raw
        } catch (error) {
          if (controller.signal.aborted) {
            // A load that removed its own key, on a 403 for example, still says why.
            const aborted = (error as { name?: unknown } | null)?.name === 'AbortError'
            if (inflight.removed && !aborted && entry.removed.peek() && !entry.inflight) fail(entry, error)
            return
          }
          if (shouldRetry(options.retry, error, n)) {
            await pause(retryDelay(options.retry, n), controller.signal)
            if (controller.signal.aborted) return
            continue
          }
          fail(entry, error)
          return
        }
        const outdated = entry.invalidations !== invalidations
        commit(entry, value, Date.now(), outdated)
        if (outdated && reloadable(entry)) void loadEntry(entry, true)
        return
      }
    }
    const inflight: NonNullable<Entry['inflight']> = {
      controller,
      promise: Promise.resolve(),
      startedAt: Date.now(),
    }
    inflight.promise = attempt().finally(() => {
      if (entry.inflight === inflight) entry.inflight = null
    })
    entry.inflight = inflight
    return inflight.promise
  }

  // Restored data is parsed by the first read that binds it; a failure means "load it".
  const applyRestored = (entry: Entry) => {
    const restored = entry.restored
    if (!restored) return
    let value: unknown
    try {
      if (entry.kind === 'pages' && entry.pages) {
        if (!Array.isArray(restored.data)) throw new TypeError('restored pages are not an array')
        value = restored.data.map(entry.pages.parsePage)
      } else if (entry.parse) value = entry.parse(restored.data)
      else return
    } catch {
      entry.restored = null
      return
    }
    entry.restored = null
    if (entry.pages) entry.pages.cursors = [...(restored.cursors ?? [])]
    commit(entry, value, restored.updatedAt ?? Date.now(), false, restored.persisted)
  }

  const claim = (entry: Entry, kind: 'read' | 'pages') => {
    if (entry.kind && entry.kind !== kind)
      throw new TypeError(`The Mirror key ${entry.hash} is used by both read() and pages()`)
    entry.kind = kind
  }

  const configureRead = <K extends MirrorKey, T>(
    entry: Entry,
    key: K,
    opts: Omit<MirrorReadOptions<K, T>, 'key'>,
  ) => {
    claim(entry, 'read')
    entry.load = (signal) => opts.load(key, { signal })
    entry.parse = opts.parse
    if (opts.tags) entry.tags = opts.tags(key)
    entry.staleMs = opts.staleMs ?? defaultStaleMs
    entry.sharing = opts.structuralSharing ?? defaultSharing
    applyRestored(entry)
  }

  const configurePages = <K extends MirrorKey, C, P>(
    entry: Entry,
    key: K,
    opts: MirrorPagesOptions<K, C, P>,
  ) => {
    claim(entry, 'pages')
    const state: PagesState = entry.pages ?? {
      cursors: [],
      next: () => null,
      loadPage: () => Promise.resolve(undefined),
      parsePage: (raw) => raw,
    }
    state.next = opts.next as PagesState['next']
    state.parsePage = opts.parse
    state.loadPage = (cursor, signal) => opts.load(key, cursor as C | null, { signal })
    entry.pages = state
    // A refetch reloads as many pages as are loaded now, following next() again.
    entry.load = async (signal) => {
      const pages: unknown[] = []
      const cursors: unknown[] = []
      const wanted = Math.max(1, state.cursors.length)
      let cursor: unknown = null
      for (let i = 0; i < wanted; i++) {
        const page = state.parsePage(await state.loadPage(cursor, signal))
        pages.push(page)
        cursors.push(cursor)
        const after = state.next(page, pages)
        if (after === null || after === undefined) break
        cursor = after
      }
      return { pages, cursors }
    }
    entry.parse = (raw) => {
      const loaded = raw as { pages: unknown[]; cursors: unknown[] }
      state.cursors = loaded.cursors
      return loaded.pages
    }
    if (opts.tags) entry.tags = opts.tags(key)
    entry.staleMs = opts.staleMs ?? defaultStaleMs
    entry.sharing = opts.structuralSharing ?? defaultSharing
    applyRestored(entry)
  }

  type Observer = {
    current: Signal<Entry | null>
    reading: MirrorReading<unknown>
    bound: () => Entry | null
  }

  const observe = <K extends MirrorKey>(
    keyOf: () => K | null,
    configure: (entry: Entry, key: K) => void,
    keepPrevious: boolean,
    pollMs: number | undefined,
  ): Observer => {
    const current = signal<Entry | null>(null)
    const previousEntry = signal<Entry | null>(null)
    let bound: Entry | null = null
    let boundEpoch = scopeEpoch
    let closed = false
    const showPrevious = (entry: Entry | null) => {
      const before = previousEntry.peek()
      if (before === entry) return
      if (entry) entry.shown++
      previousEntry.set(entry)
      if (!before) return
      before.shown--
      scheduleGc(before)
    }
    const stopBinding = effect(() => {
      const key = keyOf()
      const scope = scopeOf()
      const live = attached()
      untracked(() => {
        if (closed) return
        if (disposed) {
          if (bound) release(bound)
          bound = null
          current.set(null)
          showPrevious(null)
          return
        }
        // Before the key: signing out can turn the key null in the same write that changes the scope.
        enterScope(scope)
        const scopeChanged = boundEpoch !== scopeEpoch
        boundEpoch = scopeEpoch
        if (scopeChanged) showPrevious(null)
        const next = key ? entryFor(key, scope) : null
        if (next !== bound) {
          if (bound) {
            if (keepPrevious && !scopeChanged && bound.data.peek() !== undefined) showPrevious(bound)
            release(bound)
          }
          bound = next
          if (next && key) {
            configure(next, key)
            retain(next)
          }
          current.set(next)
        }
        if (next && live && needsLoad(next)) void loadEntry(next, false)
      })
    })
    // Let the previous answer go once this key has its own, or was removed: nothing falls back on it
    // then. An optimistic value has no updatedAt yet, and its rollback needs the previous answer.
    const stopFallback = keepPrevious
      ? effect(() => {
          const entry = current()
          if (!entry) return
          const answered = entry.updatedAt() !== null && entry.data() !== undefined
          if (answered || entry.removed()) untracked(() => showPrevious(null))
        })
      : null
    const stopPolling =
      pollMs && pollMs > 0
        ? effect(() => {
            const entry = current()
            if (!entry || !attached()) return
            const timer = setInterval(
              () => {
                if (!entry.inflight) void loadEntry(entry, false)
              },
              Math.min(pollMs, MAX_TIMER),
            )
            ;(timer as { unref?: () => void }).unref?.()
            return () => clearInterval(timer)
          })
        : null
    const removed = computed(() => current()?.removed() ?? false)
    // A removed answer is gone: the previous key's data must not stand in for it.
    const earlier = () => (keepPrevious && !removed() ? previousEntry()?.data() : undefined)
    const data = computed(() => {
      const value = current()?.data()
      return value !== undefined ? value : earlier()
    })
    const previous = computed(() => current()?.data() === undefined && earlier() !== undefined)
    const status = computed<MirrorStatus>(() => current()?.status() ?? 'idle')
    const fetching = computed(() => current()?.fetching() ?? false)
    const stale = computed(() => current()?.stale() ?? false)
    const error = computed(() => current()?.error() ?? null)
    const updatedAt = computed(() => current()?.updatedAt() ?? null)
    const derived = [data, previous, removed, status, fetching, stale, error, updatedAt]
    const reading: MirrorReading<unknown> = {
      data,
      status,
      fetching,
      stale,
      previous,
      removed,
      error,
      updatedAt,
      refetch: () => (bound && !disposed && !closed ? loadEntry(bound, true) : Promise.resolve()),
      settled: async () => {
        while (bound?.inflight) await bound.inflight.promise
      },
      dispose: () => {
        if (closed) return
        closed = true
        stopBinding()
        stopFallback?.()
        stopPolling?.()
        for (const signal of derived) signal.dispose()
        if (bound) release(bound)
        bound = null
        showPrevious(null)
      },
    }
    return { current, reading, bound: () => bound }
  }

  const patchFor = (undo: Undo[]): MirrorPatch => ({
    update(key, fn) {
      const hash = hashKey(key)
      enterScope(untracked(scopeOf))
      const entry = entries.get(hash)
      if (!entry || entry.removed.peek()) return
      // A load in flight would land on top of the optimistic value; `settle` loads it again.
      if (entry.inflight) entry.unsettled = true
      entry.inflight?.controller.abort()
      entry.inflight = null
      const before = { data: entry.data.peek(), status: entry.status.peek(), revision: entry.revision }
      const after = fn(before.data as never)
      entry.revision = ++revisions
      const step = { entry, before, revision: entry.revision }
      undo.push(step)
      entry.patches.push(step)
      entry.data.set(after)
      entry.fetching.set(false)
      entry.stale.set(true)
      if (after !== undefined) entry.status.set('ready')
    },
  })

  // Restore what this write patched, unless something newer already replaced it. The
  // revision, not the reference, decides: an answer equal to the patch shares its reference.
  const rollback = (undo: Undo[]): boolean => {
    let rolledBack = false
    publish(() => {
      for (const step of [...undo].reverse()) {
        const { entry, before } = step
        if (entry.revision === step.revision) {
          entry.data.set(before.data)
          entry.status.set(before.status)
          entry.revision = before.revision
          rolledBack = true
        } else if (entry.patches.includes(step)) {
          // Another write patched on top: undoing that one now has to undo this one as well.
          const above = entry.patches.find((other) => other.before.revision === step.revision)
          if (above) above.before = before
          entry.unsettled = true
        }
        entry.patches = entry.patches.filter((other) => other !== step)
      }
    })
    return rolledBack
  }

  // After a write: once no other one patches an entry, fetch the answer its data misses. The
  // outcome of an aborted write is unknown, so it asks too.
  const settle = (undo: Undo[], aborted: boolean) => {
    for (const entry of new Set(undo.map((step) => step.entry))) {
      entry.patches = entry.patches.filter((step) => !undo.includes(step))
      if (aborted && !entry.removed.peek()) entry.unsettled = true
      if (entry.patches.length) continue
      if (entry.unsettled && reloadable(entry)) void loadEntry(entry, aborted)
      else if (!entry.inflight && entry.status.peek() === 'loading') publish(() => entry.status.set('idle'))
      entry.unsettled = false
    }
  }

  const invalidate = (match: MirrorMatch): Promise<void> => {
    if (disposed) return Promise.resolve()
    enterScope(untracked(scopeOf))
    const loads: Promise<void>[] = []
    const hits = matching(match)
    publish(() => {
      for (const entry of hits) {
        entry.invalidations++
        entry.invalidated = true
        if (entry.restored?.persisted) entry.restored = null
        entry.stale.set(true)
        if (reloadable(entry)) loads.push(loadEntry(entry, true))
      }
    })
    return Promise.all(loads).then(() => undefined)
  }

  const matching = (match: MirrorKey | MirrorMatch): Entry[] => {
    if (typeof match !== 'string' && typeof match !== 'function') {
      const entry = entries.get(hashKey(match))
      return entry ? [entry] : []
    }
    return [...entries.values()].filter((entry) =>
      typeof match === 'string' ? entry.tags.includes(match) : match(entry.tags, entry.key),
    )
  }

  const forgetData = (entry: Entry) => {
    entry.persisted = false
    entry.revision = ++revisions
    entry.data.set(undefined)
    entry.updatedAt.set(null)
    entry.status.set(entry.fetching.peek() ? 'loading' : 'idle')
    if (entry.pages) entry.pages.cursors = []
  }

  const remove = (match: MirrorKey | MirrorMatch): number => {
    if (disposed) return 0
    enterScope(untracked(scopeOf))
    const hits = untracked(() => matching(match))
    if (typeof match === 'string' || typeof match === 'function') filteredAt = ++sequence
    else fence(hashKey(match))
    let count = 0
    publish(() => {
      for (const entry of hits) {
        if (entry.data.peek() === undefined && !entry.restored && !entry.inflight) continue
        count++
        if (entry.inflight) entry.inflight.removed = true
        forget(entry)
        entry.restored = null
        entry.patches = []
        entry.unsettled = false
        entry.invalidated = true
        entry.fetching.set(false)
        forgetData(entry)
        entry.error.set(null)
        entry.stale.set(false)
        entry.removed.set(true)
        scheduleGc(entry)
      }
    })
    return count
  }

  const persist: Mirror['persist'] = ({ storage }) => {
    if (disposed) throw new Error('This Mirror is disposed')
    // A restore can precede the first reader. Track A -> B -> A even then.
    stopStorageScope ??= effect(() => {
      const current = scopeOf()
      untracked(() => enterScope(current))
    })
    storageUsers++
    const scope = untracked(scopeOf)
    enterScope(scope)
    const epoch = scopeEpoch
    let closed = false
    const active = () => !closed && !disposed && epoch === scopeEpoch && untracked(scopeOf) === scope
    // Serialize device mutations per scope and key, even across controller replacement, and let a
    // removal by scope or filter wait for those running and hold back the ones after it.
    // A slow device read must never hold up an invalidation or server request.
    const held = (devices ??= new Map())
    const device: Device = held.get(scope) ?? { writes: new Map(), clearing: null, clearedAt: 0 }
    held.set(scope, device)
    const { writes } = device
    const mutate = (
      hash: string,
      operation: () => Promise<void>,
      allowed: () => boolean = active,
    ): Promise<boolean> => {
      const result = Promise.all([writes.get(hash), device.clearing]).then(async () => {
        if (!allowed()) return false
        try {
          await operation()
          return allowed()
        } catch {
          return false
        }
      })
      writes.set(hash, result)
      void result.finally(() => {
        if (writes.get(hash) === result) writes.delete(hash)
      })
      return result
    }
    // Runs after every write asked for before it, and before every one asked for after it.
    const clearStorage = (select?: Parameters<MirrorStorage['clear']>[1]): Promise<boolean> => {
      const result = Promise.all([...writes.values(), device.clearing]).then(async () => {
        try {
          await storage.clear(scope, select)
          return true
        } catch {
          return false
        }
      })
      device.clearing = result
      void result.finally(() => {
        if (device.clearing === result) device.clearing = null
      })
      return result
    }

    return {
      async restore(key) {
        if (!active()) return false
        const entry = entryFor(key, scope)
        const { revision } = entry
        const fenced = fences.get(entry.hash)
        const startedAt = sequence
        const available = () =>
          active() &&
          fences.get(entry.hash) === fenced &&
          filteredAt <= startedAt &&
          device.clearedAt <= startedAt &&
          entries.get(entry.hash) === entry &&
          entry.revision === revision &&
          !entry.invalidated &&
          !entry.restored &&
          entry.data.peek() === undefined
        if (!available()) return false
        scheduleGc(entry)
        try {
          await device.clearing
          const previous = writes.get(entry.hash)
          if (previous && !(await previous)) return false
          if (!available()) return false
          const stored = await storage.read(scope, JSON.parse(entry.hash))
          if (!available() || !stored || stored.data === undefined) return false
          if (stored.cursors !== undefined && !Array.isArray(stored.cursors)) return false
          if (
            stored.tags !== undefined &&
            (!Array.isArray(stored.tags) || !stored.tags.every((tag) => typeof tag === 'string'))
          )
            return false
          entry.restored = { data: stored.data, cursors: stored.cursors, updatedAt: 0, persisted: true }
          if (!entry.tags.length && stored.tags) entry.tags = stored.tags
          untracked(() => applyRestored(entry))
          return !!entry.restored || entry.persisted
        } catch {
          return false
        }
      },
      capture() {
        const capture: MirrorCapture = Object.freeze({ scope })
        if (active()) captures.set(capture, { epoch, sequence })
        return capture
      },
      async save(key, saveOptions) {
        if (!active()) return false
        const { project, since } =
          typeof saveOptions === 'function' ? { project: saveOptions } : (saveOptions ?? {})
        const hash = hashKey(key)
        const entry = entries.get(hash)
        if (!entry || entry.persisted || entry.invalidated || entry.patches.length || entry.unsettled)
          return false
        if (since) {
          const taken = captures.get(since)
          if (!taken || taken.epoch !== epoch) return false
          if (Math.max(fences.get(hash) ?? 0, filteredAt, device.clearedAt) > taken.sequence) return false
        }
        const data = entry.data.peek()
        if (data === undefined) return false
        const value = {
          data,
          tags: entry.tags,
          ...(entry.pages ? { cursors: [...entry.pages.cursors] } : {}),
        }
        try {
          const selected = project ? untracked(() => project(value)) : value
          if (selected?.data === undefined) return false
          return mutate(hash, () => storage.write(scope, JSON.parse(hash), selected))
        } catch {
          return false
        }
      },
      async invalidate(key) {
        if (!active()) return false
        const hash = hashKey(key)
        const removal = mutate(hash, () => storage.remove(scope, JSON.parse(hash)))
        fence(hash)
        const entry = entries.get(hash)
        if (entry)
          publish(() => {
            if (entry.persisted) forgetData(entry)
            void invalidate((_tags, candidate) => candidate === entry.key)
          })
        return removal
      },
      async remove(match) {
        const always = () => true
        const live = active()
        if (typeof match !== 'string' && typeof match !== 'function') {
          const hash = hashKey(match)
          const removal = mutate(hash, () => storage.remove(scope, JSON.parse(hash)), always)
          fence(hash)
          if (live) remove(match)
          return removal
        }
        const select = typeof match === 'string' ? (tags: readonly string[]) => tags.includes(match) : match
        const removal = clearStorage(select)
        filteredAt = ++sequence
        if (live) remove(match)
        return removal
      },
      async clear() {
        device.clearedAt = ++sequence
        const cleared = clearStorage()
        if (active())
          publish(() => {
            for (const entry of entries.values()) {
              if (entry.restored?.persisted) entry.restored = null
              if (entry.persisted) forgetData(entry)
            }
          })
        return cleared
      },
      dispose() {
        if (closed) return
        closed = true
        if (--storageUsers === 0) {
          stopStorageScope?.()
          stopStorageScope = undefined
          // Nobody watches the scope from here on: it may change and change back unseen.
          filteredAt = ++sequence
        }
      },
    }
  }

  const detach = () => {
    listeners?.abort()
    listeners = null
    batch(() => {
      for (const entry of entries.values()) {
        clearTimers(entry)
        if (!entry.inflight) continue
        entry.inflight.controller.abort()
        entry.inflight = null
        entry.fetching.set(false)
        if (entry.data.peek() === undefined) entry.status.set('idle')
      }
      attached.set(false)
    })
  }

  const refetchObserved = () => {
    for (const entry of entries.values())
      if (entry.observers > 0 && needsLoad(entry)) void loadEntry(entry, false)
  }

  return {
    attached,
    persist,

    read<K extends MirrorKey, T>(opts: MirrorReadOptions<K, T>): MirrorReading<T> {
      if (disposed) throw new Error('This Mirror is disposed')
      if (typeof opts.parse !== 'function')
        throw new TypeError('A Mirror read needs parse(): validate the payload where it enters')
      return observe(
        opts.key,
        (entry, key) => configureRead(entry, key, opts),
        !!opts.keepPrevious,
        opts.pollMs,
      ).reading as MirrorReading<T>
    },

    pages<K extends MirrorKey, C, P>(opts: MirrorPagesOptions<K, C, P>): MirrorPaging<P> {
      if (disposed) throw new Error('This Mirror is disposed')
      if (typeof opts.parse !== 'function')
        throw new TypeError('Mirror pages need parse(): validate each page where it enters')
      const loadingMore = signal(false)
      const observer = observe(
        opts.key,
        (entry, key) => configurePages(entry, key, opts),
        !!opts.keepPrevious,
        opts.pollMs,
      )
      const reading = observer.reading as MirrorReading<readonly P[]>
      const more = computed(() => {
        const pages = reading.data()
        if (!pages?.length) return false
        const cursor = opts.next(pages[pages.length - 1] as P, pages)
        return cursor !== null && cursor !== undefined
      })
      const loadMore = async (): Promise<void> => {
        const entry = observer.bound()
        if (!entry?.pages || disposed) return
        // A refetch can start while this call waits; append only to the pages it lands.
        while (entry.inflight) {
          await entry.inflight.promise
          if (observer.bound() !== entry || disposed) return
        }
        const state = entry.pages
        const loaded = entry.data.peek() as unknown[] | undefined
        if (!loaded?.length || !state) return
        const revision = entry.revision
        const cursor = state.next(loaded[loaded.length - 1], loaded)
        if (cursor === null || cursor === undefined) return
        const controller = new AbortController()
        publish(() => {
          loadingMore.set(true)
          entry.fetching.set(true)
        })
        const inflight = { controller, promise: Promise.resolve() }
        inflight.promise = (async () => {
          await undefined
          try {
            for (let n = 0; ; n++) {
              let page: unknown
              try {
                page = state.parsePage(await state.loadPage(cursor, controller.signal))
              } catch (error) {
                if (controller.signal.aborted) return
                if (shouldRetry(options.retry, error, n)) {
                  await pause(retryDelay(options.retry, n), controller.signal)
                  if (controller.signal.aborted) return
                  continue
                }
                // The loaded pages stay; error() holds why the next one did not arrive.
                publish(() => {
                  entry.error.set(error)
                  entry.fetching.set(false)
                })
                return
              }
              if (controller.signal.aborted) return
              // Pages written meanwhile (a seed, a restore) are newer than the ones this extends.
              if (entry.revision !== revision) {
                publish(() => entry.fetching.set(false))
                return
              }
              entry.revision = ++revisions
              state.cursors = [...state.cursors, cursor]
              publish(() => {
                entry.data.set([...loaded, page])
                entry.error.set(null)
                entry.fetching.set(false)
              })
              return
            }
          } finally {
            publish(() => loadingMore.set(false))
            if (entry.inflight === inflight) entry.inflight = null
          }
        })()
        entry.inflight = inflight
        return inflight.promise
      }
      const dispose = reading.dispose
      return {
        ...reading,
        more,
        loadingMore,
        loadMore,
        dispose: () => {
          dispose()
          more.dispose()
        },
      }
    },

    write<I, R>(opts: MirrorWriteOptions<I, R>): MirrorWriting<I, R> {
      const pending = signal(false)
      const error = signal<unknown>(null)
      const concurrency = opts.concurrency ?? 'exclusive'
      const controllers = new Set<AbortController>()
      let running = 0
      let tail: Promise<unknown> = Promise.resolve()
      let closed = false

      // State is published outside the `try`, so a view that throws cannot turn a confirmed write
      // into a failed one and send it again.
      const send = async (
        input: I,
        undo: Undo[],
        controller: AbortController,
        sameScope: () => boolean,
      ): Promise<MirrorWriteOutcome<R>> => {
        const failed = (cause: unknown): MirrorWriteOutcome<R> => {
          const rolledBack = rollback(undo)
          publish(() => error.set(cause))
          return { status: 'failed', error: cause, rolledBack }
        }
        const abandoned = () => !sameScope() || controller.signal.aborted
        if (opts.optimistic) {
          const optimistic = opts.optimistic
          let refused: { cause: unknown } | null = null as { cause: unknown } | null
          publish(() => {
            try {
              untracked(() => optimistic(patchFor(undo), input))
            } catch (cause) {
              refused = { cause }
            }
          })
          if (refused) return failed(refused.cause)
        }
        const idempotencyKey = newIdempotencyKey()
        for (let n = 0; ; n++) {
          if (abandoned()) return { status: 'aborted' }
          let value: R
          try {
            value = await untracked(() => opts.run(input, { signal: controller.signal, idempotencyKey }))
          } catch (cause) {
            if (abandoned()) return { status: 'aborted' }
            if (!shouldRetry(opts.retry, cause, n)) return failed(cause)
            await pause(retryDelay(opts.retry, n), controller.signal)
            continue
          }
          // A transport that ignores the signal may still answer; the write was abandoned.
          if (abandoned()) return { status: 'aborted' }
          publish(() => error.set(null))
          publish(() => {
            for (const tag of opts.invalidates?.(input, value) ?? []) void invalidate(tag)
          })
          return { status: 'done', value }
        }
      }

      const execute = async (input: I, scope: string, epoch: number): Promise<MirrorWriteOutcome<R>> => {
        const controller = new AbortController()
        const undo: Undo[] = []
        const sameScope = () => {
          enterScope(untracked(scopeOf))
          return activeScope === scope && scopeEpoch === epoch
        }
        let outcome: MirrorWriteOutcome<R> = { status: 'aborted' }
        try {
          if (disposed || closed || !sameScope()) return outcome
          controllers.add(controller)
          writeControllers.add(controller)
          outcome = await send(input, undo, controller, sameScope)
          return outcome
        } finally {
          controllers.delete(controller)
          writeControllers.delete(controller)
          settle(undo, outcome.status === 'aborted')
          running--
          publish(() => pending.set(running > 0))
        }
      }

      return {
        pending,
        error,
        run(input: I): Promise<MirrorWriteOutcome<R>> {
          if (disposed || closed) return Promise.resolve({ status: 'aborted' })
          const scope = untracked(scopeOf)
          enterScope(scope)
          const epoch = scopeEpoch
          if (concurrency === 'exclusive' && running > 0) return Promise.resolve({ status: 'rejected' })
          running++
          publish(() => pending.set(true))
          if (concurrency === 'exclusive') return execute(input, scope, epoch)
          const result = tail.then(() => execute(input, scope, epoch))
          tail = result.catch(() => undefined)
          return result
        },
        dispose() {
          closed = true
          for (const controller of controllers) controller.abort()
        },
      }
    },

    invalidate,
    remove,

    async prefetch<K extends MirrorKey, T>(opts: MirrorPrefetchOptions<K, T>): Promise<void> {
      if (disposed) return
      const entry = entryFor(opts.key, untracked(scopeOf))
      untracked(() => configureRead(entry, opts.key, opts))
      if (needsLoad(entry)) await loadEntry(entry, false)
      else if (entry.inflight) await entry.inflight.promise
      if (entry.observers === 0) scheduleGc(entry)
    },

    peek<T>(key: MirrorKey): T | undefined {
      const hash = hashKey(key)
      enterScope(untracked(scopeOf))
      return entries.get(hash)?.data.peek() as T | undefined
    },

    seed<T>(
      key: MirrorKey,
      value: T,
      seedOptions: { updatedAt?: number; tags?: readonly string[] } = {},
    ): void {
      if (disposed) return
      const entry = entryFor(key, untracked(scopeOf))
      entry.restored = null
      if (seedOptions.tags) entry.tags = seedOptions.tags
      const updatedAt = seedOptions.updatedAt ?? Date.now()
      // A load that started before the value was known would replace it with an older answer.
      const superseded = entry.inflight?.startedAt !== undefined && updatedAt >= entry.inflight.startedAt
      if (superseded) {
        entry.inflight?.controller.abort()
        entry.inflight = null
      }
      commit(entry, value, updatedAt)
      if (superseded && reloadable(entry) && needsLoad(entry)) void loadEntry(entry, false)
      scheduleGc(entry)
    },

    snapshot(): MirrorSnapshot {
      const scope = untracked(scopeOf)
      enterScope(scope)
      const out: MirrorSnapshotEntry[] = []
      for (const entry of entries.values()) {
        const restored = entry.restored
        // A snapshot has no fallback marker. Never promote a device projection to a server answer.
        if (entry.persisted || restored?.persisted) continue
        const data = restored ? restored.data : entry.data.peek()
        if (data === undefined) continue
        const cursors = restored ? restored.cursors : entry.pages?.cursors
        out.push({
          key: entry.key,
          data,
          updatedAt: restored ? restored.updatedAt : entry.updatedAt.peek(),
          tags: entry.tags,
          ...(cursors ? { cursors: [...cursors] } : {}),
        })
      }
      return { version: 1, scope, entries: out }
    },

    restore(snapshot: MirrorSnapshot): number {
      if (disposed) return 0
      if (snapshot?.version !== 1 || !Array.isArray(snapshot.entries) || typeof snapshot.scope !== 'string')
        throw new TypeError('Not a Mirror snapshot')
      const scope = untracked(scopeOf)
      // A snapshot taken for one user or tenant is never adopted by another.
      if (snapshot.scope !== scope) return 0
      let restored = 0
      for (const item of snapshot.entries) {
        const entry = entryFor(item.key, scope)
        if ((!entry.persisted && entry.data.peek() !== undefined) || entry.inflight) continue
        entry.restored = {
          data: item.data,
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null,
          ...(item.cursors ? { cursors: item.cursors } : {}),
        }
        entry.tags = Array.isArray(item.tags) ? item.tags : []
        untracked(() => applyRestored(entry))
        scheduleGc(entry)
        restored++
      }
      return restored
    },

    attach(lifetime: AbortSignal): void {
      if (disposed) throw new Error('This Mirror is disposed')
      if (attached.peek()) throw new Error('This Mirror is already attached; attach it once per lifetime')
      if (lifetime.aborted) return
      listeners = new AbortController()
      const signal = listeners.signal
      const doc = (globalThis as { document?: Document }).document
      if (options.refetchOn?.focus && doc)
        doc.addEventListener(
          'visibilitychange',
          () => {
            if (doc.visibilityState === 'visible') refetchObserved()
          },
          { signal },
        )
      if (options.refetchOn?.reconnect && typeof globalThis.addEventListener === 'function')
        globalThis.addEventListener('online', refetchObserved, { signal })
      lifetime.addEventListener('abort', detach, { once: true, signal })
      batch(() => {
        attached.set(true)
        for (const entry of entries.values()) {
          scheduleStale(entry)
          scheduleGc(entry)
        }
      })
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      stopStorageScope?.()
      stopStorageScope = undefined
      for (const controller of writeControllers) controller.abort()
      listeners?.abort()
      listeners = null
      for (const entry of entries.values()) forget(entry)
      entries.clear()
      attached.set(false)
    },
  }
}
