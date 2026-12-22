---
title: Server state with Mirror
description: Cache API answers in the browser with ketjs-view signals, including shared requests, stale-while-revalidate, tag invalidation, optimistic writes, pages and a server snapshot.
group: ketjs-view and KTL
order: 3
---

Mirror is [experimental](/docs/api/#compatibility-policy).

`@faifoapp/ketjs-view/mirror` keeps what an API answered: keyed, shared between readers and refreshed
in the background. The browser holds a mirror of server state, never the truth. Mirror performs no I/O
of its own: every load and write is a function you pass in, so it works with any HTTP, GraphQL or SDK
transport, whether or not the server is ketjs. It is available from ketjs-view 0.8.0.

A client that builds these loads and writes from ketjs function declarations is planned, not built. See
[Plan: calling functions from Mirror](/docs/view-functions-plan/).

Use it where a browser runtime owns reads: a client-rendered app on an API, or an island that loads
and changes data after hydration. A server-rendered page that reads its data on the server does not
need it.

## Create and attach

Create one mirror per browser runtime and attach it to that runtime's lifetime. Before `attach()`,
Mirror loads nothing on its own, sets no timers and adds no listeners. Only an explicit `prefetch()` or
`refetch()` loads, so creating reads during a server render stays pure. When the lifetime aborts, loads
in flight are aborted and the mirror can be attached again.

```ts
// File: src/client/mirror.ts
import { createMirror } from '@faifoapp/ketjs-view/mirror'
import { session } from './session.ts'

export const mirror = createMirror({
  // Cached answers belong to one user and organization. A new value drops all of them.
  scope: () => `${session.userId()}:${session.organizationId()}`,
  staleMs: 30_000,
})

export function startMirror(lifetime: AbortSignal): void {
  mirror.attach(lifetime)
}
```

`scope` is the isolation boundary. When it changes, every entry is dropped and reads and writes in
flight are aborted. Queued writes belong to the scope in which `run()` was called and are discarded
after a scope change, even if the account switches back before the queue drains. A write checks the
scope again before sending or retrying and after its response; cancellation cannot undo a request
the server already received. `keepPrevious` never shows another scope's data, and `restore()` refuses
a snapshot taken in another scope. Set it whenever answers depend on who is asking.

## Read

```ts
// File: src/client/orders.ts
import { signal } from '@faifoapp/ketjs-view'
import { mirror } from './mirror.ts'
import { parseOrders } from './order-contract.ts'

export const status = signal('open')

export const orders = mirror.read({
  key: () => ['orders', { status: status() }] as const,
  load: ([, filter], { signal }) =>
    fetch(`/api/orders?status=${encodeURIComponent(filter.status)}`, { signal }).then((response) => {
      if (!response.ok) throw new Error(`orders: HTTP ${response.status}`)
      return response.json()
    }),
  parse: parseOrders,
  tags: () => ['orders'],
  keepPrevious: true,
})
```

- **`key`** is a JSON array whose first element names the resource. It is reactive: when it changes,
  the reading follows the new key. A `null` key disables the read. Object properties are sorted, so
  `{ a, b }` and `{ b, a }` are the same entry. A `Date`, a function or a class instance is rejected.
- **`load`** receives the key and an `AbortSignal`. It runs on a later microtask, outside any effect,
  so signals it reads do not subscribe the reading.
- **`parse`** is required. A response is untrusted input: a throw makes the load `failed` and is never
  cached.
- **Readers of one key share one entry and one request.** `refetch()` and invalidation supersede a load
  in flight, and the latest load wins.

| Member | Meaning |
| --- | --- |
| `data()` | The parsed answer, or `undefined` before the first one. |
| `status()` | `idle` (no key, or not attached yet), `loading` (no answer yet), `ready`, or `failed`. A failed refetch keeps the previous `data()`. |
| `fetching()` | A load for the current key is in flight, including a background refetch. |
| `stale()` | The answer is older than `staleMs` or was invalidated. |
| `previous()` | `data()` belongs to the previous key (`keepPrevious`). |
| `removed()` | `remove()` took this key's answer away and no newer one has landed. A key that never had data reports `false`. |
| `error()`, `updatedAt()` | The last failure and the time of the last answer. |
| `refetch()`, `settled()`, `dispose()` | Load again, wait for the load in flight, stop observing. |

Dispose a reading with the island or view that owns it. An entry nobody observes is dropped after `gcMs`.
An [island store](/docs/view-stores/) can own readings, so they are disposed with it.

## Render a reading

```ts
// File: src/client/order-list.ts
import { each, html } from '@faifoapp/ketjs-view'
import { orders } from './orders.ts'

export const orderStatus = () =>
  html`<p role="status">${orders.status() === 'failed' ? 'Could not refresh orders' : orders.fetching() ? 'Refreshing…' : ''}</p>`

export const orderList = () => {
  const list = orders.data()
  if (list === undefined) return html`<p>Loading orders…</p>`
  return html`<ul>${each(list, (order) => order.id, (order) => html`<li>${order.number}</li>`)}</ul>`
}
```

Mount `orderStatus` and `orderList` separately. A view re-runs when any signal it reads changes, so a
list that also reads `fetching()` runs twice for every background refetch. Kept apart, an unchanged
answer runs the list zero times. Structural sharing keeps unchanged rows by reference, so the
`data()` write is a no-op when nothing changed.

## Write

```ts
// File: src/client/cancel-order.ts
import { mirror } from './mirror.ts'
import type { Order } from './order-contract.ts'

export const cancelOrder = mirror.write({
  run: (id: string, { signal, idempotencyKey }) =>
    fetch(`/api/orders/${id}/cancel`, {
      method: 'POST',
      signal,
      headers: { 'Idempotency-Key': idempotencyKey },
    }).then((response) => {
      if (!response.ok) throw new Error(`cancel: HTTP ${response.status}`)
      return response.json()
    }),
  invalidates: (id) => ['orders', `order:${id}`],
  optimistic: (cache, id) =>
    cache.update<Order[]>(['orders', { status: 'open' }], (list) => (list ?? []).filter((order) => order.id !== id)),
})

// const outcome = await cancelOrder.run(order.id)
```

- **`run()` never throws.** It resolves to an outcome:
  - `done` with the value;
  - `failed` with the error and whether a patch was rolled back;
  - `rejected` when an `exclusive` write is already pending (the default);
  - `aborted` when the writer or mirror was disposed.
- **`concurrency: 'queue'`** runs writes in order.
- **`idempotencyKey`** stays the same across the retries of one `run()` and changes on the next run.
  Send it so the server can recognise a repeated request.
- **`optimistic`** patches cached entries before the request and aborts their loads in flight, so an
  older answer cannot land on top. A failure rolls each patch back, unless something newer has already
  replaced it, including a server answer equal to the patch. An aborted write has an unknown outcome,
  even when the transport answers after the abort, so it resolves to `aborted` and the entries it
  patched are loaded again instead. When the last overlapping write of an entry settles, an observed
  entry is loaded again if its data misses an answer: a patch dropped a load, or a failed patch lay
  under another one.
- **`invalidates`** returns tags after success. Observed entries with those tags reload, and the others
  become stale.
- **A view that throws does not change the outcome.** When an effect fails while a load, a page or a write
  publishes its result, the result stands, a write is not sent again, and the error is reported as an
  uncaught one.

## Pages

```ts
// File: src/client/activity.ts
import { mirror } from './mirror.ts'
import { parseActivityPage } from './activity-contract.ts'

export const activity = mirror.pages({
  key: () => ['activity'] as const,
  load: (_key, cursor: string | null, { signal }) =>
    fetch(`/api/activity${cursor ? `?after=${encodeURIComponent(cursor)}` : ''}`, { signal }).then((response) => {
      if (!response.ok) throw new Error(`activity: HTTP ${response.status}`)
      return response.json()
    }),
  parse: parseActivityPage,
  next: (last) => last.nextCursor,
})

// activity.data() is the list of pages; activity.more(), activity.loadingMore(), activity.loadMore()
```

The first page loads with a `null` cursor, and `loadMore()` appends the next one.

A refetch reloads as many pages as are loaded, following `next()` again from the first. A failed
`loadMore()` keeps the loaded pages and sets `error()`. A key belongs either to `read()` or to
`pages()`, never both.

## Cache operations

| Operation | Use |
| --- | --- |
| `invalidate(tag)` or `invalidate((tags, key) => boolean)` | Mark matching entries stale; observed ones reload while attached. An entry that is loading with no observer stays stale when that load lands. |
| `prefetch({ key, load, parse })` | Load a key now, attached or not: route preloading or a server render. |
| `seed(key, value)` | Store an answer you already hold. It is trusted and not parsed, and replaces a load that started before it. |
| `peek(key)` | Read a cached value without observing it. |
| `snapshot()`, `restore(snapshot)` | Hand cached answers from a server render to the browser. |
| `dispose()` | Abort every load and write and drop every entry. |

### Remove an answer the reader may no longer see

`invalidate` keeps showing the last answer while a new one loads. When the answer itself must go, for
example after access to a conversation was withdrawn, use `mirror.remove(match)`. Pass a key, a tag or a
predicate over `(tags, key)`. It returns the number of entries that lost an answer or a load.

```ts
// File: src/client/thread-read.ts
import { mirror } from './mirror.ts'

export const thread = (id: () => string) =>
  mirror.read({
    key: () => ['messages', id()] as const,
    load: async (key, { signal }) => {
      const response = await fetch(`/api/messages/${encodeURIComponent(key[1])}`, { signal })
      if (response.status === 403 || response.status === 404) mirror.remove(key)
      if (!response.ok) throw new Error(`messages ${response.status}`)
      return response.json()
    },
    parse: (raw) => raw as { items: { id: string; text: string }[] },
    tags: () => ['messages'],
  })
```

- `data()` becomes `undefined`, `status()` `idle` and `removed()` `true`. `keepPrevious` does not fill in
  the previous key's data. Server answers, seeds, snapshots and staged or displayed device copies are
  all removed.
- A load in flight is aborted and its answer never lands. If that load itself throws something other
  than an abort, as above, its error is shown with `removed()`.
- Nothing reloads because of the removal. `refetch()`, `invalidate()`, polling, a focus or reconnect
  refetch and a newly bound reader ask again, and the next answer clears `removed()`.
- An optimistic patch pending on the entry cannot bring it back, and later patches skip it.
- Only memory changes. To delete the stored copy too, use the persistence controller's `remove`.

## Hand off a server render

On the server, create a mirror per request, never at module level. Prefetch what the page shows and
pass the snapshot to the island as a prop:

```ts
// File: src/server/orders-page.ts
import { createMirror } from '@faifoapp/ketjs-view/mirror'
import { loadOrders, parseOrders } from './orders.ts'

export async function ordersSnapshot(scope: string) {
  const mirror = createMirror({ scope: () => scope, staleMs: 30_000 })
  await mirror.prefetch({ key: ['orders', { status: 'open' }], load: () => loadOrders('open'), parse: parseOrders })
  const snapshot = mirror.snapshot()
  mirror.dispose()
  return snapshot
}
```

In the browser, `restore(snapshot)` before the first read. The reading that binds a restored entry
runs its own `parse` on it, so server data passes the same validation as a response, and invalid data
is loaded instead. Fresh restored data is not loaded again until `staleMs` passes.

## Persist selected answers

In a client runtime, call `mirror.persist({ storage })` after establishing the session and scope.
Reads and writes to storage are explicit. They run even before `attach()`, so keep these calls out of
server renders. Import the IndexedDB adapter separately. It opens the dedicated database only when
an operation runs.

```ts
// File: src/client/catalog-cache.ts
import { createIndexedDBStorage } from '@faifoapp/ketjs-view/mirror-indexeddb'
import { mirror } from './mirror.ts'

const storage = createIndexedDBStorage({ name: 'shop-public-catalog-v1' })
export const cache = mirror.persist({ storage })
const key = ['catalog', 'public'] as const

export function warmCatalog() {
  return cache.restore(key)
}

export function saveCatalog() {
  return cache.save(key, ({ data }) => {
    if (!Array.isArray(data)) return undefined
    return { data: data.map(({ id, title }) => ({ id, title })) }
  })
}

export function invalidateCatalog() {
  return cache.invalidate(key)
}
```

- Start `warmCatalog()` alongside the ordinary read. The read's parser must accept the projection.
  For pages, save an array of pages and the corresponding `cursors`. A restored value is always stale,
  even with infinite `staleMs`. It can appear while the request runs, without cancelling that request.
  An answer already loaded, seeded or staged by the server wins. A successful restore before binding
  means the projection is staged. The first reader still validates it. `mirror.snapshot()` omits
  staged and displayed device projections until a server answer or a trusted seed replaces them.
- Call `saveCatalog()` after the server confirms an answer. Omitting the projection function saves
  the whole answer, tags and page cursors. Returning `undefined` skips the write. Mirror skips missing,
  invalidated, pending optimistic and device-only answers. Treat projection inputs as immutable.
- `cache.invalidate(key)` drops any device fallback, invalidates the live entry and requests removal
  from storage. It waits for storage, while attached readers refresh independently. Ordinary
  `mirror.invalidate(tag)` affects memory only. Each Mirror queues device mutations by scope and key.
- `cache.remove(match)` deletes stored answers by key, tag or predicate, and does what `mirror.remove`
  does in memory. A tag or predicate also reaches stored answers this Mirror never opened.
- `cache.clear()` deletes every stored answer of the controller's scope and the device fallbacks shown from
  it. Live server answers and loads continue. It waits for writes already asked for, and later ones wait
  for it. `remove` and `clear` still reach storage after the scope changed or the controller was
  disposed, so a sign-out can purge the scope it left.
- Every operation except `capture` and `dispose` resolves to a boolean. A miss, superseded restore, invalid bound projection,
  blocked database, unavailable storage or quota failure returns `false`. Keep the server path running.
  Dispose the controller with `cache.dispose()` when leaving the session and create a new one for
  each scope. A scope change or disposal discards late reads. An adapter write already running can
  still finish. Disposal does not purge storage; call `clear()`.

### Keep an old answer out of storage

An answer can be on the wire while the person switches company or signs out. Take `cache.capture()`
before the read and pass it as `since`. `save` then returns `false` if one of these happened since that
moment, whether or not the Mirror held the key at the time:

- The scope changed, also when it changed back.
- `clear()` ran.
- This key was removed, or invalidated through a controller.
- Anything was removed by tag or predicate. The late answer may match the filter, so every older capture
  is refused.
- The last open controller was disposed. Nothing watches the scope until the next `persist()`.

The check holds across controllers of one Mirror while at least one stays open: create the new controller
before disposing the old one to keep captures valid. A capture taken from a disposed controller or from
another Mirror is refused. A refused save loses only the device copy; the live answer stays.

```ts
// File: src/client/chat-cache.ts
import { createIndexedDBStorage } from '@faifoapp/ketjs-view/mirror-indexeddb'
import { mirror } from './mirror.ts'

type Page = { items: { id: string; text: string; signedUrl?: string }[] }

const cache = mirror.persist({
  storage: createIndexedDBStorage({
    name: 'chat-transcripts-v1',
    maxAgeMs: 24 * 60 * 60 * 1000,
    maxEntries: 23,
    maxBytes: 8 * 1024 * 1024,
  }),
})

export async function loadThread(id: string, request: () => Promise<Page>) {
  const key = ['messages', id] as const
  const since = cache.capture()
  const page = await request()
  // A sign-out or an access change during the request also outdates the live answer.
  if (!(await stillAllowed())) return
  mirror.seed(key, page, { tags: ['messages'] })
  await cache.save(key, {
    since,
    project: ({ data }) => ({
      data: { items: (data as Page).items.map(({ id, text }) => ({ id, text })) },
      tags: ['messages'],
    }),
  })
}

export const accessLost = (id: string) => cache.remove(['messages', id])
export const channelLost = (ids: ReadonlySet<string>) =>
  cache.remove((_tags, key) => key[0] === 'messages' && ids.has(String(key[1])))

export async function signedOut() {
  const cleared = await cache.clear()
  cache.dispose()
  return cleared
}

/** The application's own session check. */
declare function stillAllowed(): Promise<boolean>
```

`capture` fences storage only. `mirror.seed` trusts its caller, so check the session or scope before
seeding, or load through `mirror.read`, which drops answers of an earlier scope by itself. A scope that
changes on the server without this page knowing is invisible here: call `clear()` when the page learns of it.

### Expiry and limits

`createIndexedDBStorage` keeps answers until they are removed. Three optional limits apply to the whole
database, over all scopes:

| Option | Behavior |
| --- | --- |
| `maxAgeMs` | An answer older than this is a miss. The read that finds it deletes it, and every write deletes all expired answers. Rows saved by 1.2.0-rc.0 or earlier carry no date and count as expired. |
| `maxEntries` | A write deletes the answers saved longest ago until this many remain. |
| `maxBytes` | The same by size, estimated as the UTF-8 length of key and JSON. An answer larger than the limit is refused, and the copy it would have replaced is deleted. |

Expired answers stay on disk until the next read of their key or the next write. Limits must be
positive numbers. With `maxEntries` or `maxBytes`, answers must be JSON-serializable.

A custom `MirrorStorage` provides async `read(scope, key)`, `write(scope, key, projection)`,
`remove(scope, key)` and `clear(scope, select?)`. `clear` removes every answer of the scope, or those for
which `select(tags, key)` is true. Keys are canonical JSON arrays. A read returns `undefined` for a miss or a
`MirrorProjection` with `data` and optional `tags` and `cursors`. The built-in adapter uses a dedicated
IndexedDB database and stores the projection as supplied. Another tab with the same origin, database,
scope and key can restore it after a write completes. There is no live broadcast.

The application owns authentication, namespaces, encryption, the moment to purge, and coordination
across tabs: another tab's `capture` does not see this tab's `clear`. Use a custom adapter for policies
beyond the limits above.
Never use a stored answer to grant permissions or authorize an edit.

## Defaults

| Option | Default | Note |
| --- | --- | --- |
| `scope` | one shared scope | Set it whenever answers depend on the user or tenant. |
| `staleMs` | `0` | Stale as soon as it lands: a new reader, focus or reconnect loads again. |
| `gcMs` | `300000` | An unobserved entry is kept for five minutes. |
| `retry` | none | `{ attempts, delayMs, when }`; `when` decides which errors are worth retrying. Writes take their own `retry`. |
| `refetchOn` | off | `{ focus, reconnect }` reload observed stale entries when the page becomes visible or the network returns. |
| `structuralSharing` | `true` | Turn it off for a very large answer that changes wholesale every time. |
| `pollMs` (per read) | off | Reload while observed and attached. |

## What Mirror does not do

- It does not normalise entities across keys. Invalidate by tag instead.
- It only persists answers the application explicitly saves.
- It does not suspend rendering. A view reads `status()` and `data()`.
- It does not freeze data. Treat answers as immutable and change cached values through `optimistic` or
  `seed`, so structural sharing stays correct.

`bench/mirror-comparison` in the repository counts renders, DOM operations and requests against
hand-written readers and TanStack Query core. With nothing changed, a refetch runs a separately mounted
list zero times. For the same markup, DOM operations equal those of the correct alternatives, because the
keyed renderer already writes only what changed. What a cache changes is how much JavaScript runs, how
many requests are sent, and whether an older answer can land last.
