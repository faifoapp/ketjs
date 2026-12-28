---
title: Durable jobs and workers
description: Declare, enqueue, execute, retry, inspect, and operate ketjs background jobs.
group: Runtime services
order: 1
---

ketjs jobs are durable rows in the application database. Enqueueing may share a transaction with
business data, and a separate worker process claims jobs with leases. Redis is not required.

## Declare a job

```ts
// File: src/modules/sales/index.ts
import { defineJob, defineModule } from '@faifoapp/ketjs'

export const sales = defineModule({
  name: 'sales',
  jobs: {
    sendConfirmation: defineJob({
      queue: 'mail',
      input: { orderId: 'id' },
      effects: ['read:sales.Order', 'transport:send'],
      idempotent: true,
      maxAttempts: 8,
      timeoutMs: 30_000,
      handler: async (ctx, { orderId }) => {
        const order = await loadOrder(ctx, String(orderId))
        await ctx.transport.send({
          idempotencyKey: `sales.confirmation:${order.id}`,
          from: { address: 'orders@example.com', name: 'Orders' },
          to: [{ address: order.email }],
          subject: `Order ${order.number}`,
          text: `Your order ${order.number} is confirmed.`,
        })
      },
    }),
  },
})
```

`idempotent: true` is mandatory because delivery is at least once. The queue defaults to `default`;
declare operationally meaningful queues when workloads need different concurrency.

A `decimal` input accepts an exact string such as `'12.50'` or a finite number, as a function input
does, and the handler receives the value as it was sent. Prefer the string: a job's input is stored as
JSON, and a number keeps only the digits a JavaScript number can hold.

The job context extends the normal function context with:

- `job`: execution ID, key, queue, current attempt, and maximum attempts;
- `signal`: aborted on timeout or shutdown;
- `storage`: tenant-namespaced storage wrapped by declared effects;
- `transport`: configured outbound transport wrapped by declared effects.

## Enqueue atomically

The producer declares the enqueue effect:

```ts
// File: src/modules/export/jobs.ts
functions: {
  confirmOrder: {
    input: { orderId: 'id' },
    effects: [
      'write:sales.Order',
      'enqueue:sales.sendConfirmation',
    ],
    handler: (ctx, { orderId }) =>
      ctx.tx(async (tx) => {
        await tx.db.update(
          'sales.Order',
          { id: orderId },
          { status: 'confirmed' },
        )
        return tx.jobs.enqueue(
          'sales.sendConfirmation',
          { orderId },
          { uniqueKey: `confirmation:${orderId}` },
        )
      }),
  },
}
```

If the transaction rolls back, neither the business update nor the durable job remains. PostgreSQL
publishes its wake-up notification on the same transaction connection and only after commit. MySQL
8.4 inserts the job in the same InnoDB transaction and has no notification; workers find it by
polling.

## Scheduling, priority, and uniqueness

`jobs.enqueue()` accepts:

```ts
// File: src/modules/export/jobs.ts
await ctx.jobs.enqueue('billing.issueInvoice', { orderId }, {
  runAt: new Date(Date.now() + 5 * 60_000),
  priority: 10,
  uniqueKey: `invoice:${orderId}`,
})
```

- Lower priority numbers run first.
- `runAt` schedules future availability.
- `uniqueKey` coalesces active jobs with the same job name and key in the same company. Companies that
  share a database never coalesce with each other, so a key such as `invoice:${orderId}` cannot hand one
  company the job of another; jobs enqueued without a company, such as schedule fan-out, share one space.

On MySQL 8.4 a `uniqueKey` may hold at most 255 characters, and a repeated active key returns the
existing job without aborting the caller's transaction.

Queue uniqueness prevents duplicate active delivery; it does not replace business idempotency. A key
is released after a terminal state, and an at-least-once worker may still retry a handler whose result
was committed externally before acknowledgement.

## Run a job on a schedule

A job may declare when it runs on its own. The schedule is part of the manifest, so `ket manifest`
prints it, `ket diff` compares it, and `ket check` rejects one that does not parse.

```ts
// File: src/modules/hotel/jobs.ts
import { defineJob } from '@faifoapp/ketjs'

export const jobs = {
  catchUp: defineJob({
    idempotent: true,
    schedule: { every: '15m' },
    handler: async (ctx) => { /* reconcile whatever a webhook may have dropped */ },
  }),
  nightAudit: defineJob({
    idempotent: true,
    schedule: { dailyAt: '03:00', timezone: 'Asia/Ho_Chi_Minh' },
    crossCompany: true,
    handler: async (ctx) => { /* see below */ },
  }),
}
```

`every` takes a count and one of `s m h d`, no shorter than ten seconds. `dailyAt` takes 24-hour
`HH:MM` in `timezone`, defaulting to `KET_TIMEZONE` — a wall clock is the only way to say "after the
shop closes", and it is the reason a timezone has to be named rather than assumed from the server.

A scheduled job takes no arguments, because nobody is there to supply them; a required input is a
composition error rather than a validation failure at three in the morning.

### Once per tenant, with no company

A schedule fires once per tenant database and the job runs with **no company scope**. The framework
knows which tenants exist; it does not know what a company is. A job with per-company work declares
`crossCompany` to see them and hands each one its own job:

```ts
// File: src/modules/hotel/jobs.ts
handler: async (ctx) => {
  for (const company of await ctx.db.select('company.Company')) {
    await ctx.jobs.enqueue('hotel.closeDay', {}, { company: String(company.id) })
  }
}
```

`company` on `enqueue` is refused unless the enqueuing operation declares `crossCompany`, because
only that declaration let it see more than one company in the first place — and the declaration is
in the manifest where an upgrade diff can show it.

### Exactly once, without electing a leader

Every replica sweeps. Each schedule keeps one row per tenant holding the last tick anybody enqueued,
and a tick is claimed by moving that row forward with a compare-and-set: whoever's update changes a
row won, and the others get nothing. The queue's `uniqueKey` is not enough on its own, because it
holds only while a job is live and is released the moment one completes.

The claim and the enqueue commit in one transaction per scheduled job. A failure between the two
leaves the tick unclaimed and the next sweep takes it; it is never enqueued twice. One job that cannot
be enqueued is logged as `schedule_error` and does not hold up the others. Code that calls `claimDue`
itself gets the same guarantee by passing a transaction: claimed on its own, a tick whose enqueue then
fails is lost. On MySQL 8.4 the first row is claimed by its primary key instead of `ON CONFLICT`, and the
compare-and-set is the same.

### Missed ticks are skipped, not replayed

A schedule seen for the first time does not fire for the tick it was installed inside — a nightly job
firing the moment it is deployed is a surprise at the worst moment. After downtime, the next sweep
jumps to the current tick and runs once: three days off produce one run, not three. The
`schedule_fired` record carries how many ticks were passed over, so the gap is visible rather than
silent, and a job that needs to know what it missed can read its own ledger.

### Cost

The sweep is one small read per tenant, and one short transaction per due tick, every
`worker.scheduleSweepMs` (default 30s). A deployment with many tenants and a minute of tolerance should raise it.

## Configure the worker

Every shipped queue must be configured on the deployment:

```ts
// File: src/deployment.ts
const deployment = defineDeployment({
  name: 'erp',
  modules: [sales],
  headless: true,
  serve: {},
  worker: {
    queues: {
      mail: 4,
      maintenance: 1,
    },
    pollMinMs: 50,
    pollMaxMs: 2_000,
    tenantRefreshMs: 30_000,
    leaseMs: 30_000,
    shutdownGraceMs: 15_000,
  },
})
```

Run separate production roles:

```bash
# Run from: /path/to/example-app
ket serve --deployment erp --workspace dist/ket.workspace.js
ket worker --deployment erp --workspace dist/ket.workspace.js
```

In development:

```bash
# Run from: /path/to/example-app
ket dev --all --deployment erp --workspace dist/ket.workspace.js
```

## Delivery model

Job states are `available`, `scheduled`, `executing`, `retryable`, `completed`, `discarded`, and
`cancelled`.

```mermaid
%% File: packages/docs/content/docs/jobs.md
stateDiagram-v2
  direction LR
  [*] --> available
  scheduled --> available: due
  retryable --> available: due or operator retry
  available --> executing: claim and lease
  executing --> completed: success
  executing --> retryable: failure, attempts remain
  executing --> retryable: lease expires
  executing --> discarded: maximum attempts
  available --> cancelled
  scheduled --> cancelled
  retryable --> cancelled
```

Workers:

1. claim due jobs their deployment declares, in priority and schedule order;
2. assign a worker ID and lease deadline;
3. heartbeat long-running work;
4. complete successful work;
5. retry failures with preserved error history;
6. discard after `maxAttempts`;
7. rescue expired leases after a worker crash.

A heartbeat that cannot be recorded is logged as `job_heartbeat_failed` and tried again at the next
interval. The lease still holds until its deadline, so the job is aborted only when that passes without
a successful heartbeat. A heartbeat that finds the lease gone, because the job was cancelled or
rescued, aborts it at once. Rescue takes a job only while the attempt and the expired lease it saw are
still current.

A worker claims only jobs that its own deployment declares. Two deployments that share a database can
therefore use the same queue name, and during a rolling deployment an older worker leaves a job that
only the new release has. A job that no running deployment declares, for example after its module was
removed, stays `available` and is never pruned. Find it with `ket jobs list --state available` and
remove it with `ket jobs cancel`.

With tenants, a database that fails during a poll pass is logged as `worker_tick_error` with its tenant
and the pass continues with the others.

PostgreSQL `LISTEN/NOTIFY` shortens wake-up latency. Polling and database leases remain the guarantee,
so lost notifications do not lose jobs.

PostgreSQL and MySQL 8.4 claim with `FOR UPDATE SKIP LOCKED`, so concurrent workers never run the same
attempt. MySQL has no notification: an idle worker doubles its wait from `pollMinMs` (default 100 ms)
to `pollMaxMs` (default 2,000 ms), returns to the minimum after a pass that claims work, and polls
again as soon as one of its own jobs finishes. Lower `pollMaxMs` when a MySQL deployment needs new jobs
picked up sooner. The MySQL tables, their grants and the boot-time `CREATE TABLE` are described in the
[MySQL adapter guide](https://github.com/faifoapp/ketjs/tree/master/packages/ketjs-mysql#readme).

## Timeouts and cancellation

Observe `ctx.signal` in provider calls and long loops:

```ts
// File: src/modules/export/jobs.ts
await ctx.transport.send(message, { signal: ctx.signal })

for (const item of items) {
  ctx.signal.throwIfAborted()
  await processItem(item)
}
```

`timeoutMs` aborts the signal; it cannot forcibly roll back an arbitrary external side effect. Use
idempotency keys and provider APIs that accept abort signals.

## Operator commands

```bash
# Run from: /path/to/example-app
ket jobs list --state retryable --queue mail --limit 50
ket jobs retry JOB_ID
ket jobs cancel JOB_ID
ket jobs prune
```

Tenant applications require `--tenant NAME`. `retry` makes retryable or discarded work available now
while preserving attempt history. It fails with `E_JOB_UNIQUE_KEY_HELD` when a newer job with the same
unique key is already live: let that job finish, or cancel it first. `cancel` applies to nonterminal work. `prune` uses the built-in
retention policy for terminal rows.

## Testing jobs

`createTestDeployment()` opens a worker handle for deployments with worker configuration but does not leave a polling
loop running. Drain explicitly where the scenario expects asynchronous work to settle:

```ts
// File: src/modules/export/jobs.ts
await e2e.client.call('sales.confirmOrder', { orderId: 'o1' })
const completed = await e2e.drainJobs()
assert.equal(completed, 1)
```

Use `worker: false` when the test intentionally verifies queued state without executing jobs.

## Job design rules

- Make handlers safe when invoked more than once.
- Derive external provider idempotency keys from stable business identity.
- Keep input small; store large payloads in models or storage and enqueue references.
- Declare every data, enqueue, storage, and transport effect.
- Check the abort signal during long work.
- Separate queues only when their concurrency or operational priority differs.
- Monitor retryable, discarded, executing, and lease-age counts, and `available` jobs that nothing claims.
- Keep HTTP and worker deployments on the same application artifact and manifest version.
