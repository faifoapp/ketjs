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

PostgreSQL 17 is supported and tested against a live server in the framework verification gate. See the
[support policy](https://ketjs.dev/docs/support-policy/) for the runtime and platform matrix.

Queue and idempotency schema setup uses a transaction-scoped advisory lock to serialize
first use across replicas. Once the setup commits, subsequent transactions on the same
pool skip the lock and schema introspection.

Documentation and source: [github.com/faifoapp/ketjs](https://github.com/faifoapp/ketjs)
