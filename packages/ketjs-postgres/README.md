# KetJS PostgreSQL

The PostgreSQL datastore adapter for KetJS.

> Use the same exact version as the core package, and rehearse the
> [datastore upgrade](https://ketjs.dev/docs/upgrading/#persisted-format-contracts) on a staging copy.

Install the adapter and its optional peer driver:

```bash
# Run from: /path/to/app
npm install @faifoapp/ketjs-postgres@next postgres
```

```ts
// File: src/database.ts
import { postgresAdapter } from '@faifoapp/ketjs-postgres'
```

The core `@faifoapp/ketjs` package remains independent of database drivers; this package is the explicit
PostgreSQL boundary.

PostgreSQL 17, 18 and 19 are supported and tested against a live server in the framework verification gate. See the
[support policy](https://ketjs.dev/docs/support-policy/) for the runtime and platform matrix.

Queue and idempotency schema setup uses a transaction-scoped advisory lock to serialize
first use across replicas. Once the setup commits, subsequent transactions on the same
pool skip the lock and schema introspection.

## Lost connections

A transaction stays on the session that opened it. If that session ends, the adapter sends nothing
more and rejects with `E_TRANSACTION_LOST`, or `E_COMMIT_UNKNOWN` when `COMMIT` was already in flight.
A `COMMIT` that PostgreSQL answers with `ROLLBACK` rejects with `E_TRANSACTION_ROLLED_BACK`. See
[transactions](https://ketjs.dev/docs/data/#transactions) for what each code means for a retry.

The pool reconnects on its own. After a connection error new statements wait about 10 milliseconds for
the failed socket to close, and the delay before reconnecting a pool member grows to at most one second.
A plain statement that was in flight still rejects with the driver's error, because the server may have
run it.

An injected `connect` function must return a postgres.js instance or a handle with the same `unsafe`,
`begin` and `end` methods. `begin` must hold one session until its callback settles and reject when
that session closes.

Documentation and source: [github.com/faifoapp/ketjs](https://github.com/faifoapp/ketjs)
