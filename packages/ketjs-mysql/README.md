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
A `text` or `text?` field that appears in any model index, including a framework
relation or scope index, is stored as `VARCHAR(191)` with `utf8mb4_0900_bin`
instead of TEXT. Writes of more than 191 Unicode characters to such a field fail
with `E_MYSQL_FIELD` naming `model.field`. MySQL never truncates them. Text fields
outside every index remain TEXT. The artifact writer, `ket migrate status` and
the write path apply the same rule.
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
committed models and the KetJS session, sequence, idempotency and rate limit stores.

Only additive model migrations are supported. Adding an index over a text field
that an earlier artifact already created as TEXT would change its column type,
so artifact generation rejects it. Index a new optional text field instead.
An index key may hold up to 16 columns and 3,072 bytes. Each indexed text field
uses 764 bytes, so four indexed text fields fit in one key. Indexes over JSON
fields are rejected.

MySQL does not support this
package's auto-apply, legacy migration, baseline or manual transaction
callback paths. Use `ket migrate generate --dialect mysql` for SQL output.
The legacy `renderSql` API rejects MySQL adapters. KetJS verifies the session,
sequence, idempotency and rate limit tables before serving traffic. On startup,
after the model artifact chain matches, each datastore initializes each missing
system table with a single InnoDB `CREATE TABLE` outside any transaction and
verifies its shape. `ket migrate status` accepts these tables whether or not
they exist yet and checks their structure when they do.

| Table | Used by | Startup account | Runtime account |
| --- | --- | --- | --- |
| `ket_sequence` | `ctx.sequence()` and the sequence APIs | `CREATE` on first start | `SELECT`, `INSERT`, `UPDATE` |
| `ket_idem` | `Idempotency-Key` on functions and HTTP bindings, `transactional` functions, form actions | `CREATE` on first start | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `ket_rate` | `serve.rateLimit` and `claimRateSlot` | `CREATE` on first start | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |

`ctx.sequence()` uses a company-local counter by default and participates in the
caller's transaction when there is one. `ket_idem` keys are case-sensitive
`VARCHAR(191)` primary keys and `created_at` is a UTC `DATETIME(3)`. A replayed key
returns the stored result, a pending key fails with `E_IDEMPOTENCY_IN_FLIGHT` until
its five-minute lease expires, and a key reused for different arguments fails with
`E_IDEMPOTENCY_CONFLICT`. A duplicate claim inside a `transactional` function does
not end the caller's transaction. `ket_rate` counts each fixed window with one
`INSERT ... ON DUPLICATE KEY UPDATE` under the row lock. Concurrent requests from
any replica therefore share one counter and the request after the limit receives
`429 E_RATE_LIMITED`.

Direct API calls inside `adapter.tx` never create a table. Before starting the
transaction, prepare the table on the same open root adapter, or boot the
deployment that owns it. Call `peekSequenceNumber` for sequences, `createIdempotency`
for idempotency, or `claimRateSlot` for rate limits. A transaction on an unprepared
adapter rejects these calls with `E_MYSQL_MIGRATION` before it accesses the table.

Database-backed jobs, schedules and the database stream store are not supported.
Use the public adapter transaction boundary for an in-process unit of work. Use
`ctx.tx` in HTTP function handlers when a later failure must roll back earlier
writes. Ordinary HTTP functions do not run in an implicit transaction. A deployment
can configure an explicit custom stream store. Grouped queries, temporal buckets
and non-null JSON predicates are not supported. Foreign keys and constraints not
declared by the KetJS model/artifact are outside this catalog contract.

## Focused live tests

With MySQL 8.4 server and client binaries installed, run the adapter and HTTP
deployment tests against disposable databases and ephemeral verified TLS.

```bash
# Run from: ketjs
npm ci
MYSQL_BASE=/usr/local/mysql bash tools/test-mysql-live.sh
```
