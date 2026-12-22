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

- A router can contain routes from several modules, and [several bundles](#compose-routes-from-several-bundles) can each register one. The first eligible exact pathname pattern wins. Use literal segments and `{name}` for a single nonempty decoded segment. Put `/orders/new` before `/orders/{id}` when both apply. Query values do not change pathname matching. Read repeated values with `query.getAll()` and use the route's `accept` predicate to decline query or scope combinations.
- Use `children` to group routes under a common path. A child path of `/` matches the group URL itself. Child loaders and views receive named parameters from the full path. Groups can contain other groups. Each navigation mounts the selected leaf in the shared outlet.
- The outlet must be a shell slot owned by the behavior, outside any island that renders its contents. The router calls `load` immediately when navigation commits and shows `loading` while it waits. A rejection renders `error`. The `view` returns a pure view function or an island-style controller with `mount` and `dispose`. The signal belongs to the active page and aborts on replacement or teardown. Pass it through to data sources and check it before publishing to shared state.
- Use ordinary `<a href>` for menus and links, or `navigation.navigate(url)` from browser handlers. Query changes load the destination. Moving to an anchor on the current page keeps the mounted view and skips `beforeLeave`. This also applies when the browser changes the hash directly, for example through `location.hash` or a native fragment link. Back and Forward restore the page and available scroll and focus context.
- When the route declines or its outlet is absent, the shell tries its existing HTML fragment path. With a router attached, Back or Forward cancels any pending fragment request. Returning to the page still on screen keeps its mounted view and skips a second draft prompt. If leaving interrupted the page's loader, a fresh load starts when the reader returns via history or an anchor, when `beforeLeave` refuses the departure, or when the fragment request fails and the caller handles the error. The canceled request cannot supply the new view's data.
- A Back or Forward pressed while the document is still starting is not lost. The shell compares the current address with the one the document was made for and opens the page the address names, through the fragment path when the router is not registered yet. This includes entries the application wrote itself. An address that a script of the page rewrites during a first load is not requested again.
- With a router attached, the shell commits the fragment's URL and history entry when it replaces the slots, before it waits for browser behaviors. Back and hash changes during that wait start from the newly visible page.
- Use `data-ket-reload` on links or `navigation.reload(url)` to request a document explicitly. Native POST, links with `download`, a target or a modifier, and cross-origin links retain their browser semantics. A GET form opens the matching route, or the fragment path without one, and always loads its destination. The submitter's `formaction`, `formmethod` and `formtarget` apply. Fields may be named `method`, `action` or `target`. Use `data-ket-reload` on the form or its button for a native GET form.
- Use `beforeLeave` with the application's draft confirmation, reading `FormSession.dirty()` or the current native-form baseline. It covers same-document Back and Forward, including entries from before a reload and entries created outside the router. If the browser cannot identify the distance to an unmarked entry, refusing the transition pushes the editor URL back onto history and clears forward entries. Full document exits still use the application's `beforeunload` guard.
- When converting a legacy workspace, remove its click and popstate ownership for the URLs the router handles. A dialog or list can still claim its own entries through the shell's cancellable `ket:popstate` event. The shell remembers the resulting URL as the next guard's `from`. While attached, the router observes other owners' history writes through `currententrychange`. On browsers without the Navigation API it temporarily wraps the current window's `history.pushState` and `history.replaceState` methods. Use the methods on `history` directly so those browsers can observe the writes.
- If constructing or mounting the view fails, the shell reloads the committed URL, including any hash. Use `navigation.navigate(url, { fallback: 'error' })` to handle a failure yourself. In this mode, a superseded or caller-aborted visit rejects with `AbortError`.

## Send the reader elsewhere from a loader

A loader can find out that its address is answered by another page, or only by the server. Return the
outcome in place of data. The loading view stays until the other page takes its place, so no error is
shown, and the address that redirected leaves no history entry. Anchors the reader followed while the
loader ran are removed too, for Back and for Forward. When no earlier entry of the same document is known,
Forward has one entry left, which shows the page the last redirect led to.

```ts
// File: src/browser/order-page.ts
import { openDocument, redirect, type RouteContext } from '@faifoapp/ketjs-view'

export async function loadOrder({ url, signal }: RouteContext<'/orders/{id}'>) {
  const response = await fetch(`/read${url.pathname}${url.search}`, { signal })
  // A new build or a refused session needs a document from the server.
  if (response.status === 401 || response.headers.get('x-ket-build') !== document.documentElement.dataset.ketBuild)
    return openDocument()
  const moved = response.headers.get('x-order-page')
  if (moved) return redirect(moved)
  if (!response.ok) throw new Error(`Order request failed (${response.status})`)
  return (await response.json()) as { id: string; total: string }
}
```

- `redirect(url)` opens a page of the router, or the server's fragment when no route matches. It does not ask `beforeLeave` again. An address on another origin opens as a document. After 20 redirects in a row the visit fails.
- When the page that `redirect` leads to is refused and the caller passed `fallback: 'error'`, the error goes to the caller once. The loader does not run again and no document is opened.
- An outcome that leads to a [declared download](#declare-a-download) returns the reader to the page they came from and then starts the file, also when they followed anchors while the loader ran. That page loads again.
- `openDocument(url?)` requests a document for the page's own address, or for `url`. The server's answer must not depend on the loader, or the reader reloads forever.
- `mode` in the route context is `push`, `replace` or `pop`. `pop` covers Back and Forward, and a page loaded again after its loader was interrupted. A page reached through `redirect` sees `replace`. The router always sets it; it is optional in `RouteContext` so that code building its own context keeps compiling.
- Only the values these two functions return count as outcomes. Loaded data may use any field names. To type page options whose loader returns an outcome, use `PageRouteOptions` instead of `RouteOptions`.
- Throw for a real failure. A rejection still renders `error`.

## Declare a download

Mark an address that answers a file. The shell leaves it to the browser: the file is requested once,
the page and its history stay, and `beforeLeave` is not asked. This holds for links, GET forms and
`navigation.navigate()`. Without the declaration the shell requests the address as a fragment first
and then again as a document.

```ts
// File: src/browser/exports.ts
import { defineRoute } from '@faifoapp/ketjs-view'
import { orderPage } from './orders.ts'

export const orders = [
  defineRoute({ path: '/orders/export.csv', download: true }),
  defineRoute({ path: '/orders/{id}', ...orderPage }),
]
```

## Compose routes from several bundles

Each bundle can export its own `defineRouter` behavior. The shell asks the routers in the order their
behaviors are declared, whichever script arrives first, and the first matching route wins. Every
`beforeLeave` is asked in the same order until one refuses. A bundle that leaves takes back only its
own routes. Bundles do not need to share a copy of `ketjs-view` or a registry of their own.

## Islands inside a client page

Render each island host in a client page **empty**. The router mounts islands into the hosts it finds
after the view is in place. Only a server document is hydrated, so a host that already contains markup
shows it twice: once from the view and once from the island. If one view serves both the document and
the client page, leave out the island's first render on the client.

## Replace an application-side wrapper

An application that wrapped the router before these contracts existed can remove the workaround:

| Workaround in the application | Replace with |
| --- | --- |
| A registry on `document` that gathers the routes of all bundles behind one `defineRouter` | One `defineRouter` in each bundle |
| `navigation.navigate(url, { replace: true })` followed by `throw` in `load` | `return redirect(url)` |
| `navigation.reload(url)` followed by `throw` in `load` | `return openDocument(url)` |
| A flag set from `ket:navigation-start` to tell Back from a link | `mode` in the route context |
| A `submit` listener that sends GET forms to `navigation.navigate()` | Remove it. The shell opens the matching route |
| A list of addresses that `accept` must decline because they answer a file | A `download: true` route placed before the page |

Move one item at a time. The previous calls keep working, and a `submit` listener that prevents the
event still takes precedence. `accept` runs before the visit starts and does not receive `mode`.
Keep the application's own scope, language and header rules in its loaders.
