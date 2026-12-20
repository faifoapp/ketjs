---
title: Page routing
description: Register client-rendered pages in a hydrated KetJS shell while keeping server routes for direct requests.
group: ketjs-view and KTL
order: 6
---

Register a page router in an application-wide browser behavior. The shell keeps one navigation path for ordinary menu links, `navigation.navigate()`, and browser history. A matching route renders into the application's content slot. The initial document is rendered and hydrated as usual, including when the user opens a link in a new tab or reloads. Keep a server GET route for every client URL and share the pure view and its input contract between the two entry points.

```ts
// File: src/browser/router.ts
import { defineRoute, defineRouter } from '@faifoapp/ketjs-view'
import { orderPage, confirmLeavingDraft } from './orders.ts'

export default defineRouter({
  outlet: 'backend.content',
  beforeLeave: confirmLeavingDraft,
  routes: [
    defineRoute({ path: '/admin/purchase/rfqs/{id}', ...orderPage }),
    defineRoute({ path: '/admin/purchase/orders/{id}', ...orderPage }),
  ],
})
```

`defineRouter` returns a browser behavior. Register its default export with the shell. The outlet is
the value of `data-ket-slot`. The behavior looks it up on each visit and unregisters on teardown.
For a custom outlet or an existing behavior, call `attachRouter(navigation, { lifetime, outlet, routes, beforeLeave })`
with an `outlet` function that returns the current element or `null`.

Both paths can use the same page definition. Keep the loader, feedback and view together.

```ts
// File: src/browser/orders.ts
import { html, type RouteContext } from '@faifoapp/ketjs-view'
import { loadOrder, renderOrder } from './order-page.ts'
export { confirmLeavingDraft } from './order-page.ts'

export const orderPage = {
  load: ({ params, query, signal }: RouteContext<'/{id}'>) =>
    loadOrder(params.id, query.get('lang'), signal),
  loading: () => html`<p role="status">Loading order…</p>`,
  error: () => html`<p role="alert">Unable to open the order.</p>`,
  view: renderOrder,
}
```

For a group of routes, pass the group in `routes`. The child builder infers parameters from both paths.

```ts
// File: src/browser/purchase.ts
import { defineRoute } from '@faifoapp/ketjs-view'
import { orderPage } from './orders.ts'

export const purchase = defineRoute({
  path: '/admin/purchase',
  children: (route) => [
    route({ path: '/rfqs/{id}', ...orderPage }),
    route({ path: '/orders/{id}', ...orderPage }),
  ],
})
```

- Register one router per shell behavior lifetime. It can contain routes from several modules. The first eligible exact pathname pattern wins. Use literal segments and `{name}` for a single nonempty decoded segment. Put `/orders/new` before `/orders/{id}` when both apply. Query values do not change pathname matching. Read repeated values with `query.getAll()` and use the route's `accept` predicate to decline query or scope combinations.
- Use `children` to group routes under a common path. A child path of `/` matches the group URL itself. Child loaders and views receive named parameters from the full path. Groups can contain other groups. Each navigation mounts the selected leaf in the shared outlet.
- The outlet must be a shell slot owned by the behavior, outside any island that renders its contents. The router calls `load` immediately when navigation commits and shows `loading` while it waits. A rejection renders `error`. The `view` returns a pure view function or an island-style controller with `mount` and `dispose`. The signal belongs to the active page and aborts on replacement or teardown. Pass it through to data sources and check it before publishing to shared state.
- Use ordinary `<a href>` for menus and links, or `navigation.navigate(url)` from browser handlers. Query changes load the destination. Moving to an anchor on the current page keeps the mounted view and skips `beforeLeave`. This also applies when the browser changes the hash directly, for example through `location.hash` or a native fragment link. Back and Forward restore the page and available scroll and focus context.
- When the route declines or its outlet is absent, the shell tries its existing HTML fragment path. With a router attached, Back or Forward cancels any pending fragment request. Returning to the page still on screen keeps its mounted view and skips a second draft prompt. If leaving interrupted the page's loader, returning via history or an anchor starts a fresh load. The canceled request cannot supply the new view's data.
- With a router attached, the shell commits the fragment's URL and history entry when it replaces the slots, before it waits for browser behaviors. Back and hash changes during that wait start from the newly visible page.
- Use `data-ket-reload` on links or `navigation.reload(url)` to request a document explicitly. Native POST, downloads, links with a target or modifier, and cross-origin links retain their browser semantics. A shell-enhanced GET form keeps its existing fragment behavior. Use `data-ket-reload` for a native GET form.
- Use `beforeLeave` with the application's draft confirmation, reading `FormSession.dirty()` or the current native-form baseline. It covers same-document Back and Forward, including entries from before a reload and entries created outside the router. If the browser cannot identify the distance to an unmarked entry, refusing the transition pushes the editor URL back onto history and clears forward entries. Full document exits still use the application's `beforeunload` guard.
- When converting a legacy workspace, remove its click and popstate ownership for the URLs the router handles. A dialog or list can still claim its own entries through the shell's cancellable `ket:popstate` event. The shell remembers the resulting URL as the next guard's `from`. While attached, the router observes other owners' history writes through `currententrychange`. On browsers without the Navigation API it temporarily wraps the current window's `history.pushState` and `history.replaceState` methods. Use the methods on `history` directly so those browsers can observe the writes.
- If constructing or mounting the view fails, the shell reloads the committed URL, including any hash. Use `navigation.navigate(url, { fallback: 'error' })` to handle a failure yourself. In this mode, a superseded or caller-aborted visit rejects with `AbortError`.

In KetSuite Commerce, register the purchase collection and record routes in a shared shell behavior, using the corresponding authorized `/read` and `/record/{id}/context` sources. Reuse the same list or RecordPage controller with its Store and form session. Keep scope and locale in the app's route predicate and loader. Read the authorized projection from a scoped Mirror when present and start the app's source request on a miss. Let the app choose when to revalidate or invalidate after a write. Compose Sales and Purchase routes in the same list as each module opts in. Leave print, export, command and data URLs to their existing paths.

For the Purchase workspace, replace the legacy `purchase.order-workspace` registration when the router
takes over its URLs. Set `data-purchase-workspace-ready` on the document element after attaching the
router so RowList can enable its links. Remove the attribute on teardown. In `beforeLeave`, ask the
mounted RecordPage root for `faifo:record-prepare-departure` and resolve the guard from its
`detail.respond(allowed)` callback. A screen without a mounted editor can return `true` directly.
