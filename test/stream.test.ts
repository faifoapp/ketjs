import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { test, type TestContext } from 'node:test'
import {
  bootDeployment,
  createStreams,
  defineDeployment,
  memoryStreamStore,
  type BootedDeployment,
  type StreamStore,
} from '@faifoapp/ketjs'

const collect = async (chunks: AsyncIterable<{ seq: number; data: unknown }>): Promise<unknown[]> => {
  const found: unknown[] = []
  for await (const chunk of chunks) found.push(chunk.data)
  return found
}

/** Two batches: a, b, c as 0, 0.001, 0.002 and d, e as 1, 1.001. */
const twoBatches = async (store: StreamStore): Promise<void> => {
  const writer = await (await createStreams(store)).open('topic')
  for (const value of ['a', 'b', 'c']) writer.write(value)
  await writer.flush()
  for (const value of ['d', 'e']) writer.write(value)
  await writer.end({ count: 5 })
}

test('streams: a chunk sequence resumes strictly after it, a whole number is the next batch', async () => {
  const store = memoryStreamStore()
  await twoBatches(store)
  const streams = await createStreams(store)
  assert.deepEqual(await collect(streams.tail('topic')), ['a', 'b', 'c', 'd', 'e'])
  for (const [from, expected] of [
    [0.001, ['c', 'd', 'e']],
    [0.002, ['d', 'e']],
    [1, ['d', 'e']],
    [1.001, []],
    [2, []],
  ] as const) {
    assert.deepEqual(await collect(streams.tail('topic', from)), expected, `tail from ${from}`)
    const since = await streams.since('topic', from)
    assert.deepEqual(
      since.chunks.map((chunk) => chunk.data),
      expected,
      `since ${from}`,
    )
    assert.equal(since.done, true)
    assert.deepEqual(since.summary, { count: 5 })
  }
})

test('streams: every chunk of a large buffer keeps a sequence of its own', async () => {
  for (const flushEvery of [5_000, Number.NaN]) {
    const streams = await createStreams(memoryStreamStore(), { flushEvery, flushMs: 60_000 })
    const writer = await streams.open('topic')
    for (let round = 0; round < 2; round++) {
      for (let index = 0; index < 1_500; index++) writer.write(index)
      await writer.flush()
    }
    await writer.end()
    const { chunks } = await streams.since('topic')
    assert.equal(chunks.length, 3_000)
    assert.equal(new Set(chunks.map((chunk) => chunk.seq)).size, 3_000, `flushEvery ${flushEvery}`)
  }
})

test('streams: a failed background write is reported by flush and end, and leaves no gap', async () => {
  const backing = memoryStreamStore()
  let failing = true
  const store: StreamStore = {
    ...backing,
    append: async (topic, seq, chunks) => {
      if (failing) throw new Error('database went away')
      await backing.append(topic, seq, chunks)
    },
  }
  const streams = await createStreams(store, { flushEvery: 1 })
  const writer = await streams.open('topic')
  writer.write('lost')
  // The rejection is nobody's to await yet: it must not become an unhandled one.
  await new Promise((resolve) => setTimeout(resolve, 20))
  failing = false
  writer.write('after the gap')
  await assert.rejects(writer.flush(), /database went away/)
  await assert.rejects(writer.end(), /database went away/)
  const held = await streams.since('topic')
  assert.deepEqual(held.chunks, [])
  assert.equal(held.done, false)

  const next = await streams.open('topic')
  next.write('recovered')
  await next.end()
  assert.deepEqual(await collect(streams.tail('topic')), ['recovered'])
})

test('streams: a store that failed to initialise is asked again', async () => {
  let attempts = 0
  const streams = await createStreams({
    ...memoryStreamStore(),
    init: async () => {
      if (attempts++ === 0) throw new Error('database is starting')
    },
  })
  await assert.rejects(streams.open('topic'), /database is starting/)
  await (await streams.open('topic')).end()
  await streams.since('topic')
  assert.equal(attempts, 2)
})

test('streams: a notification that arrives during a read is not lost', async () => {
  const backing = memoryStreamStore()
  const reading = Promise.withResolvers<void>()
  const written = Promise.withResolvers<void>()
  let reads = 0
  const streams = await createStreams({
    ...backing,
    since: async (topic, from) => {
      const held = await backing.since(topic, from)
      if (reads++ === 0) {
        reading.resolve()
        await written.promise
      }
      return { ...held, batches: [...held.batches] }
    },
  })
  const found = collect(streams.tail('topic', 0, { pollMs: 5_000, timeoutMs: 20_000 }))
  await reading.promise
  const writer = await streams.open('topic')
  writer.write('during the read')
  await writer.end()
  const started = Date.now()
  written.resolve()
  assert.deepEqual(await found, ['during the read'])
  assert.ok(Date.now() - started < 2_000, 'the reader slept through the notification')
})

test('streams: a reader that leaves during a read stops without another wait', async () => {
  const gone = new AbortController()
  const backing = memoryStreamStore()
  const streams = await createStreams({
    ...backing,
    since: async (topic, from) => {
      gone.abort()
      return backing.since(topic, from)
    },
  })
  const started = Date.now()
  await collect(streams.tail('topic', 0, { pollMs: 5_000, signal: gone.signal }))
  assert.ok(Date.now() - started < 2_000)
})

const serve = async (
  t: TestContext,
  streamStore: StreamStore,
  streamTimeoutMs?: number,
): Promise<BootedDeployment> => {
  const booted = await bootDeployment(
    defineDeployment({
      name: 'stream_resume',
      modules: [],
      headless: true,
      serve: {
        streamStore,
        resolveStream: async (_ctx, id) => id,
        shutdownGraceMs: 200,
        ...(streamTimeoutMs === undefined ? {} : { streamTimeoutMs }),
      },
    }),
    { env: { KET_SQLITE: ':memory:', KET_LOG: 'null' }, port: 0 },
  )
  t.after(() => booted.close())
  return booted
}

test('stream endpoint: the ids it sends resume strictly after the chunk they name', async (t) => {
  const store = memoryStreamStore()
  await twoBatches(store)
  const booted = await serve(t, store)
  const read = async (query: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${booted.port}/_ket/stream/topic${query}`, { headers })
    assert.equal(response.status, 200)
    const events = [...(await response.text()).matchAll(/id: (\S+)\ndata: (.*)\n/g)]
    return events.map((event) => ({ id: event[1] as string, data: JSON.parse(event[2] as string) as string }))
  }
  const all = await read('')
  assert.deepEqual(
    all.map((event) => event.data),
    ['a', 'b', 'c', 'd', 'e'],
  )
  for (const [index, event] of all.entries()) {
    const rest = all.slice(index + 1)
    assert.deepEqual(await read(`?from=${event.id}`), rest, `from=${event.id}`)
    assert.deepEqual(await read('', { 'last-event-id': event.id }), rest, `Last-Event-ID ${event.id}`)
    // A native EventSource reconnects to the URL it was opened with.
    assert.deepEqual(await read('?from=0', { 'last-event-id': event.id }), rest)
  }
  // Ids sent before 1.1.0-rc.4 named the first chunk of a batch with a bare number.
  assert.deepEqual(await read('', { 'last-event-id': '1' }), all.slice(4))
  // A bare number in the query is the next-batch cursor of since().
  const cursor = (await (await createStreams(store)).since('topic')).nextSeq
  assert.deepEqual(await read('?from=1'), all.slice(3))
  assert.deepEqual(await read(`?from=${cursor}`), [])
  assert.deepEqual(await read('?from=0'), all)
  assert.deepEqual(await read('?from='), all)
})

test('stream endpoint: an unusable cursor is refused before the stream starts', async (t) => {
  const booted = await serve(t, memoryStreamStore())
  const at = `http://127.0.0.1:${booted.port}/_ket/stream/topic`
  for (const [url, headers] of [
    [`${at}?from=latest`, {}],
    [`${at}?from=Infinity`, {}],
    [`${at}?from=-1`, {}],
    [`${at}?from=99999999999`, {}],
    [at, { 'last-event-id': 'latest' }],
  ] as const) {
    const response = await fetch(url, { headers })
    assert.equal(response.status, 400, url)
    assert.equal(((await response.json()) as { code: string }).code, 'E_STREAM_CURSOR')
  }
})

/** One connection that asks for a stream and then reads nothing at all. */
const stalledReader = async (t: TestContext, booted: BootedDeployment): Promise<Socket> => {
  const socket = connect(booted.port, '127.0.0.1')
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  socket.pause()
  await once(socket, 'connect')
  socket.write('GET /_ket/stream/topic HTTP/1.1\r\nhost: localhost\r\n\r\n')
  return socket
}

test('stream endpoint: a reader that stops reading holds back the stream, then loses its connection', async (t) => {
  const store = memoryStreamStore()
  const big = 'x'.repeat(256 * 1024)
  for (let seq = 0; seq < 120; seq++) await store.append('topic', seq, [big])
  await store.markEnd('topic', 120, null)
  let reads = 0
  const booted = await serve(
    t,
    {
      ...store,
      // One batch a read, so the number of reads is how far ahead the server ran.
      since: async (topic, from) => {
        reads++
        const held = await store.since(topic, from)
        return { ...held, batches: held.batches.slice(0, 1), done: from >= 120 }
      },
    },
    400,
  )
  const closed = Promise.withResolvers<void>()
  const socket = await stalledReader(t, booted)
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.ok(reads > 0 && reads < 60, `the server read ${reads} batches for a reader that took none`)
  socket.on('close', () => closed.resolve())
  await new Promise((resolve) => setTimeout(resolve, 500))
  socket.resume()
  await closed.promise
  assert.ok(reads < 120, 'the stalled connection was not dropped')
})
