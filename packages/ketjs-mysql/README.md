# KetJS MySQL adapter

`@faifoapp/ketjs-mysql` is the explicit MySQL 8.4 LTS adapter for KetJS. It
uses `mysql2` via an optional peer that applications using MySQL must install
alongside the adapter. Neither KetJS core nor the SQLite/PostgreSQL adapters
load the MySQL driver. The package is first released with KetJS 1.1.0-rc.1 and shares the framework version.

The adapter takes a single-database `mysql://` URL, defaults to
`KET_MYSQL_URL`, and rejects URL query options. Supply `{ tls: true }` for
verified TLS or `{ tls: { ca } }` with your CA certificate. With TLS, use the
DNS name printed in the server certificate, not its IP address. `max` sets the pool
size and `connectTimeoutMs` sets the connection timeout. The adapter checks
the server family and release on open. MariaDB is not supported.

Each transaction has one reserved connection and admits only SELECT, INSERT,
UPDATE and DELETE. MySQL DDL implicitly commits and cannot run on a transaction
adapter. Run schema changes independently of application transactions.

The schema uses InnoDB and case-, accent- and trailing-space-sensitive
`utf8mb4_0900_bin` for identifiers, references and text values. IDs and
references and framework-injected company and branch keys allow 191 Unicode characters, and TEXT allows 65,535 UTF-8 bytes.
Integers are signed BIGINT with safe-integer application inputs. Float fields
use DOUBLE and accept finite JavaScript numbers. For exact large integer
parameters in raw adapter SQL, pass a `bigint` or a string. DECIMAL(65,30)
holds a fixed-scale exact decimal, passed as text without rounding. Booleans
are TINYINT(1), JSON values use native JSON, and DATE is a calendar string.
DATETIME(3) is interpreted in UTC and returned as an ISO timestamp. MySQL
temporal fields support years 1000 through 9999.

## Deployment and schema

After the adapter is released, install it with `mysql2`. Configure the workspace
to use the same opened adapter for runtime and read-only migration inspection.

```ts
// File: example-app/ket.workspace.ts
import { defineDeployment } from '@faifoapp/ketjs'
import { mysqlAdapter } from '@faifoapp/ketjs-mysql'
import { inventory } from './inventory.js'

async function openMySql() {
  const adapter = mysqlAdapter(process.env.KET_MYSQL_URL, { tls: true })
  await adapter.open()
  return adapter
}

export const deployment = defineDeployment({
  name: 'inventory',
  datastore: 'main',
  modules: [inventory],
  headless: true,
  companies: true,
  migration: { mode: 'artifact', dialect: 'mysql', directory: 'migrations/main/mysql' },
  serve: { openStore: openMySql, openReadStore: openMySql },
})
```

Generate and review the artifact before applying it.

```bash
# Run from: example-app
ket migrate generate --workspace dist/ket.workspace.js --datastore main --dialect mysql --dir migrations/main/mysql
mysql --login-path=inventory-admin --database=inventory < migrations/main/mysql/REVIEWED_FILE.sql
ket migrate status --workspace dist/ket.workspace.js --deployment inventory
```

The file name is the exact artifact under review. Apply files in order, one
at a time. MySQL DDL commits independently, so a failed batch can leave a
partial schema. Resolve that catalog against the committed SQL or restore a
backup before retrying status. Status compares model tables, engine and
collations, columns, primary keys and index definitions against the committed
schemas and rejects partitions and unexpected triggers. Because MySQL hides
trigger metadata from accounts without `TRIGGER`, the catalog account must
have a direct database-wide `TRIGGER` grant. An unrestricted direct global
`TRIGGER` grant also works when MySQL partial revokes are disabled.
Give the grant to the account used for deployment readiness at boot and to
the account used by `serve.openReadStore` for `ket migrate status`. Status
reports the latest matching artifact without writing migration history.
Run schema changes while application writers and other schema
operators are stopped. The datastore must be dedicated to the deployment's
committed models and the KetJS session, sequence, job and schedule tables.

Only additive model migrations are supported. MySQL does not support this
package's auto-apply, legacy migration, baseline or manual transaction
callback paths. Use `ket migrate generate --dialect mysql` for SQL output.
The legacy `renderSql` API rejects MySQL adapters. KetJS verifies the session
and document sequence tables before serving traffic. On startup, each datastore
initializes a missing `ket_sequence` table with a single InnoDB `CREATE TABLE`
after the model artifact chain matches. The startup account needs `CREATE` for
the first initialization and the runtime account needs `SELECT`, `INSERT`, and
`UPDATE` on `ket_sequence`. `ctx.sequence()` uses a company-local counter by
default and participates in the caller's transaction when there is one.
For direct sequence API calls inside `adapter.tx`, call `peekSequenceNumber`
on the same open root adapter before starting the transaction. This verifies
the existing table or initializes a missing one. A transaction on an
unprepared adapter rejects sequence calls before accessing the counter.

Database-backed idempotency, rate limits and the database stream store are not
supported. Functions that require KetJS transactional idempotency are not
supported. Use the public adapter transaction boundary for an in-process unit
of work. Use `ctx.tx` in HTTP function handlers when a later failure must roll
back earlier writes. Ordinary HTTP functions do not run in an implicit transaction.
A deployment can configure an explicit custom stream store. Grouped
queries, temporal buckets, non-null JSON predicates and indexes over TEXT or
JSON fields are not supported. Foreign keys and constraints not declared by the
KetJS model/artifact are outside this catalog contract.

## Durable jobs, schedules and the worker

`ctx.jobs.enqueue`, `runAt`, `uniqueKey`, scheduled jobs and `ket worker` run on
MySQL 8.4. After the model artifact chain matches, startup initializes a missing
`ket_job` table when the deployment declares jobs, and a missing `ket_schedule`
table when a job declares a `schedule`. Each table is one InnoDB
`CREATE TABLE` issued outside any transaction; status and startup verify the
shape of a table that already exists, and status accepts either table being
absent. A transaction on an adapter that has not been prepared rejects enqueue
before it accesses `ket_job`. Call `createQueue` on the same open root adapter
before starting an `adapter.tx` that enqueues directly.

| Table | Startup account | Runtime account |
| --- | --- | --- |
| `ket_job` | `CREATE` for the first initialization | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `ket_schedule` | `CREATE` for the first initialization | `SELECT`, `INSERT`, `UPDATE` |

`DELETE` on `ket_job` is needed only for `ket jobs prune`. The catalog checks
above also apply, including the direct database-wide `TRIGGER` grant.

An enqueue inside `ctx.tx` joins that InnoDB transaction, so a rollback removes
the job with the business rows. MySQL has no partial indexes, so `ket_job`
holds two stored generated columns, `fetch_ready` and `unique_scope`, that are
`NULL` outside the states the queue indexes. A repeated active `uniqueKey`
fails one statement with a duplicate key, which leaves the caller's transaction
usable and returns the existing job. A `uniqueKey` may hold at most 255
characters. Timestamps are `DATETIME(3)` in UTC.

Workers read the due candidates without locks, then lock the chosen primary
keys with `SELECT ... FOR UPDATE SKIP LOCKED`, so concurrent workers never
claim the same job and never lock rows they do not take. Leases, heartbeats,
retries with backoff, timeouts, rescue after an expired lease and the
per-queue concurrency in `worker.queues` behave as on PostgreSQL. A schedule
tick is claimed by inserting its row under the primary key or moving it
forward with a compare-and-set update, so one tick runs once however many
workers sweep it.

MySQL has no `LISTEN/NOTIFY`. Workers poll: each idle pass doubles the wait
from `worker.pollMinMs` (default 100 ms) up to `worker.pollMaxMs` (default
2,000 ms), a pass that claims work returns to the minimum, and a worker polls
again as soon as one of its own jobs finishes. Lower `pollMaxMs` to shorten the
delay before an idle worker sees a new job, at the cost of one candidate query
per configured queue on every pass.

```ts
// File: example-app/ket.workspace.ts
export const deployment = defineDeployment({
  name: 'inventory',
  datastore: 'main',
  modules: [inventory],
  headless: true,
  companies: true,
  migration: { mode: 'artifact', dialect: 'mysql', directory: 'migrations/main/mysql' },
  serve: { openStore: openMySql, openReadStore: openMySql },
  worker: {
    queues: { default: 1, mail: 4 },
    pollMinMs: 100,
    pollMaxMs: 1_000,
  },
})
```

Run the worker as its own process role:

```bash
# Run from: example-app
ket worker --workspace dist/ket.workspace.js --deployment inventory
```

## Focused live tests

With MySQL 8.4 server and client binaries installed, run the adapter, HTTP
deployment and durable job tests against disposable databases and ephemeral
verified TLS.

```bash
# Run from: ketjs
npm ci
MYSQL_BASE=/usr/local/mysql bash tools/test-mysql-live.sh
```
