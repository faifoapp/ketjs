import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import {
  bootWorker,
  callFn,
  claimDue,
  compose,
  createQueue,
  defineDeployment,
  defineJob,
  defineModule,
  sqliteAdapter,
  type Adapter,
  type JobContext,
  type WorkerLog,
} from '@faifoapp/ketjs'
import { postgresAdapter } from '@faifoapp/ketjs-postgres'
import { adminUrl, live } from './postgres-live.ts'

/** What a worker does when its database, its tenant or its operator misbehaves. */

const scratch = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-worker-faults-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** An adapter whose statements can be observed or refused, with its identity intact. */
const intercept = (adapter: Adapter, before: (sql: string) => void | Promise<void>): Adapter =>
  new Proxy(adapter, {
    get(target, key) {
      if (key !== 'run' && key !== 'all') return Reflect.get(target, key)
      return async (sql: string, params?: unknown[]) => {
        await before(sql)
        return target[key](sql, params)
      }
    },
  })

const isHeartbeat = (sql: string) => /SET lease_until = \?, updated_at/.test(sql)

const heartbeatWorker = async (t: TestContext, o: { workMs: number; failures: number }) => {
  const file = join(scratch(t), 'jobs.db')
  let failures = 0
  const outcome = { aborted: null as unknown, finished: false }
  const beats = defineModule({
    name: 'beats',
    jobs: {
      work: defineJob({
        input: {},
        idempotent: true,
        handler: async (ctx: JobContext) => {
          await delay(o.workMs, undefined, { signal: ctx.signal }).catch(() => {})
          outcome.aborted = ctx.signal.aborted ? ctx.signal.reason : null
          ctx.signal.throwIfAborted()
          outcome.finished = true
        },
      }),
    },
  })
  const opened = sqliteAdapter(file)
  await opened.open()
  const adapter = intercept(opened, (sql) => {
    if (isHeartbeat(sql) && failures < o.failures) {
      failures += 1
      throw new Error('database is unavailable')
    }
  })
  const logs: WorkerLog[] = []
  const lines: string[] = []
  const worker = await bootWorker(
    defineDeployment({
      name: 'beats_app',
      headless: true,
      modules: [beats],
      serve: { openStore: async () => adapter },
      worker: { queues: { default: 1 }, leaseMs: 3_000 },
    }),
    {
      env: {},
      log: (entry) => logs.push(entry),
      openLog: () => ({
        name: 'lines',
        write: (records) => void lines.push(...records.map((record) => record.event)),
      }),
    },
  )
  t.after(() => worker.close())
  const queue = await createQueue(adapter)
  const { id } = await queue.enqueue('beats.work', {}, { queue: 'default' })
  await worker.drain()
  return { outcome, lines, logs, failed: () => failures, job: await queue.get(id) }
}

test('a heartbeat that fails is logged and retried while the job keeps its lease', async (t) => {
  const run = await heartbeatWorker(t, { workMs: 2_300, failures: 1 })
  assert.equal(run.failed(), 1)
  assert.equal(run.outcome.aborted, null)
  assert.equal(run.outcome.finished, true)
  assert.equal(run.job?.state, 'completed')
  assert.deepEqual(
    run.lines.filter((event) => event === 'job_heartbeat_failed'),
    ['job_heartbeat_failed'],
  )
})

test('a job is aborted when every heartbeat failed until its lease expired', async (t) => {
  const started = Date.now()
  const run = await heartbeatWorker(t, { workMs: 10_000, failures: Infinity })
  const elapsed = Date.now() - started
  assert.match(String(run.outcome.aborted), /lease expired/)
  assert.equal(run.outcome.finished, false)
  assert.ok(elapsed >= 2_900 && elapsed < 6_000, `aborted after ${elapsed} ms of a 3000 ms lease`)
})

test('rescue leaves a lease that was renewed after it looked', async (t) => {
  const adapter = sqliteAdapter(join(scratch(t), 'jobs.db'))
  await adapter.open()
  t.after(() => adapter.close())
  let clock = new Date('2026-12-16T09:00:00Z')
  const now = () => clock
  const owner = await createQueue(adapter, { now })
  for (const maxAttempts of [5, 1]) {
    const { id } = await owner.enqueue('m.work', {}, { queue: `q${maxAttempts}`, maxAttempts })
    await owner.claimBatch(`q${maxAttempts}`, { workerId: 'alive', leaseMs: 1_000 })
    clock = new Date(clock.getTime() + 2_000)
    let renewed = false
    const rescuer = await createQueue(
      intercept(adapter, async (sql) => {
        // Between the rescuer's SELECT and its UPDATE the owner renews.
        if (renewed || !/^UPDATE ket_job SET state = '(retryable|discarded)'/.test(sql)) return
        renewed = true
        assert.equal(await owner.heartbeat(id, 'alive', 60_000), true)
      }),
      { now },
    )
    assert.deepEqual(await rescuer.rescue(), { retried: 0, discarded: 0 })
    assert.equal(renewed, true)
    assert.equal((await owner.get(id))?.state, 'executing')
    assert.equal(await owner.complete(id, 'alive'), true)
  }
})

test('rescue leaves a later attempt by the same worker', async (t) => {
  const adapter = sqliteAdapter(join(scratch(t), 'jobs.db'))
  await adapter.open()
  t.after(() => adapter.close())
  let clock = new Date('2026-12-16T09:00:00Z')
  const now = () => clock
  const queue = await createQueue(adapter, { now })
  const { id } = await queue.enqueue('m.work', {}, { queue: 'default' })
  await queue.claimBatch('default', { workerId: 'w', leaseMs: 1_000 })
  clock = new Date(clock.getTime() + 2_000)
  let again = false
  const rescuer = await createQueue(
    intercept(adapter, async (sql) => {
      if (again || !/^UPDATE ket_job SET state = 'retryable'/.test(sql)) return
      again = true
      await queue.retry(id, new Error('first attempt failed'), clock, 'w')
      // A lease this short has expired again, so only the attempt tells them apart.
      await queue.claimBatch('default', { workerId: 'w', leaseMs: -1_000 })
    }),
    { now },
  )
  assert.deepEqual(await rescuer.rescue(), { retried: 0, discarded: 0 })
  assert.equal((await queue.get(id))?.attempt, 2)
})

test('retrying a job whose unique key is live again is refused with a coded error', async (t) => {
  const adapter = sqliteAdapter(join(scratch(t), 'jobs.db'))
  await adapter.open()
  t.after(() => adapter.close())
  const queue = await createQueue(adapter)
  const options = { queue: 'default', uniqueKey: 'order-1' }
  const first = await queue.enqueue('m.work', {}, options)
  await queue.claimBatch('default', { workerId: 'w' })
  await queue.discard(first.id, new Error('gave up'), 'w')
  const second = await queue.enqueue('m.work', {}, options)
  await assert.rejects(queue.retryNow(first.id), { code: 'E_JOB_UNIQUE_KEY_HELD' })
  assert.equal((await queue.get(first.id))?.state, 'discarded')
  await queue.cancel(second.id)
  assert.equal(await queue.retryNow(first.id), true)
})

test('one broken tenant does not stop the others from being served', async (t) => {
  const dir = scratch(t)
  const names = ['a', 'b', 'c', 'd', 'e', 'f']
  const served: string[] = []
  const work = defineModule({
    name: 'work',
    jobs: { once: defineJob({ input: {}, idempotent: true, handler: async () => {} }) },
  })
  for (const name of names) {
    const adapter = sqliteAdapter(join(dir, `${name}.db`))
    await adapter.open()
    await (await createQueue(adapter)).enqueue('work.once', {}, { queue: 'default' })
    await adapter.close()
  }
  const errors: Array<{ event: string; tenant?: unknown }> = []
  const worker = await bootWorker(
    defineDeployment({
      name: 'tenants_app',
      headless: true,
      modules: [work],
      serve: {
        tenants: {
          list: async () => names,
          exists: async () => true,
          resolve: () => 'a',
          open: async (key) => {
            if (key === 'b') throw new Error('tenant b is down')
            return sqliteAdapter(join(dir, `${key}.db`))
          },
        },
      },
      worker: { queues: { default: 10 } },
    }),
    {
      env: {},
      log: (entry) => void (entry.event === 'completed' && served.push(entry.tenant)),
      openLog: () => ({
        name: 'errors',
        write: (records) => void errors.push(...records.filter((record) => record.level === 'error')),
      }),
    },
  )
  t.after(() => worker.close())
  assert.equal(await worker.runOnce(), 5)
  await worker.drain()
  assert.deepEqual(served.sort(), ['a', 'c', 'd', 'e', 'f'])
  assert.ok(errors.length > 0)
  for (const error of errors) assert.deepEqual([error.event, error.tenant], ['worker_tick_error', 'b'])
})

test('a worker that fails to boot closes what it opened and reports the reason', async () => {
  const closed: string[] = []
  const boot = (openStore: () => Promise<Adapter>, env: Record<string, string> = {}) =>
    bootWorker(
      defineDeployment({
        name: 'failing_boot',
        headless: true,
        modules: [defineModule({ name: 'work' })],
        serve: {
          openStore,
          openLog: () => ({ name: 'test', write: () => {}, close: async () => void closed.push('log') }),
          openTransport: () => ({
            name: 'test',
            send: () => Promise.reject(new Error('nothing is sent')),
            close: async () => {
              closed.push('transport')
              throw new Error('a failed close must not hide the reason')
            },
          }),
        },
        worker: { queues: { default: 1 } },
      }),
      { env },
    )
  const store = async (): Promise<Adapter> => {
    const adapter = sqliteAdapter(':memory:')
    await adapter.open()
    const close = adapter.close.bind(adapter)
    adapter.close = async () => {
      closed.push('store')
      await close()
    }
    return adapter
  }
  await assert.rejects(boot(store, { KET_WORKER_QUEUES: 'default' }), /invalid KET_WORKER_QUEUES/u)
  assert.deepEqual(closed.splice(0), ['store', 'transport', 'log'])
  await assert.rejects(
    boot(async () => {
      throw new Error('store is down')
    }),
    /store is down/u,
  )
  assert.deepEqual(closed, ['transport', 'log'])
})

test('a single datastore still reports its own failure to the caller', async (t) => {
  const adapter = sqliteAdapter(join(scratch(t), 'jobs.db'))
  let broken = false
  const worker = await bootWorker(
    defineDeployment({
      name: 'single_app',
      headless: true,
      modules: [
        defineModule({
          name: 'work',
          jobs: { once: defineJob({ input: {}, idempotent: true, handler: async () => {} }) },
        }),
      ],
      serve: {
        openStore: async () => {
          await adapter.open()
          return intercept(adapter, () => {
            if (broken) throw new Error('database is down')
          })
        },
      },
      worker: { queues: { default: 1 } },
    }),
    { env: { KET_LOG: 'null' } },
  )
  t.after(() => worker.close())
  broken = true
  await assert.rejects(worker.runOnce(), /database is down/)
})

const ticking = defineModule({
  name: 'ticking',
  jobs: {
    first: defineJob({ input: {}, idempotent: true, schedule: { every: '10s' }, handler: async () => {} }),
    second: defineJob({ input: {}, idempotent: true, schedule: { every: '10s' }, handler: async () => {} }),
  },
})

test('a tick whose enqueue fails is fired by the next sweep, and the others are not held up', async (t) => {
  const adapter = sqliteAdapter(join(scratch(t), 'jobs.db'))
  let clock = new Date('2026-12-16T09:00:05Z')
  let refuse = true
  const worker = await bootWorker(
    defineDeployment({
      name: 'ticking_app',
      headless: true,
      modules: [ticking],
      serve: {
        openStore: async () => {
          await adapter.open()
          return new Proxy(adapter, {
            get(target, key) {
              if (key !== 'tx') return Reflect.get(target, key)
              return <T>(fn: (tx: Adapter) => Promise<T>) =>
                target.tx((tx) =>
                  fn({
                    ...tx,
                    run: async (sql, params = []) => {
                      if (refuse && /INSERT INTO ket_job/.test(sql) && params[1] === 'ticking.first')
                        throw new Error('enqueue failed')
                      return tx.run(sql, params)
                    },
                  }),
                )
            },
          })
        },
      },
      worker: { queues: { default: 1 } },
    }),
    { env: { KET_LOG: 'null' }, now: () => clock },
  )
  t.after(() => worker.close())
  assert.equal(await worker.sweepSchedules(), 0)
  clock = new Date('2026-12-16T09:00:15Z')
  assert.equal(await worker.sweepSchedules(), 1, 'the second schedule fired')
  refuse = false
  assert.equal(await worker.sweepSchedules(), 1, 'the first tick was not lost')
  assert.equal(await worker.sweepSchedules(), 0)
  const rows = await adapter.all('SELECT job, unique_key FROM ket_job ORDER BY job')
  assert.deepEqual(
    rows.map((row) => row.job),
    ['ticking.first', 'ticking.second'],
  )
})

test('a claim made inside a transaction rolls back with it', async (t) => {
  const adapter = sqliteAdapter(join(scratch(t), 'jobs.db'))
  await adapter.open()
  t.after(() => adapter.close())
  const manifest = compose([ticking], { headless: true })
  const at = (second: string) => ({ now: new Date(`2026-12-16T09:00:${second}Z`), timezone: 'UTC' })
  await claimDue(adapter, manifest, at('05'))
  const failed = adapter.tx(async (tx) => {
    assert.equal((await claimDue(tx, manifest, at('15'))).length, 2)
    throw new Error('rolled back')
  })
  await assert.rejects(failed, /rolled back/)
  assert.equal((await claimDue(adapter, manifest, at('15'))).length, 2)
})

test('a job accepts a decimal as exact text or as a number, and nothing else', async (t) => {
  const money = defineModule({
    name: 'money',
    functions: {
      pay: {
        input: { sent: 'json' },
        effects: ['enqueue:money.post'],
        handler: (ctx, args) => ctx.jobs.enqueue('money.post', args.sent as { total: string }),
      },
    },
    jobs: {
      post: defineJob({
        input: { total: 'decimal' },
        idempotent: true,
        handler: async () => {},
      }),
    },
  })
  const file = join(scratch(t), 'jobs.db')
  const adapter = sqliteAdapter(file)
  await adapter.open()
  t.after(() => adapter.close())
  const manifest = compose([money], { headless: true })
  const pay = (total: unknown) =>
    callFn('money.pay', { sent: { total } }, { adapter, manifest, scope: { company: null } })
  await pay('12345678901234567890.50')
  await pay(12.5)
  for (const wrong of ['12,50', '1e5', '', true, '9'.repeat(5_000)])
    await assert.rejects(pay(wrong), { code: 'E_INVALID_JOB_INPUT' }, String(wrong).slice(0, 10))
  const rows = await adapter.all('SELECT args FROM ket_job ORDER BY id')
  assert.deepEqual(
    rows.map((row) => JSON.parse(String(row.args)).total),
    ['12345678901234567890.50', 12.5],
  )
})

test('a second signal does not cut the drain short', async (t) => {
  const dir = scratch(t)
  const entry = join(dir, 'worker.mjs')
  const root = import.meta.resolve('@faifoapp/ketjs')
  writeFileSync(
    entry,
    `import { createQueue, defineDeployment, defineJob, defineModule, serveWorker, sqliteAdapter } from ${JSON.stringify(root)}
const adapter = sqliteAdapter(${JSON.stringify(join(dir, 'jobs.db'))})
const slow = defineModule({ name: 'slow', jobs: { work: defineJob({ input: {}, idempotent: true, handler: async () => {
  console.log('started')
  await new Promise((resolve) => setTimeout(resolve, 600))
  console.log('finished')
} }) } })
await adapter.open()
await (await createQueue(adapter)).enqueue('slow.work', {}, { queue: 'default' })
await serveWorker(defineDeployment({ name: 'slow_app', headless: true, modules: [slow],
  serve: { openStore: async () => adapter }, worker: { queues: { default: 1 } } }),
  { env: { KET_LOG: 'null' } })
`,
  )
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'inherit'], cwd: dir })
  t.after(() => child.kill('SIGKILL'))
  let output = ''
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))
  await new Promise<void>((resolve, reject) => {
    void exited.then(() => reject(new Error('the worker exited before its job started')))
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('started')) resolve()
    })
  })
  // npm forwards the signal its process group has already received.
  child.kill('SIGINT')
  await delay(50)
  child.kill('SIGINT')
  assert.equal(await exited, 0)
  assert.match(output, /finished/)
})

test('PostgreSQL: replicas enqueue every tick once, and leases and unique keys hold', live, async (t) => {
  const admin = postgresAdapter(adminUrl.toString())
  await admin.open()
  const name = `ket_worker_faults_${randomUUID().replaceAll('-', '')}`
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  await admin.exec(`CREATE DATABASE ${name}`)
  const adapter = postgresAdapter(url.toString())
  let clock = Date.parse('2026-12-16T09:00:05Z')
  const workers: Array<Awaited<ReturnType<typeof bootWorker>>> = []
  t.after(async () => {
    await Promise.allSettled(workers.map((worker) => worker.close()))
    await adapter.close().catch(() => {})
    await admin.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    await admin.close()
  })
  await adapter.open()
  const deployment = defineDeployment({
    name: 'ticking_app',
    headless: true,
    modules: [ticking],
    serve: {
      openStore: async () => {
        const own = postgresAdapter(url.toString(), { max: 2 })
        await own.open()
        return own
      },
    },
    worker: { queues: { default: 1 } },
  })
  for (let replica = 0; replica < 4; replica += 1)
    workers.push(await bootWorker(deployment, { env: { KET_LOG: 'null' }, now: () => new Date(clock) }))
  const sweep = async () =>
    (await Promise.all(workers.map((worker) => worker.sweepSchedules()))).reduce((a, b) => a + b, 0)
  // Cold: every replica creates the table and first sees both schedules at once.
  assert.equal(await sweep(), 0)
  for (let tick = 0; tick < 5; tick += 1) {
    clock += 10_000
    assert.equal(await sweep(), 2)
  }
  assert.equal((await adapter.all('SELECT id FROM ket_job')).length, 10)
  await adapter.run('DELETE FROM ket_job')

  const queue = await createQueue(adapter)
  const options = { queue: 'default', uniqueKey: 'order-1' }
  const first = await queue.enqueue('m.work', {}, options)
  await queue.claimBatch('default', { workerId: 'w', leaseMs: -1_000 })
  let renewed = false
  const rescuer = await createQueue(
    intercept(adapter, async (sql) => {
      if (renewed || !/^UPDATE ket_job SET state = 'retryable'/.test(sql)) return
      renewed = true
      await queue.heartbeat(first.id, 'w', 60_000)
    }),
  )
  assert.deepEqual(await rescuer.rescue(), { retried: 0, discarded: 0 })
  assert.equal(renewed, true)
  await queue.heartbeat(first.id, 'w', -1_000)
  assert.deepEqual(await queue.rescue(), { retried: 1, discarded: 0 })

  await queue.claimBatch('default', { workerId: 'w' })
  await queue.discard(first.id, new Error('gave up'), 'w')
  await queue.enqueue('m.work', {}, options)
  await assert.rejects(queue.retryNow(first.id), { code: 'E_JOB_UNIQUE_KEY_HELD' })
})

const recorder = (name: string, ran: string[]) =>
  defineModule({
    name,
    jobs: {
      work: defineJob({
        input: { id: 'id' },
        idempotent: true,
        handler: async (_ctx, args) => {
          ran.push(`${name} ${String(args.id)}`)
        },
      }),
    },
  })

const assertSharedQueue = async (open: () => Promise<Adapter>): Promise<void> => {
  const ran: string[] = []
  const logs: WorkerLog[] = []
  const adapter = await open()
  const workers = []
  try {
    for (const name of ['orders', 'reports'])
      workers.push(
        await bootWorker(
          defineDeployment({
            name: `${name}_app`,
            headless: true,
            modules: [recorder(name, ran)],
            serve: { openStore: open },
            // One slot, so a foreign job at the head of the queue would hold it.
            worker: { queues: { default: 1 } },
          }),
          { env: { KET_LOG: 'null' }, log: (entry) => logs.push(entry) },
        ),
      )
    const queue = await createQueue(adapter)
    // More foreign work than one claim takes, all of it ahead of the known job.
    const foreign = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        queue.enqueue('reports.work', { id: `r${index}` }, { queue: 'default' }),
      ),
    )
    await queue.enqueue('orders.work', { id: 'o1' }, { queue: 'default', priority: 5 })
    const [orders, reports] = workers
    assert.equal(await orders?.drain(), 1)
    assert.deepEqual(ran, ['orders o1'])
    for (const job of foreign) {
      const waiting = await queue.get(job.id)
      assert.deepEqual(
        { state: waiting?.state, attempt: waiting?.attempt },
        { state: 'available', attempt: 0 },
      )
    }
    assert.equal(await reports?.drain(), 12)
    assert.equal(ran.length, 13)
    assert.deepEqual((await queue.list({ state: 'completed' })).length, 13)
    assert.ok(!logs.some((entry) => entry.event === 'discarded'))
  } finally {
    for (const worker of workers) await worker.close()
    await adapter.close()
  }
}

test('two deployments sharing a queue each run only the jobs they declare', async (t) => {
  const file = join(scratch(t), 'jobs.db')
  await assertSharedQueue(async () => {
    const adapter = sqliteAdapter(file)
    await adapter.open()
    return adapter
  })
})

test('two deployments sharing a PostgreSQL queue each run only the jobs they declare', live, async () => {
  const name = `shared_queue_${randomUUID().replaceAll('-', '')}`
  const admin = postgresAdapter(adminUrl.toString())
  await admin.open()
  try {
    await admin.exec(`CREATE DATABASE "${name}"`)
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    await assertSharedQueue(async () => {
      const adapter = postgresAdapter(url.toString())
      await adapter.open()
      return adapter
    })
  } finally {
    await admin.exec(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.close()
  }
})

test('a claim limited to named jobs leaves the others, and an empty list claims nothing', async (t) => {
  const adapter = sqliteAdapter(join(scratch(t), 'jobs.db'))
  await adapter.open()
  t.after(() => adapter.close())
  const queue = await createQueue(adapter)
  for (const job of ['a.one', 'b.two', 'c.three']) await queue.enqueue(job, {}, { queue: 'default' })
  assert.deepEqual(await queue.claimBatch('default', { workerId: 'w', jobs: [] }), [])
  const named = await queue.claimBatch('default', { workerId: 'w', jobs: ['c.three', 'a.one'] })
  assert.deepEqual(
    named.map((job) => job.job),
    ['a.one', 'c.three'],
  )
  assert.deepEqual(
    (await queue.claimBatch('default', { workerId: 'w' })).map((job) => job.job),
    ['b.two'],
  )
})
