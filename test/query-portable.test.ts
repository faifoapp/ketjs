import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  asc,
  callFn,
  compose,
  defineModule,
  deleteFrom,
  eq,
  from,
  gt,
  gte,
  inArray,
  lt,
  lte,
  migrateOne,
  ne,
  sqliteAdapter,
  table,
  type Adapter,
  type Ctx,
} from '@faifoapp/ketjs'
import { postgresAdapter } from '@faifoapp/ketjs-postgres'
import { adminUrl, live } from './postgres-live.ts'

/** One query, one answer: the same calls against SQLite and against PostgreSQL. */

let borrowed: Ctx

const manifest = compose(
  [
    defineModule({
      name: 'sale',
      models: {
        Line: {
          scope: 'shared',
          fields: {
            id: 'id',
            at: 'datetime',
            on: 'date',
            qty: 'int',
            weight: 'float',
            price: 'decimal',
            paid: 'bool',
            tags: 'json',
            note: 'text?',
            rank: 'int?',
          },
        },
        Ledger: { scope: 'shared', append: true, fields: { id: 'id' } },
      },
      functions: {
        run: {
          input: {},
          effects: ['read:sale.Line', 'write:sale.Line', 'read:sale.Ledger', 'write:sale.Ledger'],
          dryRun: true,
          // The assertions need one context for many calls, so they borrow this one.
          handler: async (ctx) => {
            borrowed = ctx
          },
        },
      },
    }),
  ],
  { headless: true },
)

const context = async (adapter: Adapter, dryRun = false): Promise<Ctx> => {
  await callFn('sale.run', {}, { adapter, manifest, timezone: 'Asia/Ho_Chi_Minh', dryRun })
  return borrowed
}

const ROWS = [
  {
    id: 'a',
    at: '2026-08-22T09:59:59.999Z',
    on: '2026-08-21',
    qty: 1,
    weight: 0.5,
    price: '1.10',
    paid: true,
  },
  {
    id: 'b',
    at: '2026-08-22T10:00:00.000Z',
    on: '2026-08-22',
    qty: 2,
    weight: 1.5,
    price: '2.20',
    paid: true,
  },
  {
    id: 'c',
    at: '2026-08-22T10:00:00.001Z',
    on: '2026-08-23',
    qty: 2,
    weight: 2,
    price: '3.30',
    paid: false,
  },
]
const TAGS = [[true, false], [], { deep: [false, null, 1, 'x'] }]

const exercise = async (adapter: Adapter) => {
  await migrateOne(adapter, manifest)
  const ctx = await context(adapter)
  const T = ctx.table('sale.Line')
  const ids = async (query: Parameters<typeof ctx.db.all>[0]) =>
    (await ctx.db.all(query.orderBy(asc(T.id!)))).map((row) => row.id).join('')

  // Arrays that start with a boolean are JSON like any other.
  for (const [index, row] of ROWS.entries()) await ctx.db.insert('sale.Line', { ...row, tags: TAGS[index] })
  assert.deepEqual(
    (await ctx.db.all(from(T).orderBy(asc(T.id!)))).map((row) => row.tags),
    TAGS,
  )
  await ctx.db.update('sale.Line', { id: 'b' }, { tags: [false] })
  assert.deepEqual((await ctx.db.select('sale.Line', { id: 'b' }))[0]?.tags, [false])

  // One instant however it is spelled: a Date, an offset, seconds, or local wall time.
  for (const at of [
    new Date('2026-08-22T10:00:00Z'),
    '2026-08-22T17:00:00+07:00',
    '2026-08-22T10:00:00Z',
    '2026-08-22T17:00',
  ]) {
    assert.equal(await ids(from(T).where(eq(T.at!, at))), 'b', String(at))
    assert.equal(await ids(from(T).where(ne(T.at!, at))), 'ac')
    assert.equal(await ids(from(T).where(gt(T.at!, at))), 'c')
    assert.equal(await ids(from(T).where(gte(T.at!, at))), 'bc')
    assert.equal(await ids(from(T).where(lt(T.at!, at))), 'a')
    assert.equal(await ids(from(T).where(lte(T.at!, at))), 'ab')
    assert.equal(await ids(from(T).where(inArray(T.at!, [at]))), 'b')
    assert.equal(await ctx.db.count(from(T).where(gt(T.at!, at))), 1)
    assert.deepEqual(
      (await ctx.db.select('sale.Line', { at })).map((row) => row.id),
      ['b'],
    )
    assert.deepEqual(await ctx.db.update('sale.Line', { at }, { note: 'seen' }), { changes: 1 })
  }
  for (const wrong of ['soon', '1', 20260822, '2026-02-30']) {
    const refused = { code: 'E_INVALID_DATETIME', message: /sale\.Line\.at/ }
    await assert.rejects(ctx.db.all(from(T).where(gt(T.at!, wrong))), refused)
    await assert.rejects(ctx.db.select('sale.Line', { at: wrong }), refused)
  }
  assert.equal((await ctx.db.select('sale.Line', { at: null })).length, 0)

  // Keys and aggregates arrive in the type an ordinary read gives the field.
  const groups = await ctx.db.group(
    from(T)
      .groupBy({ col: T.paid! }, { col: T.qty! })
      .aggregate(
        { fn: 'count', as: 'rows' },
        { fn: 'count', col: T.note!, as: 'noted' },
        { fn: 'countDistinct', col: T.weight!, as: 'weights' },
        { fn: 'sum', col: T.qty!, as: 'qty' },
        { fn: 'avg', col: T.qty!, as: 'mean' },
        { fn: 'min', col: T.qty!, as: 'least' },
        { fn: 'max', col: T.qty!, as: 'most' },
        { fn: 'sum', col: T.weight!, as: 'weight' },
        { fn: 'sum', col: T.price!, as: 'price' },
        { fn: 'min', col: T.paid!, as: 'allPaid' },
        { fn: 'max', col: T.paid!, as: 'anyPaid' },
        { fn: 'max', col: T.at!, as: 'latest' },
        { fn: 'max', col: T.on!, as: 'day' },
        { fn: 'sum', col: T.rank!, as: 'empty' },
      )
      .orderGroupsBy({ by: 'price', dir: 'asc' }),
  )
  const line = (row: (typeof ROWS)[number], noted: number) => ({
    key: [row.paid, row.qty],
    count: 1,
    aggregates: {
      rows: 1,
      noted,
      weights: 1,
      qty: row.qty,
      mean: row.qty,
      least: row.qty,
      most: row.qty,
      weight: row.weight,
      price: String(Number(row.price)),
      allPaid: row.paid,
      anyPaid: row.paid,
      latest: row.at,
      day: row.on,
      empty: null,
    },
  })
  assert.deepEqual(groups, [line(ROWS[0]!, 0), line(ROWS[1]!, 1), line(ROWS[2]!, 0)])
  const [all] = await ctx.db.group(
    from(T)
      .groupBy({ col: T.at!, interval: 'year' })
      .aggregate(
        { fn: 'avg', col: T.qty!, as: 'mean' },
        { fn: 'min', col: T.paid!, as: 'allPaid' },
        { fn: 'max', col: T.paid!, as: 'anyPaid' },
      ),
  )
  assert.ok(Math.abs((all?.aggregates.mean as number) - 5 / 3) < 1e-12)
  assert.deepEqual([all?.key, all?.aggregates.allPaid, all?.aggregates.anyPaid], [['2026'], false, true])

  // Paging without a limit, and no silent meaning for a limited delete.
  assert.equal(await ids(from(T).offset(1)), 'bc')
  for (const query of [deleteFrom(T).limit(1), deleteFrom(T).offset(1), deleteFrom(T).orderBy(asc(T.id!))])
    await assert.rejects(ctx.db.del(query), { code: 'E_DELETE_LIMIT' })

  // Only db.del runs a delete: the read methods carry none of its refusals.
  await ctx.db.insert('sale.Ledger', { id: 'kept' })
  const L = ctx.table('sale.Ledger')
  for (const reader of [ctx, await context(adapter, true)])
    for (const method of ['all', 'one', 'count'] as const)
      for (const target of [L, T])
        await assert.rejects(reader.db[method](deleteFrom(target)), { code: 'E_NOT_A_READ' }, method)
  assert.equal(await ctx.db.count(from(L)), 1)
  assert.equal(await ids(from(T)), 'abc')
  assert.deepEqual(
    ctx.writes.filter((write) => write.op === 'delete'),
    [],
  )
}

test('query: SQLite answers the portable contract', async (t) => {
  const adapter = sqliteAdapter()
  await adapter.open()
  t.after(() => adapter.close())
  await exercise(adapter)
})

test('query: PostgreSQL answers the portable contract', live, async (t) => {
  const admin = postgresAdapter(adminUrl.toString(), { max: 1 })
  await admin.open()
  const name = `ket_query_${randomUUID().replaceAll('-', '')}`
  await admin.exec(`CREATE DATABASE ${name}`)
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const adapter = postgresAdapter(url.toString(), { max: 2 })
  t.after(async () => {
    await adapter.close().catch(() => {})
    await admin.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    await admin.close()
  })
  await adapter.open()
  await exercise(adapter)
  const ctx = await context(adapter)
  const T = ctx.table('sale.Line')
  // An ordinary read keeps an integer no number can hold as text, and so does a sum.
  await adapter.run('UPDATE sale_line SET qty = 9007199254740992')
  const [huge] = await ctx.db.group(
    from(T).groupBy({ col: T.qty! }).aggregate({ fn: 'sum', col: T.qty!, as: 'sum' }),
  )
  assert.deepEqual([huge?.key, huge?.aggregates.sum], [['9007199254740992'], '27021597764222976'])
})

test('query: MySQL binds a datetime predicate as the instant it names', () => {
  const T = table(manifest, 'sale.Line')
  const bound = (value: unknown) =>
    from(T).where(gt(T.at!, value)).toSQL('mysql', { timezone: 'Asia/Ho_Chi_Minh' }).params
  for (const at of ['2026-08-22T17:00', '2026-08-22T17:00:00+07:00', new Date('2026-08-22T10:00:00Z')])
    assert.deepEqual(bound(at), ['2026-08-22 10:00:00.000'])
})
