---
title: Queries and changesets
description: Read and write ketjs data with immutable queries, validated changesets, and transactions.
group: Data contracts
order: 3
---

ketjs exposes data access only through an operation context. Queries are immutable values that can be
inspected before execution; changesets cast and validate untrusted input before persistence.

## Build a query

```ts
// File: src/modules/order/functions.ts
import { asc, desc, eq, from, gte, like } from '@faifoapp/ketjs'

const Orders = ctx.table('sales.Order')

const query = from(Orders)
  .select(Orders.id, Orders.number, Orders.total)
  .where(eq(Orders.active, true), gte(Orders.total, 100))
  .where(like(Orders.number, 'SO%'))
  .orderBy(desc(Orders.total), asc(Orders.number))
  .limit(50)
  .offset(0)

const rows = await ctx.db.all(query)
```

Each builder call returns a new `Query`; the previous value is unchanged. Additional `where()` calls
combine with `AND`, which allows several modules or helpers to narrow a query without mutating shared
state.

## Expression helpers

Import expression helpers from `@faifoapp/ketjs`:

| Helper | SQL intent |
| --- | --- |
| `eq`, `ne` | Equality and inequality. |
| `gt`, `lt`, `gte`, `lte` | Ordered comparisons. |
| `like`, `ilike` | Pattern comparison; `ilike` ignores case. |
| `inArray` | Membership; an empty array becomes an always-false expression. |
| `isNull`, `isNotNull` | Null checks. |
| `and`, `or`, `not` | Boolean composition. |
| `asc`, `desc` | Sort direction. |

Column handles must come from `ctx.table()` or `table(manifest, model)`. Plain strings are rejected.
Values are always parameterized rather than interpolated into SQL.

A comparison operator and a sort direction are SQL tokens rather than values, so they cannot be bound
as parameters. Both are checked where the query is built and again where it is rendered: an operator
outside `=`, `<>`, `>`, `<`, `>=`, `<=` throws `E_INVALID_OPERATOR`, and a direction other than `asc` or
`desc` throws `E_INVALID_ORDER`. When a filter menu or a sort header sends the choice in a request,
`numericCompare(col, op, value)` and `orderBy({ col, dir })` can take it as it arrives; nothing else
reaches SQL text.

A `like` value is a pattern, so `%` and `_` in it are wildcards. A search box that passes what a person
typed straight to `like` matches more than they asked for: `50%` finds every value starting with `50`.
It stays inside the caller's scope, but the result is wrong. Escape the text with `likeLiteral()`, add
the wildcards you mean, and pass `true` as the third argument so the statement declares the escape
character:

```ts
// File: src/modules/sales/functions/search-orders.ts
import { from, ilike, likeLiteral } from '@faifoapp/ketjs'

const orders = ctx.table('sales.Order')
const rows = await ctx.db.all(
  from(orders).where(ilike(orders.number, `%${likeLiteral(input.q)}%`, true)),
)
```

## Execute reads and deletes

```ts
// File: src/modules/order/functions.ts
const one = await ctx.db.one(from(Orders).where(eq(Orders.id, orderId)))
const count = await ctx.db.count(from(Orders).where(eq(Orders.active, true)))
const all = await ctx.db.all(from(Orders).preload('customer', 'lines'))
```

Use a delete query when its condition benefits from the query builder:

```ts
// File: src/modules/order/functions.ts
import { deleteFrom, eq } from '@faifoapp/ketjs'

await ctx.db.del(deleteFrom(Orders).where(eq(Orders.id, orderId)))
```

Only `ctx.db.del()` runs a delete query. `ctx.db.all()`, `one()` and `count()` refuse one with
`E_NOT_A_READ`, because they carry neither the append-only refusal nor the dry run and write record. A
delete cannot be ordered, limited or offset on SQLite or PostgreSQL and fails with `E_DELETE_LIMIT`:
read the ids first and delete with `inArray(Orders.id, ids)`.

A `datetime` value in a predicate, in `ctx.db.select()` or in an update filter is read exactly as a
write reads it: a `Date`, text with an offset, or text without one in the deployment timezone. All name
one instant and match the stored row on every database. A value that is none of these fails with
`E_INVALID_DATETIME`. A date alone is UTC midnight here too; for a whole local day use
`localDayRange(day, timezone)` or a list filter. Code that renders a query itself passes the timezone:
`query.toSQL('postgres', { timezone })`.

A delete query has a write effect. The context checks every model touched by an expression or preload
against the current function or job's declarations before the adapter executes SQL.

Convenience methods remain available for simple operations:

```ts
// File: src/modules/order/functions.ts
await ctx.db.select('sales.Order', { active: true })
await ctx.db.insert('sales.Order', row)
await ctx.db.update('sales.Order', { id }, patch)
```

Update filters and patch keys are validated against the manifest. Updates require a non-empty filter,
and scope columns cannot be moved through a patch.

Prefer query values for complex reads and deletes because their complete reach is inspectable.

## Group and aggregate

Build a grouped query from the same immutable value and execute it with `ctx.db.group()`:

```ts
// File: src/modules/order/functions.ts
const summary = await ctx.db.group(
  from(Orders)
    .where(eq(Orders.active, true))
    .groupBy({ col: Orders.confirmedAt, interval: 'month', timezone: 'Asia/Ho_Chi_Minh' })
    .aggregate({ fn: 'sum', col: Orders.total, as: 'total' })
    .orderGroupsBy({ by: 'key', dir: 'asc' }),
)
```

Each result has `key`, `count`, and `aggregates`. Supported aggregates are `count`,
`countDistinct`, `sum`, `avg`, `min`, and `max`. Group queries use the same declared-effect and row
scope checks as ordinary reads. Date buckets accept `day`, ISO `week`, `month`, `quarter`, and `year`;
SQLite and PostgreSQL produce the same stable local-calendar keys.

`timezone` decides which local day a `datetime` falls on. A `date` is already a calendar day, so its
bucket is always the stored day and `timezone` does not move it. The same holds for `bucketEq`, so
opening a group lists the rows it counted. Neither depends on the PostgreSQL session's `TimeZone`.

MySQL does not support grouped queries, date buckets or aggregates: `ctx.db.group()` and a bucket
predicate fail with `E_MYSQL_QUERY` before any SQL is sent. Reduce the selected rows in the function, or
keep a summary table that the writes maintain.

Keys and aggregates have the same types on SQLite and PostgreSQL, those of an ordinary read:

| Value | Type |
| --- | --- |
| `count`, `countDistinct`, and `avg` of `int` or `float` | number |
| `int` key, `sum`, `min`, `max` | number; past the safe integer range, text on PostgreSQL and a driver error on SQLite, as in an ordinary read |
| `float` key, `sum`, `min`, `max` | number |
| `decimal` key and every `decimal` aggregate | exact canonical string |
| `bool` key, `min` (all true), `max` (any true) | boolean |
| `date`, `datetime` | `YYYY-MM-DD`, ISO-8601 UTC text |
| Any value over no rows, such as `sum` of only nulls | `null` |

`{ fn: 'count', as: 'rows' }` renders `COUNT(*)`. Add `col` to count only non-null values, for example
`{ fn: 'count', col: Orders.total, as: 'priced' }`. Row and group ordering is explicit and portable:
ascending puts nulls last, while descending puts nulls first on both adapters.

For decimal fields, SQLite predicates and ordering compare exact normalized parts instead of coercing
through `REAL`. Group keys and `countDistinct` use numeric equivalence, so `1.0` and `1.00` belong to
one canonical `1` group. Decimal `sum`, `min`, and `max` use exact string/`BigInt` aggregates. ketjs
canonicalizes computed decimal group keys and aggregates on both adapters; ordinary selected fields
still decode byte for byte as stored.

An unrounded decimal `avg` fails on both adapters with `E_DECIMAL_AVG_ROUNDING_REQUIRED`: an average can
be a non-terminating rational, so the database must not silently choose the result scale. Make the
contract explicit when a finite result is appropriate:

```ts
// File: src/modules/order/functions.ts
from(Orders)
  .groupBy({ col: Orders.currency })
  .aggregate({
    fn: 'avg',
    col: Orders.total,
    as: 'average',
    scale: 2,
    rounding: 'half-away-from-zero',
  })
```

ketjs then performs exact decimal arithmetic on SQLite and renders PostgreSQL `NUMERIC` rounding with
the same tie-breaking rule. Request `sum` and `count` and divide in the domain instead when another
rounding policy is required. These guarantees apply to ketjs queries; raw SQLite SQL keeps SQLite's
native type/coercion rules.

Column handles from `table()`/`ctx.table()` are opaque manifest-backed values carrying runtime `base`
metadata. Hand-built objects are rejected even when they spell `{ model, name, base }`: accepting a
forged base could select SQL semantics that do not match the physical column.

## Declarative list search

`defineListSearch()` declares explicit allowlists for searchable, filterable, groupable, and sortable
fields. `parseListState()` and `encodeListState()` make the URL canonical state, while
`compileListFilter()` turns the validated filter tree into parameterized expressions.

Pass the reader's timezone to `compileListFilter(spec, state, { timezone })`. A `datetime` filter value
with a time is the instant a write of it would store: text with an offset, or local wall time in that
timezone. A date alone is that whole local day, so `lt`, `equals` and `gt` split the rows between
them, `lte` includes the day and `between` runs from the start of the first day up to the start of the
second. A value that is neither fails with `E_LIST_FILTER`; `parseListState()` drops such a filter from a
URL first, so an empty or misspelt date does not fail the page.

Custom filters support nested `and`/`or` groups. Default limits are four levels, 25 rules, three group
levels, and ten open group paths. Unknown URL presets, groups, and sorts and invalid filters are dropped
with warnings; server compilation independently rejects an invalid filter with `E_LIST_FILTER`.

Preset filters in the same declared group combine with `OR`; different preset groups, search text,
and custom filter trees combine with `AND`. Case-insensitive contains searches escape SQL wildcard
characters. Datetime calendar-day filters accept an IANA timezone and compile to UTC half-open ranges,
including days shortened or lengthened by daylight-saving transitions.

## Build a changeset

```ts
// File: src/modules/order/functions.ts
const changes = ctx
  .change('sales.Order', input)
  .cast(['id', 'number', 'customerId', 'orderedOn', 'total'])
  .required(['id', 'number', 'customerId', 'orderedOn'])
  .validate('total', (value) => Number(value) >= 0 || 'must not be negative')
  .put('active', true)

if (!changes.valid) return { ok: false, errors: changes.errors }

await ctx.db.commit(changes)
```

Only fields named in `cast()` can enter `changes`. Other input keys appear in `changes.dropped` and
are never written. This allow-list is ketjs's mass-assignment boundary.

`put()` sets a server-controlled value after casting. Do not cast a field and then assume the client
could not control it.

## Insert and update changesets

Pass a base row for updates:

```ts
// File: src/modules/order/functions.ts
const current = await ctx.db.one(from(Orders).where(eq(Orders.id, input.id)))
if (!current) return { ok: false, code: 'not_found' }

const changes = ctx
  .change('sales.Order', input, current)
  .cast(['number', 'orderedOn', 'total'])

await ctx.db.commit(changes, { id: current.id })
```

The changeset records only real differences from `base`. Without a base row, its action is `insert`;
with a base row, its action is `update`. Committing an invalid changeset throws
`E_INVALID_CHANGESET` with its structured field errors.

## Casting behavior

Changesets derive casts from the manifest:

- `int` accepts a safe integer or a plain decimal integer string such as `-12`; hexadecimal, exponent
  and fractional spellings (`0x10`, `1e3`, `1.0`) and values past `Number.MAX_SAFE_INTEGER` are invalid.
  `float` accepts finite numeric strings when conversion is unambiguous.
- `decimal` accepts finite numbers or plain decimal strings and normalizes exponent notation for
  storage. It always reads back as the exact string the column holds, so `12.50` stays `12.50` and a
  value past the range of a JS number keeps every digit. Coerce where you compute — `Number(row.total)`
  — and write the result back as a number if that is easier; the write renders it. Reading never
  rounds, which is what makes `{ ...row, note }` safe on a table that holds money.
- `bool` accepts booleans, `0`/`1`, and the strings `"false"`/`"true"`.
- `date` requires a valid `YYYY-MM-DD` calendar date.
- `datetime` accepts a `Date` or ISO-8601 text — `YYYY-MM-DD`, optionally followed by a `T` or a space and
  `HH:MM` with optional seconds and fraction, then an optional `Z` or `±HH:MM` offset — and stores it as ISO-8601 UTC. Text the engine
  would merely guess at, such as `1`, `yesterday` or `Oct 21 2026`, is invalid, as is an impossible
  date or hour. An offset is normalised on the way in, so the same instant is the same text in SQLite
  and in Postgres — and so the stored text sorts chronologically, which is what a range query compares.
  Date-time text without an offset, which is what a `datetime-local` input sends, is read as wall-clock
  time in the deployment timezone (`KET_TIMEZONE`, UTC when unset), never in the timezone of the server
  process. A date alone, such as `2026-10-21`, is UTC midnight, as `Date` reads it, so its first ten
  characters read back as the same day. It reads back as the UTC text, never as a `Date`; `date` likewise stays `YYYY-MM-DD` on both.
- `json` accepts objects, including arrays; scalar strings are rejected.

Inspect `changeset.toJSON()` when returning validation data to a UI or agent.

The same readings hold on every path that writes. Function input declared as `int` must be a safe
integer and input declared as `datetime` must be date-time text as above, or the call fails with
`E_INVALID_INPUT`. A direct `ctx.db.insert()` or `ctx.db.update()` that skips the changeset refuses an
impossible `date` with `E_INVALID_DATE` and a `datetime` it cannot read with `E_INVALID_DATETIME`, and
normalises an accepted instant to UTC text exactly as a changeset does. `parseDateTime(value, timezone)`
exposes that parser for code that needs the instant before writing.

## Atomic operations

Use `insertIfAbsent()` when a declared unique index should settle a race:

```ts
// File: src/modules/order/functions.ts
const result = await ctx.db.insertIfAbsent('sales.Sequence', {
  id: sequenceId,
  key: 'order',
  next: 1,
})

if (!('dryRun' in result) && !result.inserted) {
  // Another transaction already created the unique row.
}
```

Use `compareAndSet()` for optimistic concurrency:

```ts
// File: src/modules/order/functions.ts
const result = await ctx.db.compareAndSet(
  'sales.Order',
  { id: orderId },
  { revision: expectedRevision },
  { revision: expectedRevision + 1, status: 'confirmed' },
)
```

The returned `matched` flag distinguishes a successful update from stale state.

## Transactions

Run related writes through `ctx.tx()`:

```ts
// File: src/modules/order/functions.ts
await ctx.tx(async (tx) => {
  await tx.db.commit(orderChanges)
  await tx.db.commit(lineChanges)
  await tx.jobs.enqueue('sales.confirmOrder', { orderId })
})
```

The callback receives a context bound to one adapter transaction. `BEGIN`, the body, and `COMMIT` run
on one database session, and the call resolves only when the database confirmed the commit.

On PostgreSQL a transaction that cannot be confirmed rejects with one of these codes. Over HTTP they
answer `500 E_INTERNAL`, and the detail stays in the server log:

| Code | Meaning | Stored? |
| --- | --- | --- |
| `E_TRANSACTION_LOST` | The session ended before `COMMIT` was sent: a restart, a failover, a terminated backend or `idle_in_transaction_session_timeout`. Nothing more is sent. | No |
| `E_TRANSACTION_ROLLED_BACK` | A statement failed, the body caught the error and returned, and PostgreSQL answered `COMMIT` with `ROLLBACK`. The `cause` is the failed statement's error. | No |
| `E_COMMIT_UNKNOWN` | The session ended while `COMMIT` was in flight. | Unknown |
| `E_TRANSACTION_ENDED` | The body sent `COMMIT` or `ROLLBACK` itself through a raw adapter. | What its own `COMMIT` stored |

Retrying is safe after the first two. After `E_COMMIT_UNKNOWN`, read the data back or use an
idempotency key before repeating the operation.

SQLite lets one connection write at a time. `ctx.tx` takes the write lock when it begins, and a
transaction or a single statement that finds the lock held by another connection or process waits up to
five seconds before it fails with `database is locked`. Reads do not wait for a writer. The wait is
longer than any transaction should be open: keep provider calls and other slow work outside `ctx.tx`.
Two cases are not waited out. A script of several statements given to a raw adapter's `exec()` outside
a transaction fails at once, because its first statements may already have committed; run it inside
`adapter.tx()`. A transaction that waits for a second adapter on the same file can only time out, since
it holds the lock the other one needs.

Do not catch a failed statement and carry on. PostgreSQL aborts the whole transaction at the first
error, while SQLite and MySQL undo only the duplicate insert, so such a body commits on two databases
and rejects on the third. Use `insertIfAbsent()` instead.

Jobs enqueued through the transaction commit atomically with business rows. A rollback removes both
the writes and the job notification.

Nested adapter transactions are not supported. Keep the transaction boundary at the business
operation level.

## Document numbers

`ctx.sequence()` takes the next number in a named sequence:

```ts
// File: src/modules/sale/functions.ts
const number = await ctx.sequence('sale.order')
const name = `S${String(number).padStart(5, '0')}`
```

It returns a **number**, never a formatted string. Turning 42 into `S00042` or `POS/00042` is the
domain's decision — a framework that chose the format would be choosing an invoice format for a tax
authority it has never heard of.

**Counted per company by default.** `ctx.sequence('sale.order')` gives each company its own count.
Pass `{ shared: true }` for one count across the tenant. The default is that way round because two
legal entities issuing the same invoice number is a bug nobody notices until an auditor does, and it
would be caused by forgetting a parameter.

`{ start: 1000 }` decides where a sequence opens the first time anybody asks; it is ignored once the
sequence exists. Numbers stay JavaScript numbers: allocation stops with `E_SEQUENCE_RANGE` beyond the
largest safe integer, 9,007,199,254,740,991, on every database.

PostgreSQL keeps the counter in a `BIGINT` column. A table created before 1.1.0-rc.4 has a 32-bit
column, and the first sequence call of the new release widens it under the framework's schema lock, so
the database role must own the table.

### Whether numbers are gapless is decided by where you take them

The counter moves in whatever transaction the caller is already in.

```ts
// File: src/modules/sale/functions.ts
await ctx.tx(async (tx) => {
  const number = await tx.sequence('sale.order')      // rolls back with the order
  await tx.db.commit(orderChanges)
})
```

Taken inside the transaction that writes the document, a rollback takes the number back with it.
Taken outside, a later failure leaves a gap, and no counter can know that happened.

A dry-run reads the sequence without consuming a number, so a preview cannot make the real command
that follows skip one. The preview number is therefore not reserved.

MySQL 8.4 initializes its sequence table before serving requests. It allocates outside an explicit
transaction using a short transaction of its own. The first use inside a raw adapter transaction
requires preparation on the same open adapter. Deployment boot prepares the deployment's adapter.
For a standalone adapter, call `peekSequenceNumber` on the root adapter before opening the
transaction. Sequence calls inside an unprepared transaction fail before accessing the counter.
MySQL limits the encoded company and name key to 3,072 bytes.

### Under contention

Every document of one kind funnels through one row, so a bulk import is a stampede by design. The
read and compare-and-set retry with jittered backoff: losing the race there is normal rather than
exceptional, and what must not happen is giving up while the row is live and turning a valid order
into a spurious failure. After 64 attempts it raises `E_SEQUENCE_CONTENDED`, which means one row is
carrying more concurrent allocation than it can and the sequence wants splitting.
MySQL serializes allocations for a sequence with an InnoDB row lock and uses a compare-and-set
when multiple calls share that transaction.

## Dry-run

Functions declaring `dryRun: true` may be called with dry-run enabled. Context write methods report
the intended mutation in `ctx.writes` without committing it:

```ts
// File: src/modules/order/functions.ts
const preview = await client.call('sales.createOrder', input, { dryRun: true })
console.log(preview.writes)
```

Validation and declared-effect checks still run. Dry-run is a preview of the real operation, not a
permission bypass.
