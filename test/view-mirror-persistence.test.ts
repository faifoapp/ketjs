import assert from 'node:assert/strict'
import { test } from 'node:test'
import { signal } from '@faifoapp/ketjs-view'
import { createMirror } from '@faifoapp/ketjs-view/mirror'
import type { MirrorProjection, MirrorStorage } from '@faifoapp/ketjs-view/mirror'
import { createIndexedDBStorage } from '@faifoapp/ketjs-view/mirror-indexeddb'

const key = ['messages', { limit: 5, thread: 3 }] as const
const parse = (raw: unknown) => {
  if (typeof raw !== 'string') throw new TypeError('invalid')
  return raw
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

function memory(): MirrorStorage {
  const rows = new Map<string, MirrorProjection>()
  return {
    async read(scope, key) {
      return rows.get(JSON.stringify([scope, key]))
    },
    async write(scope, key, value) {
      rows.set(JSON.stringify([scope, key]), value)
    },
    async remove(scope, key) {
      rows.delete(JSON.stringify([scope, key]))
    },
    async clear() {
      rows.clear()
    },
  }
}

test('only explicit projections cross tabs, canonical keys stay scoped and cold reads miss', async () => {
  const storage = memory()
  const source = createMirror({ scope: () => 'a' })
  const writer = source.persist({ storage })
  assert.equal(await writer.restore(key), false)
  assert.equal(await writer.save(key), false)
  source.seed(key, { name: 'visible', private: 42 })
  assert.equal(await writer.save(key, () => undefined), false)
  assert.equal(await writer.save(key, ({ data }) => ({ data: (data as { name: string }).name })), true)
  const other = createMirror({ scope: () => 'b' })
  assert.equal(await other.persist({ storage }).restore(key), false)
  const tab = createMirror({ scope: () => 'a', staleMs: Infinity })
  const reader = tab.persist({ storage })
  assert.equal(await reader.restore(['messages', { thread: 3, limit: 5 }]), true)
  assert.equal(tab.peek(key), undefined)
  const reading = tab.read({ key: () => key, load: async () => 'live', parse })
  assert.equal(reading.data(), 'visible')
  assert.equal(reading.stale(), true)
  assert.equal(await reader.save(key), false)
  tab.attach(new AbortController().signal)
  await tick()
  assert.equal(reading.data(), 'live')
  assert.equal(reading.stale(), false)
  assert.equal(await reader.invalidate(key), true)
  assert.equal(await storage.read('a', key), undefined)
  tab.dispose()
})

for (const phase of ['staged', 'bound']) {
  test(`snapshots omit ${phase} device fallbacks and retain server answers`, async () => {
    const storage = memory()
    await storage.write('', key, { data: 'device' })
    const source = createMirror({ staleMs: Infinity })
    const cache = source.persist({ storage })
    source.seed(['other'], 'confirmed')
    const read = { key: () => key, load: async () => 'live', parse }
    const bound = phase === 'bound' ? source.read(read) : undefined
    assert.equal(await cache.restore(key), true)
    assert.equal(source.peek(key), phase === 'bound' ? 'device' : undefined)

    const target = createMirror({ staleMs: Infinity })
    const targetCache = target.persist({ storage })
    const reading = target.read(read)
    const snapshot = source.snapshot()
    assert.deepEqual(
      snapshot.entries.map((entry) => entry.key),
      [['other']],
    )
    assert.equal(target.restore(snapshot), 1)
    assert.equal(reading.data(), undefined)
    assert.equal(await targetCache.save(key), false)
    assert.equal(await targetCache.invalidate(key), true)
    assert.equal(reading.data(), undefined)
    target.attach(new AbortController().signal)
    await tick()
    assert.equal(reading.data(), 'live')
    assert.equal(await targetCache.save(key), true)
    await (bound ?? source.read(read)).refetch()
    assert.deepEqual(
      source.snapshot().entries.map((entry) => entry.data),
      ['confirmed', 'live'],
    )
    source.dispose()
    target.dispose()
  })
}

test('a fallback is validated without interrupting a server request, including pages', async () => {
  const storage = memory()
  await storage.write('', key, { data: ['cached'], cursors: [null] })
  const mirror = createMirror()
  const cache = mirror.persist({ storage })
  const server = Promise.withResolvers<string>()
  const reading = mirror.pages({
    key: () => key,
    load: () => server.promise,
    parse: (raw) => parse(raw).toUpperCase(),
    next: () => null,
  })
  mirror.attach(new AbortController().signal)
  assert.equal(await cache.restore(key), true)
  assert.deepEqual(reading.data(), ['CACHED'])
  assert.equal(reading.fetching(), true)
  assert.equal(reading.stale(), true)
  server.resolve('live')
  await tick()
  assert.deepEqual(reading.data(), ['LIVE'])
  assert.equal(reading.fetching(), false)
  assert.equal(await cache.save(key), true)
  assert.deepEqual((await storage.read('', key))?.cursors, [null])
  mirror.dispose()
})

test('late device reads cannot replace live answers, seeds, snapshots or invalidations', async () => {
  for (const action of ['load', 'seed', 'snapshot', 'invalidate', 'tag', 'switch', 'close', 'dispose']) {
    const scope = signal('a')
    const mirror = createMirror({ scope })
    const device = Promise.withResolvers<MirrorProjection>()
    const cache = mirror.persist({ storage: { ...memory(), read: () => device.promise } })
    const reading = mirror.read({ key: () => key, load: async () => 'live', parse, tags: () => ['messages'] })
    const restore = cache.restore(key)
    if (action === 'load') await reading.refetch()
    if (action === 'seed') mirror.seed(key, 'live')
    if (action === 'snapshot')
      mirror.restore({ version: 1, scope: 'a', entries: [{ key, data: 'live', updatedAt: 1, tags: [] }] })
    if (action === 'invalidate') await cache.invalidate(key)
    if (action === 'tag') await mirror.invalidate('messages')
    if (action === 'switch') {
      scope.set('b')
      scope.set('a')
    }
    if (action === 'close') cache.dispose()
    if (action === 'dispose') mirror.dispose()
    device.resolve({ data: 'old' })
    assert.equal(await restore, false, action)
    assert.equal(reading.data(), ['load', 'seed', 'snapshot'].includes(action) ? 'live' : undefined, action)
    mirror.dispose()
  }
})

test('invalidation clears a restored fallback and fences pending writes in order', async () => {
  const storage = memory()
  await storage.write('', key, { data: 'old' })
  const gate = Promise.withResolvers<void>()
  const mirror = createMirror()
  const cache = mirror.persist({
    storage: {
      ...storage,
      async write(...args) {
        await gate.promise
        await storage.write(...args)
      },
    },
  })
  const reading = mirror.read({ key: () => key, load: async () => 'live', parse })
  await cache.restore(key)
  await cache.invalidate(key)
  assert.equal(reading.data(), undefined)
  await reading.refetch()
  const write = cache.save(key)
  const remove = cache.invalidate(key)
  gate.resolve()
  await Promise.all([write, remove])
  assert.equal(await storage.read('', key), undefined)
  assert.equal(await cache.save(key), false)
})

test('malformed storage, blocked IndexedDB and quota failures leave the server path usable', async () => {
  const failure = async () => {
    throw new Error('quota')
  }
  const blocked = {
    open() {
      const request = {} as IDBOpenDBRequest
      queueMicrotask(() => request.onblocked?.call(request, {} as IDBVersionChangeEvent))
      return request
    },
  }
  for (const storage of [
    { read: failure, write: failure, remove: failure, clear: failure },
    { read: async () => ({ data: 42 }), write: failure, remove: failure, clear: failure },
    createIndexedDBStorage({ name: 'blocked', indexedDB: blocked }),
    createIndexedDBStorage({ name: 'unavailable' }),
  ]) {
    const mirror = createMirror()
    const cache = mirror.persist({ storage })
    const reading = mirror.read({ key: () => key, load: async () => 'live', parse })
    assert.equal(await cache.restore(key), false)
    await reading.refetch()
    assert.equal(await cache.save(key), false)
    assert.equal(await cache.invalidate(key), false)
    assert.equal(await cache.clear(), false)
    assert.equal(reading.data(), 'live')
    assert.equal(reading.error(), null)
    mirror.dispose()
  }
})

test('scope changes fence device results even before a reader binds', async () => {
  const scope = signal('first')
  const mirror = createMirror({ scope })
  const device = Promise.withResolvers<MirrorProjection>()
  const cache = mirror.persist({ storage: { ...memory(), read: () => device.promise } })
  const restoring = cache.restore(key)
  scope.set('second')
  scope.set('first')
  device.resolve({ data: 'old' })
  assert.equal(await restoring, false)
  assert.equal(mirror.snapshot().entries.length, 0)
  cache.dispose()
  cache.dispose()
  mirror.dispose()
})
