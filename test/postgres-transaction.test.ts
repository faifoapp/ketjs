import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import type { Adapter } from '@faifoapp/ketjs'
import { postgresAdapter } from '@faifoapp/ketjs-postgres'
import { adminUrl, live } from './postgres-live.ts'

/**
 * A transaction belongs to one server session. These tests take that session away
 * at each point of its life and check the three things an application relies on:
 * the transaction rejects, nothing it wrote is stored, and the pool still works.
 */
async function withDatabase(
  max: number,
  body: (adapter: Adapter, admin: Adapter) => Promise<void>,
): Promise<void> {
  const name = `pg_tx_${randomUUID().replaceAll('-', '')}`
  const admin = postgresAdapter(adminUrl.toString(), { max: 1 })
  await admin.open()
  try {
    await admin.exec(`CREATE DATABASE "${name}"`)
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    const adapter = postgresAdapter(url.toString(), { max })
    await adapter.open()
    try {
      await adapter.exec('CREATE TABLE entry (id TEXT PRIMARY KEY)')
      await body(adapter, admin)
    } finally {
      await adapter.close()
    }
  } finally {
    await admin.exec(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.close()
  }
}

const pidOf = async (tx: Adapter): Promise<unknown> =>
  (await tx.all('SELECT pg_backend_pid() AS pid'))[0]!.pid
const kill = (admin: Adapter, pid: unknown) => admin.all('SELECT pg_terminate_backend($1)', [pid])
const insert = (adapter: Adapter, id: string) => adapter.run('INSERT INTO entry VALUES ($1)', [id])
const stored = async (adapter: Adapter) =>
  (await adapter.all('SELECT id FROM entry ORDER BY id')).map((row) => row.id)

/** Settles or fails: a transaction that hangs after its session died is also a defect. */
async function outcome(work: Promise<unknown>): Promise<{ code?: unknown; value?: unknown }> {
  const late = AbortSignal.timeout(10_000)
  return Promise.race([
    work.then(
      (value) => ({ value }),
      (error: { code?: unknown }) => ({ code: error.code }),
    ),
    new Promise<never>((_, reject) =>
      late.addEventListener('abort', () => reject(new Error('the transaction never settled'))),
    ),
  ])
}

/** More concurrent transactions than connections, so a lost or stuck one shows. */
async function assertPoolUsable(adapter: Adapter, max: number): Promise<void> {
  const work = Promise.all(
    Array.from({ length: max * 2 }, () =>
      adapter.tx(async (tx) => (await tx.all('SELECT 1 AS one'))[0]!.one),
    ),
  )
  assert.deepEqual(await outcome(work), { value: Array.from({ length: max * 2 }, () => 1) })
}

for (const max of [1, 3, 10]) {
  test(`postgres tx (max ${max}): a session lost between statements never continues elsewhere`, live, () =>
    withDatabase(max, async (adapter, admin) => {
      let callbacks = 0
      const result = await outcome(
        adapter.tx(async (tx) => {
          tx.afterCommit!(() => callbacks++)
          await insert(tx, 'debit')
          await kill(admin, await pidOf(tx))
          await delay(200)
          // Other requests make the driver reconnect the lost pool member.
          await Promise.all(Array.from({ length: max * 2 }, () => adapter.all('SELECT pg_sleep(0.02)')))
          await insert(tx, 'credit')
          return 'reported success'
        }),
      )
      assert.deepEqual(result, { code: 'E_TRANSACTION_LOST' })
      assert.deepEqual(await stored(adapter), [])
      assert.equal(callbacks, 0)
      await assertPoolUsable(adapter, max)
    }),
  )

  test(`postgres tx (max ${max}): a session lost during a statement rejects`, live, () =>
    withDatabase(max, async (adapter, admin) => {
      const result = await outcome(
        adapter.tx(async (tx) => {
          await insert(tx, 'debit')
          const pid = await pidOf(tx)
          const slow = tx.all('SELECT pg_sleep(30)')
          await Promise.all([assert.rejects(slow, { code: 'E_TRANSACTION_LOST' }), kill(admin, pid)])
          // A body that swallows the failure still cannot commit anything.
          await insert(tx, 'credit').catch(() => {})
          return 'reported success'
        }),
      )
      assert.deepEqual(result, { code: 'E_TRANSACTION_LOST' })
      assert.deepEqual(await stored(adapter), [])
      await assertPoolUsable(adapter, max)
    }),
  )

  test(`postgres tx (max ${max}): a session lost before COMMIT rejects`, live, () =>
    withDatabase(max, async (adapter, admin) => {
      const result = await outcome(
        adapter.tx(async (tx) => {
          await insert(tx, 'debit')
          await kill(admin, await pidOf(tx))
          await delay(200)
          return 'reported success'
        }),
      )
      assert.deepEqual(result, { code: 'E_TRANSACTION_LOST' })
      assert.deepEqual(await stored(adapter), [])
      await assertPoolUsable(adapter, max)
    }),
  )

  test(`postgres tx (max ${max}): an idle-in-transaction timeout rejects`, live, () =>
    withDatabase(max, async (adapter) => {
      const result = await outcome(
        adapter.tx(async (tx) => {
          await tx.exec("SET LOCAL idle_in_transaction_session_timeout = '50ms'")
          await insert(tx, 'debit')
          await delay(300)
          await insert(tx, 'credit')
        }),
      )
      assert.deepEqual(result, { code: 'E_TRANSACTION_LOST' })
      assert.deepEqual(await stored(adapter), [])
      await assertPoolUsable(adapter, max)
    }),
  )

  test(`postgres tx (max ${max}): the body's own error survives a lost session`, live, () =>
    withDatabase(max, async (adapter, admin) => {
      const refusal = Object.assign(new Error('out of stock'), { code: 'E_OUT_OF_STOCK' })
      const result = await outcome(
        adapter.tx(async (tx) => {
          await insert(tx, 'debit')
          await kill(admin, await pidOf(tx))
          await delay(200)
          throw refusal
        }),
      )
      assert.deepEqual(result, { code: 'E_OUT_OF_STOCK' })
      assert.deepEqual(await stored(adapter), [])
      await assertPoolUsable(adapter, max)
    }),
  )
}

test('postgres tx: sessions killed at arbitrary moments never half-commit or stall the pool', live, () =>
  withDatabase(3, async (adapter, admin) => {
    const committed = new Set<string>()
    const unknown = new Set<string>()
    const kills: Array<Promise<unknown>> = []
    for (let round = 0; round < 60; round += 1) {
      let began = false
      const result = await outcome(
        adapter.tx(async (tx) => {
          began = true
          const pid = await pidOf(tx)
          const killed = delay(round % 6).then(() => kill(admin, pid))
          kills.push(killed)
          for (let part = 0; part < 12; part += 1) {
            await insert(tx, `${round}-${part}`)
            if (part % 3 === 0) await new Promise((resolve) => setImmediate(resolve))
          }
          if (round % 2) await killed
          return 'committed'
        }),
      )
      if (result.value === 'committed') committed.add(String(round))
      else if (result.code === 'E_COMMIT_UNKNOWN') unknown.add(String(round))
      // A late kill can hit the idle member BEGIN is sent to: the body then never runs.
      else if (began) assert.equal(result.code, 'E_TRANSACTION_LOST')
    }
    await Promise.all(kills)
    // Let the driver notice the last kill, which may have hit an idle pool member.
    await delay(50)
    const counts = await adapter.all(
      `SELECT split_part(id, '-', 1) AS round, count(*)::int AS parts FROM entry GROUP BY 1`,
    )
    for (const { round, parts } of counts) {
      assert.equal(parts, 12, 'a stored transaction is whole')
      assert.ok(committed.has(String(round)) || unknown.has(String(round)), 'a rejected one is not stored')
    }
    const rounds = new Set(counts.map((row) => row.round))
    for (const round of committed) assert.ok(rounds.has(round), 'a reported success is stored')
    await assertPoolUsable(adapter, 3)
  }),
)

test('postgres tx: a COMMIT answered with ROLLBACK rejects and runs no callback', live, () =>
  withDatabase(3, async (adapter) => {
    let callbacks = 0
    const failure = await adapter
      .tx(async (tx) => {
        tx.afterCommit!(() => callbacks++)
        await insert(tx, 'order')
        await insert(tx, 'order').catch(() => {})
        return 'ok'
      })
      .then(
        () => assert.fail('the transaction reported success'),
        (error) => error as { code: string; cause: { code: string } },
      )
    assert.equal(failure.code, 'E_TRANSACTION_ROLLED_BACK')
    assert.equal(failure.cause.code, '23505', 'the swallowed statement error is the cause')
    assert.deepEqual(await stored(adapter), [])
    assert.equal(callbacks, 0)
    await assertPoolUsable(adapter, 3)
  }),
)

test('postgres tx: a savepoint still recovers from a failed statement', live, () =>
  withDatabase(1, async (adapter) => {
    await adapter.tx(async (tx) => {
      await insert(tx, 'first')
      await tx.exec('SAVEPOINT retry')
      await assert.rejects(insert(tx, 'first'), { code: '23505' })
      await tx.exec('ROLLBACK TO SAVEPOINT retry')
      await insert(tx, 'second')
    })
    assert.deepEqual(await stored(adapter), ['first', 'second'])
  }),
)

test('postgres tx: after a session dies mid-statement the next transaction starts cleanly', live, () =>
  withDatabase(1, async (adapter, admin) => {
    for (const viaTransaction of [true, false]) {
      const doomed = adapter.tx(async (tx) => {
        const pid = await pidOf(tx)
        await Promise.all([tx.all('SELECT pg_sleep(30)'), kill(admin, pid)])
      })
      assert.deepEqual(await outcome(doomed), { code: 'E_TRANSACTION_LOST' })
      // The very next use of this pool member is the one the driver used to reject.
      const id = `after-${viaTransaction}`
      const next = viaTransaction ? adapter.tx((tx) => insert(tx, id)) : insert(adapter, id)
      assert.deepEqual(await outcome(next), { value: { changes: 1 } })
    }
    assert.deepEqual(await stored(adapter), ['after-false', 'after-true'])
  }),
)

test('postgres tx: a body that ends the transaction itself cannot reach another one', live, () =>
  withDatabase(1, async (adapter) => {
    for (const command of ['COMMIT', 'ROLLBACK', 'SELECT 1; COMMIT']) {
      const result = await outcome(
        adapter.tx(async (tx) => {
          await tx.exec(command).catch(() => {})
          await insert(tx, 'outside')
        }),
      )
      assert.deepEqual(result, { code: 'E_TRANSACTION_ENDED' }, command)
    }
    assert.deepEqual(await stored(adapter), [])
    await assertPoolUsable(adapter, 1)
  }),
)

test('postgres tx: a constraint checked at COMMIT rejects with its own error', live, () =>
  withDatabase(1, async (adapter) => {
    await adapter.exec('CREATE TABLE line (entry TEXT REFERENCES entry (id) DEFERRABLE INITIALLY DEFERRED)')
    const work = adapter.tx((tx) => tx.run('INSERT INTO line VALUES ($1)', ['missing']))
    assert.deepEqual(await outcome(work), { code: '23503' })
    await assertPoolUsable(adapter, 1)
  }),
)

test('postgres: a JSON array is bound as JSON whatever its first element is', live, () =>
  withDatabase(1, async (adapter) => {
    await adapter.exec('CREATE TABLE doc (id INT, body JSONB, flags BOOLEAN[])')
    const bodies = [[true, false], [false], [1, 'a'], [], [[true]], [null, true], { on: [true] }]
    for (const [id, body] of bodies.entries())
      await adapter.run('INSERT INTO doc (id, body) VALUES ($1, $2)', [id, body])
    await adapter.run('INSERT INTO doc (id, flags) VALUES ($1, $2)', [bodies.length, [true, false]])
    const rows = await adapter.all('SELECT body, flags FROM doc ORDER BY id')
    assert.deepEqual(
      rows.slice(0, -1).map((row) => row.body),
      bodies,
    )
    assert.deepEqual(rows.at(-1)!.flags, [true, false])
  }),
)

for (const max of [1, 3])
  test(`postgres (max ${max}): requests that retry at once survive every session being killed`, live, () =>
    withDatabase(max, async (adapter, admin) => {
      for (let round = 0; round < 5; round += 1) {
        const pids = await Promise.all(
          Array.from({ length: max }, () => adapter.all('SELECT pg_backend_pid() AS pid, pg_sleep(0.02)')),
        )
        for (const [row] of pids) await kill(admin, row!.pid)
        // Half plain statements, half transactions, none of them pausing after a failure.
        const request = async (worker: number): Promise<number> => {
          let answered = 0
          for (let attempt = 0; attempt < 10; attempt += 1) {
            const want = `${worker}-${attempt}`
            const ask = async (on: Adapter) => (await on.all('SELECT $1::text AS got', [want]))[0]!.got
            const got = await (worker % 2 ? ask(adapter) : adapter.tx(ask)).catch(() => undefined)
            if (got === undefined) continue
            assert.equal(got, want, 'an answer belongs to the statement that asked')
            answered += 1
          }
          return answered
        }
        const result = await outcome(Promise.all(Array.from({ length: max * 4 }, (_, n) => request(n))))
        for (const answered of result.value as number[])
          assert.ok(answered >= 5, `${answered} of 10 answered`)
      }
    }),
  )
