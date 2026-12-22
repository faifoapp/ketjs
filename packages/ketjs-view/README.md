# ketjs-view

The browser-safe view layer used by KetJS: signals, surgical DOM updates, SSR, hydration, JSX
runtime support, and persistent islands. It has no runtime dependencies.

> **This is a release candidate for 1.2.0**, published under the `next` tag.
> Stable 1.x releases follow Semantic Versioning. Use one exact version for the server and browser bundles,
> and rebuild them together. See the [upgrade guide](https://ketjs.dev/docs/upgrading/).

Mirror, island stores, and form edit sessions are experimental and may change in a minor release.
See the [compatibility policy](../docs/content/docs/api.md#compatibility-policy).

```bash
# Run from: your-project
npm install @faifoapp/ketjs-view@next
```

```ts
// File: your-project/src/view.ts
import { signal, createIslandManager } from '@faifoapp/ketjs-view'
```

JSX projects can use `@faifoapp/ketjs-view/jsx-runtime` through TypeScript's automatic JSX runtime.

Documentation and source: [github.com/faifoapp/ketjs](https://github.com/faifoapp/ketjs)

For static sites, add `@faifoapp/ketjs-view-tools`; its native builder supports TSX pages,
content collections and explicit islands without the server framework. For client rendering,
use `domHost()`, `mount()` and signals directly. Browser state, fetches and history belong in
client runtimes or island `mount()` lifecycles, while the shared view remains pure.

```bash
# Run from: repository root
npm run build --workspace @faifoapp/ketjs-view
```

This build compiles the view package independently, without the application server or adapters.

## Page routing

Use `defineRoute()` to register a page or group related paths with `children`. Export
`defineRouter({ outlet: 'backend.content', routes })` as the browser behavior for a named slot.
Use `attachRouter()` for a custom outlet inside an existing behavior. Matched navigation
loads data and mounts the page locally. Keep server GET routes for initial loads and document exits.
A loader can return `redirect(url)` or `openDocument(url?)` in place of data, and `mode` in its context
tells `push`, `replace` and `pop` apart. Declare a file with `defineRoute({ path, download: true })`.
Render island hosts inside a client page empty. The application supplies loaders, loading and error views, permission checks, draft policy and cache
scope. See [Page routing](../docs/content/docs/view-router.md).

## Server state

`@faifoapp/ketjs-view/mirror` caches API answers on signals:

- keyed reads shared between readers;
- stale-while-revalidate and `keepPrevious`;
- structural sharing and tag invalidation;
- optimistic writes with rollback and idempotency keys;
- cursor pages and a scope-bound snapshot for a server-render handoff.

Any HTTP, GraphQL or SDK transport works. Automatic loads start with `attach(lifetime)`. A change
of `scope` drops the in-memory answers. In the client, `mirror.persist({ storage })` provides explicit
`restore(key)`, `save(key, project?)`, `invalidate(key)` and `dispose()`. Restored projections are stale
and pass through the reader's parser. Server responses take precedence. Snapshots omit device
fallbacks, including projections awaiting their first reader. Supply a `MirrorStorage` or
import `createIndexedDBStorage({ name })` from `@faifoapp/ketjs-view/mirror-indexeddb`. The application
owns session checks, encryption and the moment to purge. `mirror.remove(match)` forgets answers in memory;
the controller's `remove(match)` and `clear()` also delete stored copies, `save(key, { since })` refuses an
answer read before a scope change or purge, and the IndexedDB adapter takes `maxAgeMs`, `maxEntries` and
`maxBytes`. The root build retains Mirror JavaScript source maps
in `.build` and omits them from the package because they reference unpublished source files.
`createMirror` and its types are also exported from the root `@faifoapp/ketjs-view` entry point.
Read [Server state with Mirror](../docs/content/docs/view-mirror.md).

## Island stores

`@faifoapp/ketjs-view/store` keeps the state of one island instance:

- `defineStore(id, setup)`, also exported from the root `@faifoapp/ketjs-view` entry point, returns a factory, called once per instance, so state is never shared
  between instances or server requests;
- outside the store, its state is read-only; actions write in one batch;
- tasks resolve to outcomes and use `exclusive` or `latest` concurrency;
- `connect()` wiring runs only after `attach(lifetime)`, so setup stays render-pure;
- owned children, such as Mirror readings and form sessions, are disposed with the store.

Read [Island state with stores](../docs/content/docs/view-stores.md).

## Form contracts and sessions

`defineFormContract(id, schema)` shares validation with the server, including nested `object.fields`,
`array.items`, `record.entries`, explicit nullable/empty semantics, bounded collections and stable row
keys. `createFormSession` owns one immutable draft and baseline, single-flight submission, field issues,
revision and retry intent. A lost response keeps the session locked and retries the same snapshot;
only a committed receipt replaces the baseline. Background data never replaces a dirty scope.
Baseline validation is cached until the baseline or a tracked rule dependency changes; each draft
change still validates the full schema, including cross-field constraints.

`attachForm` adapts native controls or custom read/write callbacks in an island's mount lifecycle.
It preserves native markup, associates errors and restores listeners/control state on detach.
Repeated scalar controls receive individual array entries in form order; submit buttons retain their
own values so the selected submitter determines the submitted action.
Each adapter update snapshots current controls once, indexes the first control per name and resolves
each issue once. It groups field errors and writes native values, flags, attributes and error text
only when they change. Multiple error targets retain all their description IDs alongside existing
hints. Dynamic and externally associated controls are included in the next snapshot.
`formActionTransport` calls an ordinary KetJS function with an idempotency key. `createForm` remains
available as a lower-level, transport-independent controller; its resolved handler is not a durable
save acknowledgement.

Read [Forms and edit sessions](../docs/content/docs/view-forms.md) for browser controllers, native
binding, island lifecycle, render subscriptions and migration examples.
See [Form validation](../docs/content/docs/form-validation.md) for shared schemas and nested issues,
and [Transactional form actions](../docs/content/docs/form-actions.md) for server writes, durable
receipts and native-route ownership.
