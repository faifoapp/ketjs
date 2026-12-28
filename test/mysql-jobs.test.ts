import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import {
  bootWorker,
  callFn,
  claimDue,
  compose,
  createQueue,
  defineDeployment,
  defineJob,
  defineModule,
  schemaFromManifest,
} from '@faifoapp/ketjs'
import type { Adapter, Ctx, DurableJob } from '@faifoapp/ketjs'
import { mysqlAdapter } from '@faifoapp/ketjs-mysql'
import {
  generateMigrationArtifact,
  readMigrationArtifacts,
} from '../packages/ketjs/src/data/migration-artifacts.ts'
import { migrationArtifactStatus } from '../packages/ketjs/src/data/migration-runner.ts'

const url = process.env.KET_TEST_MYSQL_JOBS

const answered: string[] = []
const recovered: string[] = []
let running = 0
let peak = 0

const runs = defineModule({
  name: 'runs',
  models: { Request: { scope: 'shared', fields: { id: 'id', label: 'text' } } },
  functions: {
    request: {
      input: { id: 'id', fail: 'bool', delayMs: 'int?' },
      effects: ['write:runs.Request', 'enqueue:runs.answer'],
      handler: (ctx: Ctx, args) =>
        ctx.tx(async (tx) => {
          const id = String(args.id)
          await tx.db.insert('runs.Request', { id, label: 'asked' })
          const runAt = args.delayMs ? { runAt: new Date(Date.now() + Number(args.delayMs)) } : {}
          const first = await tx.jobs.enqueue('runs.answer', { id }, { uniqueKey: id, ...runAt })
          // The duplicate key is a statement-level conflict: the transaction stays usable.
          const again = await tx.jobs.enqueue('runs.answer', { id }, { uniqueKey: id })
          await tx.db.update('runs.Request', { id }, { label: 'queued' })
          if (args.fail) throw new Error('business transaction failed')
          return { first, again }
        }),
    },
  },
  jobs: {
    answer: defineJob({
      queue: 'answers',
      input: { id: 'id' },
      idempotent: true,
      handler: async (_ctx, args) => {
        running += 1
        peak = Math.max(peak, running)
        try {
          await sleep(15)
          answered.push(String(args.id))
        } finally {
          running -= 1
        }
      },
    }),
    slow: defineJob({
      input: {},
      idempotent: true,
      timeoutMs: 50,
      maxAttempts: 1,
      handler: (ctx) =>
        new Promise<void>((_, reject) => {
          ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason))
        }),
    }),
    recover: defineJob({
      input: {},
      idempotent: true,
      schedule: { every: '15s' },
      handler: async () => {
        recovered.push('tick')
      },
    }),
  },
})

const openAdapter = async (): Promise<Adapter> => {
  assert.ok(url)
  const caPath = process.env.KET_TEST_MYSQL_CA
  const adapter = mysqlAdapter(url, caPath ? { tls: { ca: readFileSync(caPath, 'utf8') } } : {})
  await adapter.open()
  return adapter
}

const tables = async (adapter: Adapter) => Object.keys(await adapter.introspect()).sort()

test('MySQL refuses queue and schedule DDL inside a cold transaction before any statement', async () => {
  const touched: string[] = []
  const touch = async (sql: string): Promise<never> => {
    touched.push(sql)
    throw new Error('a cold transaction must not reach the database')
  }
  const tx = {
    name: 'mysql',
    transaction: true,
    databaseIdentity: {},
    exec: touch,
    all: touch,
    run: touch,
    introspect: () => touch('introspect'),
    tx: () => touch('tx'),
  } as unknown as Adapter
  await assert.rejects(createQueue(tx), {
    code: 'E_MYSQL_MIGRATION',
    message: /job table has not been prepared/,
  })
  await assert.rejects(
    claimDue(tx, compose([runs], { headless: true }), { now: new Date(), timezone: 'UTC' }),
    {
      code: 'E_MYSQL_MIGRATION',
      message: /schedule table has not been prepared/,
    },
  )
  assert.deepEqual(touched, [])
})

test('MySQL durable jobs: transactional enqueue, SKIP LOCKED claims, leases and schedules', {
  skip: !url,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ket-mysql-jobs-'))
  const location = { directory, dialect: 'mysql' as const }
  const adapter = await openAdapter()
  const opened: Adapter[] = [adapter]
  const open = async () => {
    const next = await openAdapter()
    opened.push(next)
    return next
  }
  const workers: Array<Awaited<ReturnType<typeof bootWorker>>> = []
  try {
    for (const name of await tables(adapter)) await adapter.exec(`DROP TABLE \`${name}\``)
    const manifest = compose([runs], { headless: true })
    const schema = schemaFromManifest(manifest)
    const first = generateMigrationArtifact(location, 'main', { schema, deployments: { runs_app: schema } })!
    for (const statement of first.artifact.statements) await adapter.exec(statement)
    const chain = readMigrationArtifacts(location, 'main')
    // Absent framework tables are valid: the model catalog alone matches the tip.
    assert.deepEqual((await migrationArtifactStatus(adapter, chain)).pending, [])

    // A cold transaction is refused before it can touch, or create, ket_job.
    const cold = await open()
    await assert.rejects(
      cold.tx(async (tx) => (await createQueue(tx)).enqueue('runs.answer', { id: 'cold' })),
      { code: 'E_MYSQL_MIGRATION', message: /job table has not been prepared/ },
    )
    assert.equal((await adapter.introspect()).ket_job, undefined)

    let clock = Date.now()
    const spec = defineDeployment({
      name: 'runs_app',
      headless: true,
      modules: [runs],
      migration: { ...location, mode: 'artifact' },
      serve: { openStore: open },
      worker: {
        queues: { default: 1, answers: 8 },
        pollMinMs: 10,
        pollMaxMs: 100,
        scheduleSweepMs: 60_000,
        leaseMs: 30_000,
      },
    })
    const boot = async (workerId: string) => {
      const worker = await bootWorker(spec, {
        env: { KET_LOG: 'null' },
        workerId,
        now: () => new Date(clock),
        log: () => {},
      })
      workers.push(worker)
      return worker
    }
    const one = await boot('worker-one')
    // Boot created both framework tables outside any transaction, and the
    // catalog accepts them as infrastructure.
    assert.deepEqual(await tables(adapter), [
      'ket_idem',
      'ket_job',
      'ket_rate',
      'ket_schedule',
      'ket_sequence',
      'runs_request',
    ])
    assert.deepEqual((await migrationArtifactStatus(adapter, chain)).pending, [])
    const queue = await createQueue(adapter)
    const options = { adapter, manifest }
    // ctx.jobs.enqueue routes by the job's declared queue; the raw queue API does not.
    const answer = (id: string, extra: Parameters<typeof queue.enqueue>[2] = {}) =>
      queue.enqueue('runs.answer', { id }, { queue: 'answers', ...extra })

    // Rollback discards the job with the business row; commit keeps both, and the
    // second enqueue in the same transaction coalesces onto the first job.
    await assert.rejects(callFn('runs.request', { id: 'lost', fail: true }, options), /business transaction/)
    assert.equal((await queue.list()).length, 0)
    assert.equal((await adapter.all("SELECT id FROM runs_request WHERE id = 'lost'")).length, 0)
    const kept = (await callFn('runs.request', { id: 'kept', fail: false }, options)).value as {
      first: { id: string; existing: boolean }
      again: { id: string; existing: boolean }
    }
    assert.equal(kept.first.existing, false)
    assert.deepEqual(kept.again, { id: kept.first.id, existing: true })
    const [request] = await adapter.all("SELECT label FROM runs_request WHERE id = 'kept'")
    assert.equal(request?.label, 'queued')
    assert.equal((await queue.get(kept.first.id))?.state, 'available')

    // A unique key is unique per company while the job is live, and released on completion.
    const alpha = await answer('u', { uniqueKey: 'u', scope: { company: 'a' } })
    const beta = await answer('u', { uniqueKey: 'u', scope: { company: 'b' } })
    const alphaAgain = await answer('u', { uniqueKey: 'u', scope: { company: 'a' } })
    assert.notEqual(alpha.id, beta.id)
    assert.deepEqual(alphaAgain, { id: alpha.id, existing: true })
    await assert.rejects(answer('u', { uniqueKey: 'k'.repeat(256) }), /at most 255 characters/)

    // A finished job cannot be made live again while a newer one holds its key.
    const gaveUp = await answer('held', { uniqueKey: 'held', queue: 'held' })
    await queue.claimBatch('held', { workerId: 'w', leaseMs: -1_000 })
    assert.deepEqual(await queue.rescue(), { retried: 1, discarded: 0 })
    const newer = await answer('held', { uniqueKey: 'held', queue: 'held' })
    assert.equal(newer.id, gaveUp.id)
    await queue.claimBatch('held', { workerId: 'w' })
    await queue.discard(gaveUp.id, new Error('gave up'), 'w')
    const holder = await answer('held', { uniqueKey: 'held', queue: 'held' })
    await assert.rejects(queue.retryNow(gaveUp.id), { code: 'E_JOB_UNIQUE_KEY_HELD' })
    await adapter.run('DELETE FROM ket_job WHERE id IN (?, ?)', [gaveUp.id, holder.id])

    // runAt is stored as DATETIME(3) UTC and is not claimable before it is due.
    const delayed = (await callFn('runs.request', { id: 'later', fail: false, delayMs: 60_000 }, options))
      .value as { first: { id: string } }
    const later = await queue.get(delayed.first.id)
    assert.equal(later?.state, 'scheduled')
    const [stored] = await adapter.all(
      "SELECT DATE_FORMAT(scheduled_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS at FROM ket_job WHERE id = ?",
      [delayed.first.id],
    )
    assert.equal(String(stored?.at).replace(/(\.\d{3})\d{3}Z$/, '$1Z'), later?.scheduledAt)
    assert.ok(Math.abs(Date.parse(later!.scheduledAt) - Date.now() - 60_000) < 5_000)

    // Per-queue concurrency: one worker never runs more than eight answers at once.
    for (let index = 0; index < 24; index++) await answer(`solo-${index}`)
    await one.drain()
    assert.ok(peak <= 8 && peak > 1, `peak concurrency ${peak}`)
    assert.ok(!answered.includes('later'), 'a job due in a minute is not claimed now')
    assert.equal((await queue.get(delayed.first.id))?.state, 'scheduled')
    const due = await createQueue(adapter, { now: () => new Date(Date.now() + 61_000) })
    const [claimedLater] = await due.claimBatch('answers', { workerId: 'future', limit: 10 })
    assert.equal(claimedLater?.id, delayed.first.id)
    assert.ok(await due.complete(delayed.first.id, 'future'))

    // Two workers draining one backlog never run the same job twice.
    const two = await boot('worker-two')
    answered.length = 0
    const ids: string[] = []
    for (let index = 0; index < 60; index++) ids.push((await answer(`pair-${index}`)).id)
    await Promise.all([one.drain(), two.drain()])
    assert.equal(answered.length, 60)
    assert.equal(new Set(answered).size, 60)
    for (const id of ids) assert.equal((await queue.get(id))?.state, 'completed')

    // Another deployment's jobs in the same queue wait for it, and do not hold up ours.
    const foreign: string[] = []
    for (let index = 0; index < 12; index++)
      foreign.push((await queue.enqueue('elsewhere.work', {}, { queue: 'answers' })).id)
    answered.length = 0
    await answer('behind-foreign', { priority: 5 })
    assert.equal(await one.drain(), 1)
    assert.deepEqual(answered, ['behind-foreign'])
    for (const id of foreign) {
      const waiting = await queue.get(id)
      assert.deepEqual(
        { state: waiting?.state, attempt: waiting?.attempt },
        { state: 'available', attempt: 0 },
      )
      assert.ok(await queue.cancel(id))
    }

    // Raw claims from two separate pools partition the rows as well.
    const other = await open()
    const otherQueue = await createQueue(other)
    for (let index = 0; index < 50; index++) await answer(`raw-${index}`)
    const claimed: DurableJob[][] = [[], []]
    await Promise.all(
      [queue, otherQueue].map(async (q, side) => {
        for (;;) {
          const batch = await q.claimBatch('answers', { workerId: `raw-${side}`, limit: 7 })
          if (!batch.length && (await q.pending('answers')) === 0) return
          claimed[side]!.push(...batch)
        }
      }),
    )
    const rawIds = [...claimed[0]!, ...claimed[1]!].map((job) => job.id)
    assert.equal(rawIds.length, 50)
    assert.equal(new Set(rawIds).size, 50)
    for (const [side, jobs] of claimed.entries())
      for (const job of jobs) assert.ok(await queue.complete(job.id, `raw-${side}`))

    // A dead worker's lease expires; the job is rescued, claimed again, and the
    // dead worker can neither heartbeat nor complete it any more.
    const orphan = await answer('orphan', { maxAttempts: 2 })
    const [held] = await queue.claimBatch('answers', { workerId: 'dead', leaseMs: 1_000 })
    assert.equal(held?.id, orphan.id)
    const afterLease = await createQueue(adapter, { now: () => new Date(Date.now() + 5_000) })
    assert.deepEqual(await afterLease.rescue(), { retried: 1, discarded: 0 })
    const [again] = await afterLease.claimBatch('answers', { workerId: 'alive' })
    assert.equal(again?.id, orphan.id)
    assert.equal(again?.attempt, 2)
    assert.equal(await queue.heartbeat(orphan.id, 'dead'), false)
    assert.equal(await queue.complete(orphan.id, 'dead'), false)
    assert.equal(await queue.heartbeat(orphan.id, 'alive'), true)
    // Exhausted attempts discard on the next expiry rather than retrying.
    const expired = await createQueue(adapter, { now: () => new Date(Date.now() + 120_000) })
    assert.deepEqual(await expired.rescue(), { retried: 0, discarded: 1 })
    const discarded = await queue.get(orphan.id)
    assert.equal(discarded?.state, 'discarded')
    assert.equal(discarded?.errors.length, 2)
    assert.ok(await queue.retryNow(orphan.id))
    assert.equal((await queue.get(orphan.id))?.state, 'available')
    assert.ok(await queue.cancel(orphan.id))

    // Retry with backoff waits for its due time; a worker-level rescue uses real time.
    const backoff = await answer('backoff')
    const [first1] = await queue.claimBatch('answers', { workerId: 'w' })
    assert.equal(first1?.id, backoff.id)
    assert.ok(await queue.retry(backoff.id, new Error('flaky'), new Date(Date.now() + 30_000), 'w'))
    assert.equal((await queue.claimBatch('answers', { workerId: 'w' })).length, 0)
    const [retried] = await afterLease.claimBatch('answers', { workerId: 'w', limit: 1 })
    assert.equal(retried, undefined, 'still in backoff five seconds later')
    const [second] = await expired.claimBatch('answers', { workerId: 'w' })
    assert.equal(second?.id, backoff.id)
    assert.ok(await queue.discard(backoff.id, new Error('gave up'), 'w'))
    assert.equal((await queue.get(backoff.id))?.state, 'discarded')

    const lost = await answer('lost-lease')
    await queue.claimBatch('answers', { workerId: 'gone', leaseMs: 50 })
    await sleep(100)
    // The worker rescues at most every max(1s, leaseMs / 3) of its own clock.
    clock += 11_000
    answered.length = 0
    await one.drain()
    assert.deepEqual(answered, ['lost-lease'])
    assert.equal((await queue.get(lost.id))?.attempt, 2)

    // A timed-out handler is aborted and, with one attempt, discarded.
    const slow = await queue.enqueue('runs.slow', {}, { queue: 'default', maxAttempts: 1 })
    await one.drain()
    const timedOut = await queue.get(slow.id)
    assert.equal(timedOut?.state, 'discarded')
    assert.match(timedOut?.errors.at(-1)?.message ?? '', /timed out/)

    // A schedule fires exactly once per tick however many workers sweep it.
    const sweep = async () =>
      (await Promise.all([one.sweepSchedules(), two.sweepSchedules()])).reduce((a, b) => a + b)
    assert.equal(await sweep(), 0, 'first sight of a schedule does not fire')
    clock += 15_000
    assert.equal(await sweep(), 1)
    assert.equal(await sweep(), 0)
    clock += 15_000
    assert.equal(await sweep(), 1)
    await Promise.all([one.drain(), two.drain()])
    assert.equal(recovered.length, 2)
    assert.equal((await queue.list({ state: 'completed', queue: 'default' })).length, 2)
    assert.ok((await queue.prune({ completedBefore: new Date(Date.now() + 1_000) })) > 0)

    // Drift in a framework table that exists is reported, not ignored.
    await adapter.exec('ALTER TABLE ket_job DROP INDEX ket_job_rescue')
    try {
      await assert.rejects(
        migrationArtifactStatus(adapter, chain),
        /index ket_job\.ket_job_rescue is missing/,
      )
    } finally {
      await adapter.exec('CREATE INDEX ket_job_rescue ON ket_job (state, lease_until)')
    }
    await adapter.exec('ALTER TABLE ket_schedule MODIFY last_tick VARCHAR(80) NOT NULL')
    try {
      await assert.rejects(
        migrationArtifactStatus(adapter, chain),
        /column ket_schedule\.last_tick has unexpected type/,
      )
    } finally {
      await adapter.exec('ALTER TABLE ket_schedule MODIFY last_tick VARCHAR(64) NOT NULL')
    }
    assert.deepEqual((await migrationArtifactStatus(adapter, chain)).pending, [])
  } finally {
    for (const worker of workers) await worker.close().catch(() => {})
    for (const each of opened) await each.close().catch(() => {})
    rmSync(directory, { recursive: true, force: true })
  }
})
