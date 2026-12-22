// Removing answers: from the live Mirror, from the device copy, and the fence that keeps an answer
// read before a removal from being stored after it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { signal } from '@faifoapp/ketjs-view'
import { createMirror } from '@faifoapp/ketjs-view/mirror'
import type { MirrorKey, MirrorProjection, MirrorStorage } from '@faifoapp/ketjs-view/mirror'
import { createIndexedDBStorage } from '@faifoapp/ketjs-view/mirror-indexeddb'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const text = (raw: unknown) => {
  if (typeof raw !== 'string') throw new TypeError('invalid')
  return raw
}
const thread = (id: string) => ['messages', id] as const

function memory() {
  const rows = new Map<string, MirrorProjection>()
  const storage: MirrorStorage = {
    async read(scope, key) {
      return rows.get(JSON.stringify([scope, key]))
    },
    async write(scope, key, value) {
      rows.set(JSON.stringify([scope, key]), value)
    },
    async remove(scope, key) {
      rows.delete(JSON.stringify([scope, key]))
    },
    async clear(scope, select) {
      for (const [id, value] of rows) {
        const [owner, key] = JSON.parse(id) as [string, MirrorKey]
        if (owner === scope && (!select || select(value.tags ?? [], key))) rows.delete(id)
      }
    },
  }
  return { rows, storage }
}

test('remove forgets one key, tells it from a key that never had data, and does not reload it', async () => {
  const mirror = createMirror({ staleMs: Infinity })
  let loads = 0
  const read = (id: string) =>
    mirror.read({
      key: () => thread(id),
      load: async () => {
        loads++
        return `live ${id}`
      },
      parse: text,
      tags: () => ['messages'],
    })
  const never = read('never')
  assert.deepEqual([never.data(), never.removed()], [undefined, false])
  mirror.seed(thread('a'), 'a')
  mirror.seed(thread('b'), 'b')
  const a = read('a')
  const b = read('b')
  assert.equal(mirror.remove(['messages', 'missing']), 0)
  assert.equal(mirror.remove(thread('never')), 0)
  assert.equal(never.removed(), false)
  assert.equal(mirror.remove(thread('a')), 1)
  assert.equal(mirror.remove(thread('a')), 0)
  assert.deepEqual([a.data(), a.removed(), a.status(), a.updatedAt()], [undefined, true, 'idle', null])
  assert.deepEqual([b.data(), b.removed()], ['b', false])
  assert.equal(mirror.peek(thread('a')), undefined)
  assert.deepEqual(
    mirror.snapshot().entries.map((entry) => entry.data),
    ['b'],
  )
  await tick()
  assert.equal(loads, 0)
  await a.refetch()
  assert.deepEqual([a.data(), a.removed(), a.status()], ['live a', false, 'ready'])
  mirror.dispose()
})

test('remove takes a tag or a predicate', () => {
  const mirror = createMirror()
  for (const id of ['a', 'b']) mirror.seed(thread(id), id, { tags: ['messages'] })
  mirror.seed(['channels'], 'all', { tags: ['channels'] })
  assert.equal(
    mirror.remove((_tags, key) => key[0] === 'messages' && key[1] === 'a'),
    1,
  )
  assert.equal(mirror.peek(thread('b')), 'b')
  assert.equal(mirror.remove('messages'), 1)
  assert.equal(mirror.peek(thread('b')), undefined)
  assert.equal(mirror.peek(['channels']), 'all')
  mirror.dispose()
})

test('an answer requested before the removal never lands', async () => {
  const mirror = createMirror()
  const answers = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  let calls = 0
  const reading = mirror.read({
    key: () => thread('a'),
    load: () => answers[calls++]!.promise,
    parse: text,
  })
  mirror.attach(new AbortController().signal)
  await tick()
  assert.equal(mirror.remove(thread('a')), 1)
  assert.deepEqual([reading.fetching(), reading.removed()], [false, true])
  answers[0]!.resolve('old')
  await tick()
  assert.equal(reading.data(), undefined)
  const again = mirror.invalidate((_tags, key) => key[0] === 'messages')
  answers[1]!.resolve('new')
  await again
  assert.deepEqual([reading.data(), reading.removed()], ['new', false])
  mirror.dispose()
})

test('a load that removes its own key still reports why, without asking again', async () => {
  const mirror = createMirror({ retry: { attempts: 3, delayMs: () => 0 } })
  mirror.seed(thread('a'), 'secret')
  let loads = 0
  const denied = new Error('403')
  const reading = mirror.read({
    key: () => thread('a'),
    load: async () => {
      loads++
      mirror.remove(thread('a'))
      throw denied
    },
    parse: text,
  })
  await reading.refetch()
  mirror.attach(new AbortController().signal)
  await tick()
  await reading.settled()
  assert.ok(loads <= 2)
  const settled = loads
  await tick()
  assert.equal(loads, settled)
  assert.deepEqual(
    [reading.data(), reading.removed(), reading.status(), reading.error(), reading.fetching()],
    [undefined, true, 'failed', denied, false],
  )
  mirror.dispose()
})

test('a removal wins over optimistic patches and over keepPrevious', async () => {
  const mirror = createMirror({ staleMs: Infinity })
  mirror.seed(thread('a'), 'a')
  mirror.seed(thread('b'), 'b')
  const answer = Promise.withResolvers<void>()
  const writing = mirror.write<void, void>({
    run: () => answer.promise,
    optimistic: (cache) => cache.update(thread('a'), () => 'patched'),
  })
  const outcome = writing.run()
  assert.equal(mirror.peek(thread('a')), 'patched')
  mirror.remove(thread('a'))
  answer.reject(new Error('refused'))
  await outcome
  assert.equal(mirror.peek(thread('a')), undefined)
  const late = mirror.write<void, void>({
    run: async () => {},
    optimistic: (cache) => cache.update(thread('a'), () => 'patched'),
  })
  await late.run()
  assert.equal(mirror.peek(thread('a')), undefined)

  const id = signal('b')
  const reading = mirror.read({
    key: () => thread(id()),
    load: async () => 'live',
    parse: text,
    keepPrevious: true,
  })
  mirror.seed(thread('c'), 'c')
  id.set('c')
  mirror.remove(thread('c'))
  assert.deepEqual([reading.data(), reading.previous(), reading.removed()], [undefined, false, true])
  mirror.dispose()
})

for (const phase of ['staged', 'bound', 'late'] as const) {
  test(`a ${phase} device copy is removed with its key`, async () => {
    const { rows, storage } = memory()
    await storage.write('', thread('a'), { data: 'device' })
    const gate = Promise.withResolvers<void>()
    const mirror = createMirror()
    const cache = mirror.persist({
      storage: {
        ...storage,
        async read(...args) {
          const value = await storage.read(...args)
          if (phase === 'late') await gate.promise
          return value
        },
      },
    })
    const open = () => mirror.read({ key: () => thread('a'), load: async () => 'live', parse: text })
    const early = phase === 'bound' ? open() : null
    const restoring = cache.restore(thread('a'))
    if (phase !== 'late') assert.equal(await restoring, true)
    const removal = cache.remove(thread('a'))
    gate.resolve()
    assert.equal(await removal, true)
    assert.equal(await restoring, phase !== 'late')
    const reading = early ?? open()
    assert.equal(reading.data(), undefined)
    assert.equal(reading.removed(), phase !== 'late')
    assert.equal(rows.size, 0)
    assert.equal(await cache.restore(thread('a')), false)
    await reading.refetch()
    assert.equal(await cache.save(thread('a')), true)
    assert.equal(rows.size, 1)
    mirror.dispose()
  })
}

test('a filter also reaches stored answers the Mirror never opened', async () => {
  const { rows, storage } = memory()
  for (const id of ['a', 'b']) await storage.write('one', thread(id), { data: id, tags: ['messages'] })
  await storage.write('one', ['channels'], { data: 'all' })
  await storage.write('two', thread('a'), { data: 'other' })
  const mirror = createMirror({ scope: () => 'one' })
  const cache = mirror.persist({ storage })
  assert.equal(await cache.remove((_tags, key) => key[1] === 'a'), true)
  assert.equal(await cache.restore(thread('a')), false)
  assert.equal(await cache.remove('messages'), true)
  assert.deepEqual([...rows.keys()], ['["one",["channels"]]', '["two",["messages","a"]]'])
  mirror.dispose()
})

test('clear empties one scope after its running writes, keeps the server path and works after the switch', async () => {
  const { rows, storage } = memory()
  await storage.write('b', thread('a'), { data: 'other scope' })
  await storage.write('a', thread('c'), { data: 'device' })
  const gate = Promise.withResolvers<void>()
  const scope = signal('a')
  const mirror = createMirror({ scope })
  const cache = mirror.persist({
    storage: {
      ...storage,
      async write(...args) {
        await gate.promise
        await storage.write(...args)
      },
    },
  })
  const server = Promise.withResolvers<string>()
  const reading = mirror.read({ key: () => thread('c'), load: () => server.promise, parse: text })
  mirror.attach(new AbortController().signal)
  assert.equal(await cache.restore(thread('c')), true)
  assert.equal(reading.data(), 'device')
  mirror.seed(thread('a'), 'a')
  const write = cache.save(thread('a'))
  const clear = cache.clear()
  assert.equal(reading.data(), undefined)
  assert.equal(reading.fetching(), true)
  gate.resolve()
  assert.equal(await write, true)
  assert.equal(await clear, true)
  assert.deepEqual([...rows.keys()], ['["b",["messages","a"]]'])
  server.resolve('live')
  await tick()
  assert.equal(reading.data(), 'live')
  assert.equal(await cache.save(thread('c')), true)
  scope.set('b')
  assert.equal(await cache.save(thread('c')), false)
  assert.equal(await cache.clear(), true)
  assert.deepEqual([...rows.keys()], ['["b",["messages","a"]]'])
  mirror.dispose()
})

test('a failed clear says so, and a custom storage without clear is not reported as cleared', async () => {
  const { storage } = memory()
  const { clear: _, ...old } = storage
  const failing = {
    ...storage,
    clear: async () => {
      throw new Error('blocked')
    },
  }
  for (const held of [failing, old as MirrorStorage]) {
    const mirror = createMirror()
    const cache = mirror.persist({ storage: held })
    assert.equal(await cache.clear(), false)
    assert.equal(await cache.remove('messages'), false)
    mirror.seed(thread('a'), 'a')
    assert.equal(await cache.save(thread('a')), true)
    mirror.dispose()
  }
})

test('save refuses an answer read before a scope change, a clear or a removal', async () => {
  for (const action of ['none', 'switch', 'clear', 'remove', 'invalidate', 'filter', 'foreign'] as const) {
    const { rows, storage } = memory()
    const scope = signal('a')
    const mirror = createMirror({ scope })
    let cache = mirror.persist({ storage })
    const other = createMirror({ scope: () => 'a' })
    mirror.seed(thread('a'), 'before', { tags: ['messages'] })
    const since = action === 'foreign' ? other.persist({ storage }).capture() : cache.capture()
    if (action === 'switch') {
      cache.dispose()
      scope.set('b')
      cache = mirror.persist({ storage })
    }
    if (action === 'clear') await cache.clear()
    if (action === 'remove') await cache.remove(thread('a'))
    if (action === 'invalidate') await cache.invalidate(thread('a'))
    if (action === 'filter') await cache.remove('messages')
    // The read that started before the action ends here.
    mirror.seed(thread('a'), 'old answer', { tags: ['messages'] })
    assert.equal(await cache.save(thread('a'), { since }), action === 'none', action)
    assert.equal(rows.size, action === 'none' ? 1 : 0, action)
    const fresh = cache.capture()
    const project = ({ data }: MirrorProjection) => ({ data: `${data}!` })
    assert.equal(await cache.save(thread('a'), { since: fresh, project }), true, action)
    assert.equal([...rows.values()][0]!.data, 'old answer!')
    mirror.dispose()
    other.dispose()
  }
})

test('a capture taken before a clear is refused even when the save is already queued', async () => {
  const { rows, storage } = memory()
  const mirror = createMirror()
  const cache = mirror.persist({ storage })
  mirror.seed(thread('a'), 'a')
  const since = cache.capture()
  const save = cache.save(thread('a'), { since })
  const clear = cache.clear()
  await Promise.all([save, clear])
  assert.equal(rows.size, 0)
  mirror.dispose()
})

test('a capture is refused after a removal that found no entry', async () => {
  for (const action of [
    'none',
    'other key',
    'key',
    'tag',
    'predicate',
    'invalidate',
    'closed',
    'live',
  ] as const) {
    const { rows, storage } = memory()
    const mirror = createMirror()
    const cache = mirror.persist({ storage })
    // Captured before the first read of this key, so nothing in the Mirror can remember the removal.
    const since = cache.capture()
    if (action === 'other key') await cache.remove(thread('b'))
    if (action === 'key') await cache.remove(thread('a'))
    if (action === 'tag') await cache.remove('messages')
    if (action === 'predicate') await cache.remove((_tags, key) => key[1] === 'a')
    if (action === 'invalidate') await cache.invalidate(thread('a'))
    if (action === 'live') mirror.remove(thread('a'))
    if (action === 'closed') {
      const closed = mirror.persist({ storage })
      closed.dispose()
      await closed.remove(thread('a'))
    }
    mirror.seed(thread('a'), 'old answer', { tags: ['messages'] })
    const kept = action === 'none' || action === 'other key'
    assert.equal(await cache.save(thread('a'), { since }), kept, action)
    assert.equal(rows.size, kept ? 1 : 0, action)
    assert.equal(await cache.save(thread('a'), { since: cache.capture() }), true, action)
    mirror.dispose()
  }
})

test('a removal is remembered after its entry was collected, however many keys follow', async () => {
  const { rows, storage } = memory()
  const mirror = createMirror({ gcMs: 0 })
  const lifetime = new AbortController()
  mirror.attach(lifetime.signal)
  const cache = mirror.persist({ storage })
  mirror.seed(thread('a'), 'a')
  const since = cache.capture()
  mirror.remove(thread('a'))
  await new Promise((resolve) => setTimeout(resolve, 10))
  for (let n = 0; n < 3_000; n++) mirror.remove(thread(`other ${n}`))
  mirror.seed(thread('a'), 'old answer')
  assert.equal(await cache.save(thread('a'), { since }), false)
  assert.equal(rows.size, 0)
  lifetime.abort()
  mirror.dispose()
})

test('a capture does not outlive a gap in which no controller watched the scope', async () => {
  for (const taken of ['before', 'after'] as const) {
    const { rows, storage } = memory()
    const scope = signal('a')
    const mirror = createMirror({ scope })
    const first = mirror.persist({ storage })
    let since = first.capture()
    first.dispose()
    if (taken === 'after') since = first.capture()
    scope.set('b')
    scope.set('a')
    const second = mirror.persist({ storage })
    mirror.seed(thread('a'), 'old answer')
    assert.equal(await second.save(thread('a'), { since }), false, taken)
    assert.equal(rows.size, 0, taken)
    // Handing over without a gap keeps captures valid.
    const kept = second.capture()
    const third = mirror.persist({ storage })
    second.dispose()
    assert.equal(await third.save(thread('a'), { since: kept }), true, taken)
    mirror.dispose()
  }
})

test('a device copy shown through keepPrevious is removed even after its entry was due for collection', async () => {
  for (const action of ['remove', 'filter', 'clear', 'invalidate', 'live'] as const) {
    const { rows, storage } = memory()
    rows.set(JSON.stringify(['', thread('a')]), { data: 'device', tags: ['messages'] })
    const mirror = createMirror({ gcMs: 0 })
    const lifetime = new AbortController()
    mirror.attach(lifetime.signal)
    const cache = mirror.persist({ storage })
    const id = signal('a')
    const reading = mirror.read({
      key: () => thread(id()),
      load: async () => {
        throw new Error('offline')
      },
      parse: text,
      tags: () => ['messages'],
      keepPrevious: true,
    })
    assert.equal(await cache.restore(thread('a')), true)
    id.set('b')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual([reading.data(), reading.previous(), reading.status()], ['device', true, 'failed'])
    if (action === 'remove') assert.equal(await cache.remove(thread('a')), true)
    if (action === 'filter') assert.equal(await cache.remove((_tags, key) => key[1] === 'a'), true)
    if (action === 'clear') assert.equal(await cache.clear(), true)
    if (action === 'invalidate') assert.equal(await cache.invalidate(thread('a')), true)
    if (action === 'live') assert.equal(mirror.remove(thread('a')), 1)
    assert.deepEqual([reading.data(), reading.previous()], [undefined, false], action)
    lifetime.abort()
    mirror.dispose()
  }
})

test('keepPrevious holds an answer only while a reader falls back on it', async () => {
  for (const end of ['answer', 'cached', 'removed', 'dispose'] as const) {
    const mirror = createMirror({ gcMs: 0, staleMs: Infinity })
    const lifetime = new AbortController()
    mirror.attach(lifetime.signal)
    const collected = () => new Promise((resolve) => setTimeout(resolve, 10))
    const answer = Promise.withResolvers<string>()
    const id = signal('a')
    let loads = 0
    const reading = mirror.read({
      key: () => thread(id()),
      load: async (key) => (key[1] === 'a' ? `a${++loads}` : answer.promise),
      parse: text,
      keepPrevious: true,
    })
    await collected()
    if (end === 'cached') mirror.seed(thread('b'), 'b')
    id.set('b')
    if (end !== 'cached') {
      await collected()
      assert.deepEqual(
        [reading.data(), reading.previous(), mirror.peek(thread('a'))],
        ['a1', true, 'a1'],
        end,
      )
    }
    if (end === 'answer') answer.resolve('b')
    if (end === 'removed') mirror.remove(thread('b'))
    if (end === 'dispose') reading.dispose()
    await collected()
    assert.equal(mirror.peek(thread('a')), undefined, end)
    if (end !== 'dispose') {
      id.set('a')
      await collected()
      assert.equal(reading.data(), 'a2', end)
    }
    lifetime.abort()
    mirror.dispose()
  }
})

test('a rolled back optimistic answer falls back on the previous key again', async () => {
  const mirror = createMirror({ gcMs: 0, staleMs: Infinity })
  const lifetime = new AbortController()
  mirror.attach(lifetime.signal)
  mirror.seed(thread('a'), 'a')
  const id = signal('a')
  const reading = mirror.read({
    key: () => thread(id()),
    load: () => new Promise<string>(() => {}),
    parse: text,
    keepPrevious: true,
  })
  id.set('b')
  const answer = Promise.withResolvers<void>()
  const outcome = mirror
    .write<void, void>({
      run: () => answer.promise,
      optimistic: (cache) => cache.update(thread('b'), () => 'patched'),
    })
    .run()
  assert.deepEqual([reading.data(), reading.previous()], ['patched', false])
  await new Promise((resolve) => setTimeout(resolve, 10))
  answer.reject(new Error('refused'))
  await outcome
  assert.deepEqual([reading.data(), reading.previous()], ['a', true])
  lifetime.abort()
  mirror.dispose()
})

// ---- IndexedDB adapter over the few calls it makes. fixtures/mirror-indexeddb.html runs it for real. ----

function database() {
  const rows = new Map<string, unknown>()
  const later = (fn: () => void) => queueMicrotask(fn)
  const factory = {
    open() {
      const request = {} as Record<string, unknown> & { onsuccess?: () => void }
      request['result'] = {
        close() {},
        transaction() {
          const draft = new Map(rows)
          let open = 0
          let aborted = false
          const transaction = {
            error: null as unknown,
            oncomplete: undefined as undefined | (() => void),
            onabort: undefined as undefined | (() => void),
            abort() {
              aborted = true
              later(() => transaction.onabort?.())
            },
            objectStore: () => store,
          }
          const settle = () =>
            later(() => {
              if (open > 0 || aborted) return
              rows.clear()
              for (const [id, value] of draft) rows.set(id, value)
              transaction.oncomplete?.()
            })
          const run = (work: () => unknown) => {
            open++
            const asked = {} as { result: unknown; onsuccess?: () => void }
            later(() => {
              asked.result = work()
              asked.onsuccess?.()
              open--
              settle()
            })
            return asked
          }
          const cursor = () => {
            const ids = [...draft.keys()].sort()
            const asked = {} as { result: unknown; onsuccess?: () => void }
            const step = () => {
              open++
              later(() => {
                const id = ids.shift()
                asked.result =
                  id === undefined
                    ? null
                    : {
                        key: id,
                        primaryKey: id,
                        value: structuredClone(draft.get(id)),
                        delete: () => run(() => draft.delete(id)),
                        continue: step,
                      }
                asked.onsuccess?.()
                open--
                settle()
              })
            }
            step()
            return asked
          }
          const store = {
            get: (id: string) => run(() => structuredClone(draft.get(id))),
            put: (value: unknown, id: string) => {
              const held = structuredClone(value)
              return run(() => void draft.set(id, held))
            },
            delete: (id: string) => run(() => void draft.delete(id)),
            openCursor: cursor,
          }
          return transaction
        },
      }
      later(() => request.onsuccess?.())
      return request as unknown as IDBOpenDBRequest
    },
  }
  return { rows, factory }
}

test('the IndexedDB adapter reads rows written before limits existed and clears one scope', async () => {
  const { rows, factory } = database()
  const old = { data: 'old', tags: ['messages'], cursors: [null] }
  rows.set(JSON.stringify(['a', thread('a')]), old)
  rows.set(JSON.stringify(['a"', thread('a')]), { data: 'neighbour' })
  const storage = createIndexedDBStorage({ name: 'x', indexedDB: factory })
  assert.deepEqual(await storage.read('a', thread('a')), old)
  await storage.write('a', thread('b'), { data: 'b', tags: ['messages'] })
  await storage.write('a', ['channels'], { data: 'all' })
  assert.deepEqual(await storage.read('a', thread('b')), { data: 'b', tags: ['messages'] })
  await storage.clear('a', (tags, key) => tags.includes('messages') && key[1] === 'b')
  assert.equal(await storage.read('a', thread('b')), undefined)
  assert.deepEqual(await storage.read('a', thread('a')), old)
  await storage.clear('a')
  assert.deepEqual([...rows.keys()], [JSON.stringify(['a"', thread('a')])])
})

test('the IndexedDB adapter expires answers by age and deletes them', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rows, factory } = database()
  rows.set(JSON.stringify(['', thread('undated')]), { data: 'unknown age' })
  const storage = createIndexedDBStorage({ name: 'x', indexedDB: factory, maxAgeMs: 1_000 })
  assert.equal(await storage.read('', thread('undated')), undefined)
  assert.equal(rows.size, 0)
  await storage.write('', thread('a'), { data: 'a' })
  t.mock.timers.tick(999)
  await storage.write('', thread('b'), { data: 'b' })
  assert.deepEqual(await storage.read('', thread('a')), { data: 'a' })
  t.mock.timers.tick(1)
  await storage.write('', thread('c'), { data: 'c' })
  assert.deepEqual(
    [...rows.keys()].map((id) => JSON.parse(id)[1][1]),
    ['b', 'c'],
  )
  t.mock.timers.setTime(500_000)
  assert.equal(await storage.read('', thread('c')), undefined, 'a clock set back cannot extend an answer')
})

test('the IndexedDB adapter drops the oldest answers over its limits and refuses one that never fits', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  const { rows, factory } = database()
  const ids = () => [...rows.keys()].map((id) => JSON.parse(id)[1][1]).sort()
  const counted = createIndexedDBStorage({ name: 'x', indexedDB: factory, maxEntries: 2 })
  for (const id of ['z', 'y', 'x']) {
    await counted.write('', thread(id), { data: id })
    t.mock.timers.tick(1)
  }
  assert.deepEqual(ids(), ['x', 'y'])
  await counted.write('', thread('y'), { data: 'again' })
  t.mock.timers.tick(1)
  await counted.write('', thread('w'), { data: 'w' })
  assert.deepEqual(ids(), ['w', 'y'])
  t.mock.timers.setTime(1)
  await counted.write('', thread('v'), { data: 'v' })
  assert.ok(ids().includes('v'), 'the answer just saved stays when the clock was set back')

  rows.clear()
  const sized = createIndexedDBStorage({ name: 'x', indexedDB: factory, maxBytes: 300 })
  for (const id of ['a', 'b', 'c']) {
    await sized.write('', thread(id), { data: 'é'.repeat(50) })
    t.mock.timers.tick(1)
  }
  assert.deepEqual(ids(), ['b', 'c'])
  await assert.rejects(sized.write('', thread('b'), { data: 'x'.repeat(400) }))
  assert.deepEqual(ids(), ['c'], 'the answer it would have replaced is not kept as if it were current')
  assert.throws(() => createIndexedDBStorage({ name: 'x', maxBytes: 0 }), RangeError)
  assert.throws(() => createIndexedDBStorage({ name: 'x', maxAgeMs: Number.NaN }), RangeError)
})
