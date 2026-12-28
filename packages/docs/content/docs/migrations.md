---
title: Migrations and adapters
description: Derive schemas, plan safe migrations, use SQLite or PostgreSQL, and migrate tenant fleets.
group: Data contracts
order: 2
---

ketjs derives the datastore schema from the complete composed manifest. Every database in a deployment
moves toward that one known schema, and the same selected module set owns runtime behavior.

## Committed SQL artifacts

Opt into artifact migrations to review and commit the model SQL before running it against a database.
Bind every deployment sharing the datastore to the same logical `datastore` and configure the same
history directory and dialect on each deployment. A tenant fleet has one artifact chain but a separate
applied history on each real database. Use different directories for different datastores and dialects.

```ts
// File: example-app/ket.workspace.ts
const deployment = defineDeployment({
  name: 'backoffice',
  modules: [orders],
  datastore: 'erp',
  migration: { mode: 'artifact', dialect: 'sqlite', directory: 'migrations/erp/sqlite' },
  headless: true,
  serve: {},
})
```

```bash
# Run from: example-app
ket migrate generate --workspace dist/ket.workspace.js --datastore erp --dialect sqlite --dir migrations/erp/sqlite
ket migrate status --workspace dist/ket.workspace.js --deployment backoffice
ket migrate apply --workspace dist/ket.workspace.js --deployment backoffice
```

Generate composes the workspace union, reads the committed chain from disk and compares its tip to the
new target. It does not open a database, load a database driver, or advance an applied marker. Review the
SQL and ownership changes together, then commit the entire file. A v1 file contains a JSON comment with
its content-derived ID, parent ID, source fingerprint, complete target and deployment ownership, dialect,
datastore, SQL SHA-256 and statement byte lengths. The readable SQL follows. A change to ownership or
schema metadata can produce an artifact with no SQL. Do not edit a committed file or reorder the chain.
If two branches append to the same parent, regenerate the unshipped change from the accepted tip.

For SQLite and PostgreSQL, apply verifies the chain and the selected store before executing the exact stored statements. It does
not diff the model schema or render SQL. It validates the physical catalog before and after the change
and commits DDL, the artifact outcome and both compatibility markers in one transaction per database.
PostgreSQL takes the same advisory lock as legacy migration. SQLite rejects a stale write upgrade if
another connection won the race. Retry is safe and does not replay recorded artifacts. Destructive
changes need `--allow-destructive` both to generate and to apply. V1 supports a linear, forward-only
chain, with no automatic down, reset, or repair. Application SQL is separate from KetJS internal table
maintenance such as jobs and sessions.

PostgreSQL artifact mode targets `public`. Migration, inspection, and runtime connections must use
`public` as the creation schema, with only `pg_catalog` ahead of it and no other effective schemas in
the search path. For example, `"$user", public` works only if the user's schema does not resolve.
An active temporary schema or another application schema causes an error before model DDL rather
than being silently bypassed. This requirement does not change legacy migration mode.

<span id="mysql-8-4-external-apply"></span>

### MySQL external apply

Use `migration: { mode: 'artifact', dialect: 'mysql', directory }` with the MySQL adapter.
Generate with `ket migrate generate --dialect mysql` and review the resulting SQL files.
MySQL artifacts only add tables, optional columns, or supported indexes. They cannot
represent destructive changes, required-column backfills, data-only transitions or manual
migration callbacks. Indexed TEXT and JSON fields are not supported.
A change that needs no DDL, such as a `ref` that names another model, produces an artifact with no
statements. Commit it like any other: there is nothing to run, and status reports it as matching.

Apply one reviewed artifact at a time with your MySQL administration client. Keep
application writers and other schema operators stopped during the change. MySQL DDL
implicitly commits, so if a statement fails, inspect the live catalog and complete
only the missing statements, or restore from backup. Do not replay an entire partially
applied file. Run `ket migrate status` through `serve.openReadStore` after each artifact
to verify the current catalog. Status and deployment readiness require a direct
database-wide `TRIGGER` grant so MySQL exposes all trigger metadata. A direct global
grant also works with partial revokes disabled. Status identifies a matching artifact
without writing or claiming an execution history. It rejects incomplete artifacts,
partitioned tables, unexpected triggers and other catalog drift. Deployment startup
requires the catalog to match the release tip. `ket migrate apply`, `ket migrate baseline`
and the legacy migration writer refuse MySQL before issuing DDL. The public `renderSql`
API also rejects MySQL adapters.

After the model artifact chain matches, boot initializes each missing `ket_sequence`,
`ket_idem` and `ket_rate` system table with one InnoDB `CREATE TABLE` outside any
transaction. It does the same for `ket_job` when the deployment declares jobs and for
`ket_schedule` when a job declares a schedule. This step runs before the first request or
worker pass for each datastore, so the startup account needs `CREATE` the first time.
Status accepts these tables before they exist and checks each table's shape when it is
present.

A `text` field that belongs to any model index is generated as `VARCHAR(191)` with
`utf8mb4_0900_bin`, because InnoDB cannot enforce a unique key over TEXT. Writes longer than
191 characters fail with `E_MYSQL_FIELD`. Unindexed text stays TEXT. An artifact that would
index a text field an earlier artifact created as TEXT is rejected, because the change would
alter the column type. Index a new optional field instead.

### Starting from an existing database

For a new database, replay the chain from the start. For an existing legacy database, first generate the
initial artifact from the workspace revision the database already runs. Review it, then run
`ket migrate baseline --deployment backoffice --at INITIAL_ID`. Baseline adopts only that first schema
artifact. The legacy union marker, per-deployment ownership, and model catalog must match it exactly.
A database with no known applied schema and existing application objects is not empty and cannot be
adopted. Baseline records `adopted`, does not execute its SQL, and cannot skip later data steps. An
existing history always disables the legacy marker writers, even if a deployment later omits `migration`.
On PostgreSQL this also applies to a legacy role with no grants on the artifact history table.
Column type checks include declared modifiers, such as a fixed precision or scale on `NUMERIC`.
Model fields must be writable. Baseline and readiness reject SQLite generated or hidden columns and
PostgreSQL generated columns or always-generated identity columns in place of ordinary model fields.
Primary keys and named model indexes must match the generated key columns in order. The catalog
checks key collation, ordering, and uniqueness behavior as well as names. For example, SQLite
`NOCASE` keys, PostgreSQL `INCLUDE` columns or `NULLS NOT DISTINCT` uniqueness do not substitute for
the standard indexes generated by KetJS.
The `ket_job_legacy` table that an upgrade from the v1 queue leaves behind is recognized and stays in place.

### Manual DDL and backfills

Required-column additions, nullability changes and type conversions retain the manual migration guard.
Run `ket migrate generate` with `--manual` to record a reviewed transition with no executable SQL. Commit
the application-owned backfill alongside the artifact. Apply its parent first with `ket migrate apply
--through PARENT_ID`. Import `confirmArtifactMigration` from the same KetJS package as `defineDeployment`,
then explicitly name the manual artifact in your application migration script:

```ts
// File: example-app/scripts/migrate-required-status.ts
await confirmArtifactMigration(adapter, {
  datastore: 'erp', dialect: 'postgres', directory: 'migrations/erp/postgres', id: reviewedId,
}, async (tx) => {
  await tx.exec('ALTER TABLE "orders_order" ADD COLUMN "status" TEXT')
  await tx.run('UPDATE "orders_order" SET "status" = $1 WHERE "status" IS NULL', ['draft'])
  await tx.exec('ALTER TABLE "orders_order" ALTER COLUMN "status" SET NOT NULL')
})
```

Pass an open root adapter. The callback uses the runner's transaction. Pass one ordinary data or
table/index DDL statement per SQL call. Do not pass whole scripts, transaction control, session
commands, or procedural bodies. Bind values rather than using PostgreSQL dollar quoting or backslash
escapes in string literals. A rejected or failed operation fails the migration even if the callback
catches it. The callback runs only when the named transition is next and the physical schema matches its parent.
KetJS verifies the result and records `manual`, not `executed`. On failure, both the data work and the
marker changes roll back. On retry after success, the callback is not invoked again. New databases must
also run each manual step in order, even if a backfill has no rows to update. Resume normal apply after
each manual step. For destructive manual steps pass `allowDestructive: true` explicitly.

## Legacy schema pipeline

Deployments without `migration` keep the legacy planner, runtime migration and CLI behavior described
below. Legacy `confirmManualMigration()` cannot advance a datastore that has adopted artifact history.

```ts
// File: src/modules/example/models.ts
import { planMigration, renderSql, schemaFromManifest, sqliteAdapter } from '@faifoapp/ketjs'

const next = schemaFromManifest(manifest)
const operations = planMigration(previous, next)
const adapter = sqliteAdapter()

for (const sql of renderSql(operations, adapter)) {
  console.log(`${sql};`)
}
```

Field provenance is retained in the schema. A destructive operation can therefore identify the module
that contributed the affected field. The derived schema includes framework-owned indexes for row scope
and declared `hasMany` relation keys; these appear as ordinary non-destructive migration operations.

## Non-destructive by default

`planMigration()` refuses data-losing operations unless explicitly allowed:

```ts
// File: src/modules/example/models.ts
const operations = planMigration(previous, next, {
  allowDestructive: true,
})
```

Without this flag, removing a table or column raises `DestructiveMigrationError` with code
`E_DESTRUCTIVE_MIGRATION`. Review the provenance and data migration before enabling destructive SQL.

Some changes cannot be derived safely from a manifest alone. Adding a required column to an existing
table needs a backfill, changing nullability needs inspection of existing rows, and changing a type needs
an explicit conversion. ketjs rejects these with `ManualMigrationRequiredError` and code
`E_MANUAL_MIGRATION_REQUIRED`; it never records the target schema for an operation it could not enforce.

Do not edit `ket_migration` directly after applying the SQL. Finish the DDL and backfill in one
application-owned transaction, then call `confirmManualMigration()` on that transaction's adapter. This
PostgreSQL example adds and backfills a required field:

```ts
// File: scripts/migrate-required-status.ts
import { confirmManualMigration } from '@faifoapp/ketjs'

await adapter.tx(async (tx) => {
  await tx.exec('ALTER TABLE "orders_order" ADD COLUMN "status" TEXT')
  await tx.run('UPDATE "orders_order" SET "status" = $1 WHERE "status" IS NULL', ['draft'])
  await tx.exec('ALTER TABLE "orders_order" ALTER COLUMN "status" SET NOT NULL')
  await confirmManualMigration(tx, manifest)
})
```

Confirmation is not an escape hatch for the planner. It requires an existing marker and at least one
pending manual operation, then reads the physical database catalog. Every modelled table, column type,
nullability, primary key, and named index must match the target manifest. A mismatch raises
`ManualMigrationConfirmationError` (`E_MANUAL_MIGRATION_CONFIRMATION`). When it propagates from the shared
transaction shown above, the DDL rolls back and the marker remains unchanged. SQLite and PostgreSQL
catalogs are supported; a custom adapter is refused unless ketjs can verify it safely. A subsequent
`migrateOne(adapter, manifest)` returns no operations after a successful confirmation.

An index is created as `<table>__<index>`. PostgreSQL keeps only the first 63 bytes of an identifier, so a
longer name is stored shortened; verification looks it up under that shortened name. Two indexes of one
table whose names agree in their first 63 bytes cannot both exist on PostgreSQL, and verification reports
the pair so one can be renamed.

## Read-only physical verification

An applied marker is a claim about the database, not proof that an older framework version enforced
every constraint. Use `verifyPhysicalSchema()` to audit that claim without running DDL or changing
`ket_migration`:

```ts
// File: scripts/verify-schema.ts
import { verifyPhysicalSchema } from '@faifoapp/ketjs'

const report = await verifyPhysicalSchema(adapter, manifest)
if (!report.ok) {
  console.error({
    markerMatchesManifest: report.markerMatchesManifest,
    markerIssues: report.markerIssues,
    manifestIssues: report.manifestIssues,
  })
  process.exitCode = 1
}
```

`markerIssues` compares the physical catalog with the schema recorded in `ket_migration`. It detects
legacy drift such as a marker declaring `optional: false` while the physical column remains nullable.
`manifestIssues` compares the same catalog with the current composed manifest. `ok` is true only when
the marker exists, matches that manifest, and both physical comparisons are clean. SQLite and PostgreSQL
catalogs are supported. Run the verifier while no migration is concurrently changing the same database.

The CLI opens the deployment's configured datastore and performs the same read-only audit:

```bash
# Run from: /path/to/example-app
ket schema verify --deployment backoffice --workspace dist/ket.workspace.js
ket schema verify --deployment erp --tenant acme --workspace dist/ket.workspace.js
ket schema verify --deployment erp --all --workspace dist/ket.workspace.js
```

Tenant deployments must provide the non-mutating `serve.tenants.exists(key, config)` check. Verification
calls it before `open()`, reports a missing datastore, and never creates an empty tenant database merely
to inspect it.

A failed comparison exits non-zero and prints physical-versus-marker and physical-versus-manifest
differences separately. For the built-in SQLite store, verification refuses to create a missing database
file. `physicalSchemaIssues()` is also exported for operational tooling that already owns explicit
`Schema` values.

Removing a module from a deployment's `modules` removes its models and the fields it added to other
models, so the next plan drops those tables and columns and is refused without `--allow-destructive`.
There is no runtime install state that keeps a removed module's data; see
[D67](/docs/architecture-decisions/#d67-deployment-composition-replaces-the-module-application-lifecycle).

## Legacy CLI planning

For a single datastore, `ket migrate` compares the current manifest schema to its local snapshot,
prints SQL, and updates `.ket/schema.<app>.json`:

```bash
# Run from: /path/to/example-app
ket migrate --deployment backoffice --workspace dist/ket.workspace.js
ket migrate --deployment backoffice --allow-destructive --workspace dist/ket.workspace.js
```

Treat the snapshot as planning state, not proof that SQL was applied to an external database. Normal
development boot applies migrations by default; production should run an explicit deployment step and
set `KET_MIGRATE=0` for application pods after the fleet is current.

Programmatic code can apply one manifest with `migrateOne(adapter, manifest)`.
On PostgreSQL, the apply step and a manual confirmation each take a transaction-scoped advisory lock
before reading the marker, so processes migrating one database at the same moment apply the plan once.
SQLite has one writer per file and needs no lock.

## SQLite

SQLite is built into `@faifoapp/ketjs` and requires no driver package:

```ts
// File: src/modules/example/models.ts
import { sqliteAdapter } from '@faifoapp/ketjs'

const adapter = sqliteAdapter('.ket/deployment.db')
await adapter.open()
```

Most deployments need no explicit `openStore`; `sqliteStore` reads `KET_SQLITE` and is the default runtime
factory.

Useful settings:

```bash
# Run from: /path/to/example-app
KET_SQLITE=.ket/orders.db ket serve
KET_SQLITE=:memory: ket call public.health --isolated
```

Use a file-backed database when HTTP and workers open separate adapters. An in-memory database belongs
to one connection and cannot represent cross-process visibility.

## PostgreSQL

Install the separate adapter and its optional driver:

```bash
# Run from: /path/to/example-app
npm install @faifoapp/ketjs-postgres@{{VERSION}} postgres
```

Wire it at the application boundary:

```ts
// File: src/app.ts
import { defineDeployment } from '@faifoapp/ketjs'
import { postgresAdapter } from '@faifoapp/ketjs-postgres'

export const app = defineDeployment({
  name: 'orders',
  modules: [orders],
  headless: true,
  serve: {
    openStore: async (config) => {
      const adapter = postgresAdapter(config.databaseUrl ?? '')
      await adapter.open()
      return adapter
    },
  },
})
```

Then configure the connection:

```bash
# Run from: /path/to/example-app
DATABASE_URL=postgres://app:secret@db.example/orders ket serve
```

`@faifoapp/ketjs-postgres` is separate so the core cannot accidentally require a database driver. PostgreSQL
transactions reserve one connection. Queue notifications use `LISTEN/NOTIFY` as a wake-up accelerator;
leases and polling remain the durability guarantee.

## Adapter contract

Custom adapters implement the public `Adapter` interface:

```ts
// File: src/modules/example/models.ts
type Adapter = {
  name: string
  readonly transaction?: boolean
  readonly databaseIdentity?: object
  afterCommit?(callback: () => void): void
  open(): Promise<void>
  close(): Promise<void>
  exec(sql: string): Promise<void>
  all(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>
  tx<T>(fn: (tx: Adapter) => Promise<T>): Promise<T>
  quoteIdent(name: string): string
  columnSql(field: { base: FieldBase }): string
  introspect(): Promise<Record<string, Record<string, string>>>
  notifications?: DatabaseNotifications
}
```

Call `assertAdapter()` during construction to catch missing methods. A transaction callback must
receive an adapter bound to the transaction's connection and mark it with `transaction: true`; this
lets framework operations join that transaction instead of trying to nest another one. Optional
notifications must never be the only job-delivery guarantee.

To reuse queue and idempotency schema setup across transactions, expose the same `databaseIdentity`
object on the root adapter and every transaction adapter it creates. Use a fresh identity for each
opened connection or pool. On the transaction adapter, `afterCommit` registers synchronous,
non-throwing callbacks. Run them only after the database confirms the transaction committed
successfully. Discard them on rollback or commit failure. Without these optional members, the
framework may repeat schema setup in later transactions.

## Tenant fleets

Apps with `serve.tenants` expose a database list and an opener. Migrate every tenant with:

```bash
# Run from: /path/to/example-app
ket migrate --deployment erp --all --workspace dist/ket.workspace.js
ket migrate --deployment erp --all --dry-run --workspace dist/ket.workspace.js
ket migrate --deployment erp --all --allow-destructive --workspace dist/ket.workspace.js
```

When a workspace has more than one tenant-fleet deployment, `--deployment` is required rather than
guessing which product to migrate. The fleet runner uses a bounded adapter pool, continues after an
individual tenant failure, and reports every result. Each tenant's DDL and applied-schema marker commit in
one transaction, so a partial fleet is visible and retryable instead of being hidden behind the first
exception. `--dry-run` reads the marker and plan without creating framework or application tables.

Programmatic tooling can use `createAdapterPool()`, `migrateFleet()`, and `formatFleet()`.
Closing an adapter pool is terminal and idempotent; create a new pool rather than acquiring from one whose
shutdown has started.

## Deployment sequence

For a production release:

1. Build the emitted workspace and modules.
2. Run `ket check` and compare a manifest snapshot.
3. Plan migrations and review destructive operations.
4. Back up the datastore or tenant fleet.
5. Apply migrations before starting new HTTP and worker processes.
6. Start processes with `KET_MIGRATE=0` when migrations are managed externally.
7. Verify the live manifest and worker queues.

See [Deployment](/ketjs/deployment/) for the complete runtime checklist.
