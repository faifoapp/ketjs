import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { createQueue, sqliteAdapter, type Adapter } from '@faifoapp/ketjs'

/**
 * Separate adapters on one file, as an HTTP process and its worker have. SQLite lets
 * one of them write at a time and answers the others SQLITE_BUSY.
 */

const pair = async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-sqlite-busy-'))
  const file = join(dir, 'app.db')
  const adapters = [sqliteAdapter(file), sqliteAdapter(file)] as const
  for (const adapter of adapters) await adapter.open()
  t.after(async () => {
    for (const adapter of adapters) await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await adapters[0].exec('CREATE TABLE item (id TEXT PRIMARY KEY, n INTEGER NOT NULL)')
  await adapters[0].run('INSERT INTO item (id, n) VALUES (?, ?)', ['counter', 0])
  return { file, a: adapters[0], b: adapters[1] }
}

/** Hold the write lock in a transaction until released. */
const hold = async (adapter: Adapter) => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const done = adapter.tx(async (tx) => {
    await tx.run("UPDATE item SET n = n WHERE id = 'counter'")
    entered.resolve()
    await gate.promise
  })
  await entered.promise
  return async () => {
    gate.resolve()
    await done
  }
}

const insert = (id: string) => [`INSERT INTO item (id, n) VALUES (?, 1)`, [id]] as [string, unknown[]]
const ids = async (adapter: Adapter) =>
  (await adapter.all("SELECT id FROM item WHERE id <> 'counter' ORDER BY id")).map((row) => row.id)

test('sqlite: writes wait for another connection in the same process', async (t) => {
  const { a, b } = await pair(t)
  await createQueue(b)
  const release = await hold(a)
  const waiting = Promise.all([
    b.run(...insert('run')),
    b.exec("INSERT INTO item (id, n) VALUES ('exec', 1);"),
    b.tx((tx) => tx.run(...insert('tx'))),
    createQueue(b).then((queue) => queue.enqueue('m.work', {})),
  ])
  let settled = false
  void waiting.finally(() => {
    settled = true
  })
  // A connection that waits to write still reads, and the process stays responsive.
  assert.deepEqual(await ids(b), [])
  await delay(150)
  assert.equal(settled, false)
  assert.deepEqual(await ids(b), [])
  await release()
  await waiting
  assert.deepEqual(await ids(a), ['exec', 'run', 'tx'])
  assert.equal((await a.all('SELECT id FROM ket_job')).length, 1)
})

test('sqlite: transactions that read and then write do not fail or lose an update', async (t) => {
  const { a, b } = await pair(t)
  const increment = (adapter: Adapter) =>
    adapter.tx(async (tx) => {
      const [row] = await tx.all("SELECT n FROM item WHERE id = 'counter'")
      await delay(1)
      await tx.run("UPDATE item SET n = ? WHERE id = 'counter'", [Number(row?.n) + 1])
    })
  await Promise.all(Array.from({ length: 40 }, (_, index) => increment(index % 2 ? a : b)))
  assert.equal((await a.all("SELECT n FROM item WHERE id = 'counter'"))[0]?.n, 40)
})

test('sqlite: the wait is bounded and a transaction body runs once', async (t) => {
  const { a, b } = await pair(t)
  let bodies = 0
  const started = performance.now()
  // a waits for b while b waits for the lock a holds: nothing can release it.
  await assert.rejects(
    a.tx(async (tx) => {
      bodies += 1
      await tx.run(...insert('outer'))
      await b.run(...insert('inner'))
    }),
    { errcode: 5, message: /database is locked/ },
  )
  const waited = performance.now() - started
  assert.ok(waited >= 4_900 && waited < 8_000, `waited ${waited} ms`)
  assert.equal(bodies, 1)
  await b.run(...insert('after'))
  assert.deepEqual(await ids(a), ['after'])
})

test('sqlite: a script whose first statements already ran is not run again', async (t) => {
  const { a, b } = await pair(t)
  const release = await hold(a)
  await assert.rejects(
    b.exec("CREATE TEMP TABLE once (id TEXT); INSERT INTO item (id, n) VALUES ('script', 1)"),
    { errcode: 5 },
  )
  await release()
  assert.deepEqual(await ids(b), [])
})

test('sqlite: without WAL, COMMIT waits for a reader instead of discarding the work', async (t) => {
  const { file, a, b } = await pair(t)
  await b.close()
  assert.equal((await a.all('PRAGMA journal_mode = DELETE'))[0]?.journal_mode, 'delete')
  const reader = new DatabaseSync(file)
  t.after(() => reader.close())
  reader.exec('BEGIN')
  reader.prepare('SELECT * FROM item').all()
  const write = a.tx((tx) => tx.run(...insert('kept')))
  await delay(100)
  reader.exec('COMMIT')
  await write
  assert.deepEqual(await ids(a), ['kept'])
  await b.open()
})
