// What Mirror and a form session show when something else goes wrong meanwhile: overlapping
// optimistic writes, an invalidation or a seed during a load, and a view that throws.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFormSession, defineFormContract, effect } from '@faifoapp/ketjs-view'
import { createMirror } from '@faifoapp/ketjs-view/mirror'
import type { MirrorOptions } from '@faifoapp/ketjs-view/mirror'

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const gate = <T = void>() => Promise.withResolvers<T>()
const FRESH = 1e6

/** One entry, `['o']`, read from a server whose value and answers the test controls. */
const open = (options: MirrorOptions = {}) => {
  const mirror = createMirror({ staleMs: FRESH, ...options })
  const lifetime = new AbortController()
  mirror.attach(lifetime.signal)
  const server = { value: ['server'] as string[], loads: 0 }
  let held: { started: PromiseWithResolvers<void>; answer: PromiseWithResolvers<void> } | null = null
  /** Keep every load that starts from now on unanswered until `release`. */
  const hold = () => {
    const holding = { started: gate(), answer: gate() }
    held = holding
    const release = () => {
      if (held === holding) held = null
      holding.answer.resolve()
    }
    return { started: holding.started.promise, release }
  }
  const source = {
    load: async () => {
      server.loads++
      const value = server.value
      held?.started.resolve()
      await (held ? held.answer.promise : wait(0))
      return value
    },
    parse: (raw: unknown) => raw as string[],
    tags: () => ['o'],
  }
  const read = () => mirror.read({ key: () => ['o'], ...source })
  const prefetch = () => mirror.prefetch({ key: ['o'], ...source })
  /** A write that adds its tag at once and then waits for the test to answer it. */
  const add = (tag: string, invalidates: string[] = []) => {
    const answer = gate()
    const writing = mirror.write<void, void>({
      run: () => answer.promise,
      optimistic: (cache) => cache.update<string[]>(['o'], (list) => [...(list ?? []), tag]),
      invalidates: () => invalidates,
    })
    return { ...answer, writing, outcome: writing.run() }
  }
  return { mirror, server, hold, read, prefetch, add, end: () => lifetime.abort() }
}

/** The errors that surface on their own while `run` works, as a browser would report them. */
const reported = async (run: () => Promise<void>): Promise<string[]> => {
  const held = process.listeners('uncaughtException')
  const seen: string[] = []
  const listen = (error: Error) => void seen.push(error.message)
  process.removeAllListeners('uncaughtException')
  process.on('uncaughtException', listen)
  try {
    await run()
    await wait(5)
  } finally {
    process.off('uncaughtException', listen)
    for (const listener of held) process.on('uncaughtException', listener)
  }
  return seen
}

test('a failed optimistic write on an entry that was still loading loads it again', async () => {
  const { server, hold, read, add, end } = open()
  const load = hold()
  const reading = read()
  await load.started
  const write = add('mine')
  assert.deepEqual(reading.data(), ['mine'])
  write.reject(new Error('refused'))
  const outcome = await write.outcome
  assert.equal(outcome.status === 'failed' && outcome.rolledBack, true)
  assert.equal(reading.data(), undefined)
  assert.equal(reading.status(), 'loading')
  load.release()
  await reading.settled()
  assert.deepEqual([reading.status(), reading.data(), server.loads], ['ready', ['server'], 2])
  end()
})

test('an entry nobody reads is not left loading by the write that dropped its load', async () => {
  const { mirror, hold, prefetch, read, end } = open()
  const load = hold()
  void prefetch()
  await load.started
  const outcome = await mirror
    .write({
      run: async () => Promise.reject(new Error('refused')),
      optimistic: (cache) => cache.update(['o'], (list) => list),
    })
    .run(undefined)
  assert.equal(outcome.status, 'failed')
  const reading = read()
  load.release()
  await reading.settled()
  assert.deepEqual([reading.status(), reading.data()], ['ready', ['server']])
  end()
})

test('a successful optimistic write still loads the answer its patch dropped', async () => {
  const { server, hold, read, add, end } = open()
  const load = hold()
  const reading = read()
  await load.started
  const write = add('mine')
  server.value = ['server', 'mine']
  write.resolve()
  assert.equal((await write.outcome).status, 'done')
  load.release()
  await reading.settled()
  assert.deepEqual([reading.data(), server.loads], [['server', 'mine'], 2])

  // The dropped refetch and one reload, not two, when the write also invalidates the entry.
  void reading.refetch()
  const tagged = add('more', ['o'])
  tagged.resolve()
  await tagged.outcome
  await reading.settled()
  assert.equal(server.loads, 4)
  end()
})

test('overlapping optimistic writes that fail leave no patch behind, in either order', async () => {
  for (const order of ['older first', 'newer first']) {
    const { server, read, add, end } = open()
    const reading = read()
    await reading.settled()
    const [older, newer] = [add('A'), add('B')]
    assert.deepEqual(reading.data(), ['server', 'A', 'B'])
    for (const write of order === 'older first' ? [older, newer] : [newer, older]) {
      write.reject(new Error('refused'))
      await write.outcome
    }
    assert.deepEqual(reading.data(), ['server'], order)
    await reading.settled()
    assert.deepEqual([reading.data(), reading.status()], [['server'], 'ready'])
    assert.equal(server.loads, order === 'older first' ? 2 : 1)
    end()
  }
})

test('a failed patch under a write that succeeds is corrected from the server', async () => {
  const { server, read, add, end } = open()
  const reading = read()
  await reading.settled()
  const [older, newer] = [add('A'), add('B')]
  older.reject(new Error('refused'))
  const outcome = await older.outcome
  assert.equal(outcome.status === 'failed' && outcome.rolledBack, false)
  assert.deepEqual([reading.data(), server.loads], [['server', 'A', 'B'], 1], 'the other patch is kept')
  server.value = ['server', 'B']
  newer.resolve()
  await newer.outcome
  await reading.settled()
  assert.deepEqual([reading.data(), server.loads], [['server', 'B'], 2])
  end()
})

test('a refetch that an optimistic write dropped is started again when the write fails', async () => {
  const { server, read, add, end } = open()
  const reading = read()
  await reading.settled()
  server.value = ['changed']
  void reading.refetch()
  const write = add('mine')
  write.reject(new Error('refused'))
  await write.outcome
  await reading.settled()
  assert.deepEqual([reading.data(), reading.stale(), server.loads], [['changed'], false, 3])
  end()
})

test('an invalidation during a prefetch is kept: the answer is stale and a reader loads again', async () => {
  const { mirror, server, hold, read, prefetch, end } = open()
  const older = hold()
  const first = prefetch()
  await older.started
  server.value = ['new']
  await mirror.invalidate('o')
  // One reader arrives while the older answer is still on its way, as a route does.
  const early = read()
  older.release()
  await first
  await early.settled()
  assert.deepEqual([early.data(), early.stale(), server.loads], [['new'], false, 2])
  early.dispose()

  const newer = hold()
  const second = mirror.invalidate('o').then(prefetch)
  await newer.started
  server.value = ['newest']
  await mirror.invalidate('o')
  newer.release()
  await second
  assert.deepEqual(mirror.peek(['o']), ['new'])
  const late = read()
  await late.settled()
  assert.deepEqual([late.data(), late.stale()], [['newest'], false])
  end()
})

test('a seed replaces the load that started before it', async () => {
  const { mirror, server, hold, read, end } = open()
  const replaced = hold()
  const reading = read()
  await replaced.started
  mirror.seed(['o'], ['pushed'])
  assert.deepEqual([reading.data(), reading.fetching()], [['pushed'], false])
  // The older answer arrives now; a timer runs only after everything it leads to.
  replaced.release()
  await wait(0)
  assert.deepEqual([reading.data(), server.loads], [['pushed'], 1])

  // A seed that says it is older than the load does not.
  void reading.refetch()
  mirror.seed(['o'], ['old'], { updatedAt: Date.now() - 1000 })
  await reading.settled()
  assert.deepEqual(reading.data(), ['server'])
  end()

  // A seed that is stale at once still leads to an answer from the server.
  const eager = open({ staleMs: 0 })
  const outdated = eager.hold()
  const now = eager.read()
  await outdated.started
  eager.mirror.seed(['o'], ['pushed'])
  assert.deepEqual([now.data(), now.fetching()], [['pushed'], true])
  outdated.release()
  await now.settled()
  assert.deepEqual([now.data(), eager.server.loads], [['server'], 2])
  eager.end()
})

test('a view that throws neither fails a load nor hides from the error report', async () => {
  const errors = await reported(async () => {
    const { server, read, end } = open({ retry: { attempts: 2, delayMs: () => 0 } })
    const reading = read()
    const stop = effect(() => {
      if (reading.data()) throw new Error('view bug')
    })
    await reading.settled()
    assert.deepEqual([reading.status(), reading.error(), server.loads], ['ready', null, 1])
    stop()
    end()
  })
  assert.deepEqual(errors, ['view bug'])
})

test('a view that throws never sends a successful write again', async () => {
  const errors = await reported(async () => {
    const { mirror, read, end } = open()
    const reading = read()
    await reading.settled()
    let runs = 0
    let broken = false
    const writing = mirror.write({
      run: async () => ++runs,
      optimistic: (cache) => cache.update<string[]>(['o'], (list) => [...(list ?? []), 'mine']),
      invalidates: () => ['o'],
      retry: { attempts: 3, delayMs: () => 0 },
    })
    const stop = effect(() => {
      reading.stale()
      writing.pending()
      if (broken) throw new Error('view bug')
    })
    broken = true
    assert.deepEqual(await writing.run(undefined), { status: 'done', value: 1 })
    assert.equal(runs, 1)
    assert.equal(writing.pending(), false)
    assert.equal(writing.error(), null)
    await reading.settled()
    assert.deepEqual(reading.data(), ['server'])
    stop()
    end()
  })
  assert.ok(errors.length > 0)
  assert.deepEqual(new Set(errors), new Set(['view bug']))
})

test('a page that lands is kept when the view throws', async () => {
  const errors = await reported(async () => {
    const mirror = createMirror({ staleMs: FRESH })
    const lifetime = new AbortController()
    mirror.attach(lifetime.signal)
    const loaded: unknown[] = []
    const paging = mirror.pages<['p'], number, number>({
      key: () => ['p'],
      load: async (_, cursor) => {
        loaded.push(cursor)
        return (cursor ?? 0) + 1
      },
      parse: (raw) => raw as number,
      next: (last) => (last < 3 ? last : null),
    })
    await paging.settled()
    const stop = effect(() => {
      if ((paging.data()?.length ?? 0) > 1) throw new Error('view bug')
    })
    await paging.loadMore()
    assert.deepEqual([paging.data(), paging.error(), paging.loadingMore()], [[1, 2], null, false])
    stop()
    await paging.loadMore()
    assert.deepEqual(
      [paging.data(), loaded],
      [
        [1, 2, 3],
        [null, 1, 2],
      ],
    )
    lifetime.abort()
  })
  assert.deepEqual(errors, ['view bug'])
})

test('a view that throws leaves a committed form committed', async () => {
  const contract = defineFormContract<{ name: string }>('profile.v1', { fields: { name: { type: 'text' } } })
  const errors = await reported(async () => {
    const sent: string[] = []
    const session = createFormSession(contract, {
      recordId: 'r1',
      revision: '1',
      initial: { name: 'a' },
      transport: async (submission) => {
        sent.push(submission.mutationId)
        return { status: 'committed', accepted: submission.values, revision: '2', value: null }
      },
    })
    const stop = effect(() => {
      if (session.status() !== 'idle') throw new Error('view bug')
    })
    session.set('name', 'b')
    const submitting = session.submit()
    assert.equal((await submitting).status, 'committed')
    assert.deepEqual([session.status(), session.revision(), session.locked()], ['committed', '2', false])
    assert.equal(sent.length, 1)
    stop()
    session.dispose()
  })
  assert.deepEqual(errors, ['view bug', 'view bug'])
})

const DAY = 86_400_000

test('a time longer than a browser timer can hold does not pass at once', async () => {
  const { mirror, read, end } = open({ staleMs: 30 * DAY, gcMs: 30 * DAY })
  const reading = read()
  await reading.settled()
  await wait(10)
  assert.equal(reading.stale(), false)
  reading.dispose()
  await wait(10)
  assert.deepEqual(mirror.peek(['o']), ['server'])
  end()
})

test('a time longer than a browser timer can hold still ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const mirror = createMirror({ staleMs: 30 * DAY, gcMs: 60 * DAY })
  const lifetime = new AbortController()
  mirror.attach(lifetime.signal)
  mirror.seed(['o'], 1)
  const reading = mirror.read({ key: () => ['o'], load: async () => 1, parse: (raw) => raw as number })
  // A day at a time, because one tick arms the next timer only at its end.
  const days = (count: number) => {
    for (let day = 0; day < count; day++) t.mock.timers.tick(DAY)
  }
  days(29)
  assert.equal(reading.stale(), false)
  days(1)
  assert.equal(reading.stale(), true)
  reading.dispose()
  days(59)
  assert.equal(mirror.peek(['o']), 1)
  days(2)
  assert.equal(mirror.peek(['o']), undefined)
  lifetime.abort()
})
