import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  asc,
  bucketEq,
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
  type GroupInterval,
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

/**
 * Buckets next to every boundary the intervals have. `at` is written so that a zone ahead of UTC
 * and a zone behind it both move some rows to another day, month, quarter and year.
 */
const BUCKET_ROWS = [
  { id: 'a', on: '2025-12-31', at: '2025-12-31T18:30:00.000Z' },
  { id: 'b', on: '2026-01-01', at: '2026-01-01T03:30:00.000Z' },
  { id: 'c', on: '2026-09-30', at: '2026-09-30T18:30:00.000Z' },
  { id: 'd', on: '2026-10-01', at: '2026-10-01T03:30:00.000Z' },
  { id: 'e', on: '2026-10-31', at: '2026-10-31T18:30:00.000Z' },
  { id: 'f', on: '2026-11-01', at: '2026-11-01T03:30:00.000Z' },
]

/** The keys of a calendar date, or of the local date an instant falls on, for rows a to f. */
const keysOf = (days: string[]): Record<GroupInterval, string[]> => ({
  day: days,
  week: days.map((day) => {
    const monday = new Date(`${day}T00:00:00Z`)
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7))
    return monday.toISOString().slice(0, 10)
  }),
  month: days.map((day) => day.slice(0, 7)),
  quarter: days.map((day) => `${day.slice(0, 4)}-Q${Math.ceil(Number(day.slice(5, 7)) / 3)}`),
  year: days.map((day) => day.slice(0, 4)),
})

const STORED_DAYS = BUCKET_ROWS.map((row) => row.on)
const INSTANT_DAYS = {
  UTC: STORED_DAYS,
  'Asia/Ho_Chi_Minh': ['2026-01-01', '2026-01-01', '2026-10-01', '2026-10-01', '2026-11-01', '2026-11-01'],
  'America/New_York': ['2025-12-31', '2025-12-31', '2026-09-30', '2026-09-30', '2026-10-31', '2026-10-31'],
}

const seedBuckets = async (adapter: Adapter): Promise<Ctx> => {
  await migrateOne(adapter, manifest)
  const ctx = await context(adapter)
  for (const row of BUCKET_ROWS)
    await ctx.db.insert('sale.Line', { ...row, qty: 1, weight: 1, price: '1', paid: true, tags: [] })
  return ctx
}

/** Every group must hold exactly the rows `keys` names, and opening it must list those rows. */
const assertBuckets = async (ctx: Ctx, field: 'on' | 'at', daysIn: (timezone: string) => string[]) => {
  const T = ctx.table('sale.Line')
  const col = T[field]!
  for (const timezone of Object.keys(INSTANT_DAYS))
    for (const [interval, keys] of Object.entries(keysOf(daysIn(timezone))) as [GroupInterval, string[]][]) {
      const expected = [...new Set(keys)].sort().map((key) => ({
        key,
        rows: BUCKET_ROWS.filter((_, index) => keys[index] === key).map((row) => row.id),
      }))
      const groups = await ctx.db.group(
        from(T).groupBy({ col, interval, timezone }).orderGroupsBy({ by: 'key', dir: 'asc' }),
      )
      const where = `${field} by ${interval} in ${timezone}`
      assert.deepEqual(
        groups.map((group) => [group.key[0], group.count]),
        expected.map(({ key, rows }) => [key, rows.length]),
        where,
      )
      for (const { key, rows } of expected)
        assert.deepEqual(
          (
            await ctx.db.all(
              from(T)
                .where(bucketEq(col, interval, timezone, key))
                .orderBy(asc(T.id!)),
            )
          ).map((row) => row.id),
          rows,
          `${where}: open ${key}`,
        )
    }
}

const storedDays = () => STORED_DAYS
const instantDays = (timezone: string) => INSTANT_DAYS[timezone as keyof typeof INSTANT_DAYS]

test('query: SQLite buckets a date as stored and a datetime in the requested timezone', async (t) => {
  const adapter = sqliteAdapter()
  await adapter.open()
  t.after(() => adapter.close())
  const ctx = await seedBuckets(adapter)
  await assertBuckets(ctx, 'on', storedDays)
  await assertBuckets(ctx, 'at', instantDays)
})

for (const session of Object.keys(INSTANT_DAYS))
  test(`query: PostgreSQL buckets the same in a ${session} session`, live, async (t) => {
    const admin = postgresAdapter(adminUrl.toString(), { max: 1 })
    await admin.open()
    const name = `ket_bucket_${randomUUID().replaceAll('-', '')}`
    await admin.exec(`CREATE DATABASE ${name}`)
    await admin.exec(`ALTER DATABASE ${name} SET timezone TO '${session}'`)
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    const adapter = postgresAdapter(url.toString(), { max: 2 })
    t.after(async () => {
      await adapter.close().catch(() => {})
      await admin.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await admin.close()
    })
    await adapter.open()
    assert.equal((await adapter.all(`SELECT current_setting('TimeZone') AS zone`))[0]?.zone, session)
    const ctx = await seedBuckets(adapter)
    await t.test('a date keeps its stored day', () => assertBuckets(ctx, 'on', storedDays))
    await t.test('a datetime moves to the requested timezone', () => assertBuckets(ctx, 'at', instantDays))
  })

test('query: MySQL binds a datetime predicate as the instant it names', () => {
  const T = table(manifest, 'sale.Line')
  const bound = (value: unknown) =>
    from(T).where(gt(T.at!, value)).toSQL('mysql', { timezone: 'Asia/Ho_Chi_Minh' }).params
  for (const at of ['2026-08-22T17:00', '2026-08-22T17:00:00+07:00', new Date('2026-08-22T10:00:00Z')])
    assert.deepEqual(bound(at), ['2026-08-22 10:00:00.000'])
})
