---
title: Rendering and islands
description: Build first-party UI with ketjs-view signals, templates, SSR, hydration, JSX, and interactive islands.
group: ketjs-view and KTL
order: 1
---

`@faifoapp/ketjs-view` is ketjs's browser-safe, zero-dependency rendering package. It uses runtime signals and
cached template shapes instead of a virtual DOM. Server rendering and hydration walk the same static
template structure, so updates touch only changed holes.

## Install and import

`@faifoapp/ketjs` already depends on `@faifoapp/ketjs-view`. Applications may also install and use the view package alone:

```bash
# Run from: /path/to/example-app
npm install @faifoapp/ketjs-view@{{VERSION}}
```

```ts
// File: src/ui/order-page.tsx
import { each, signal, when } from '@faifoapp/ketjs-view'
```

An application that has both packages need not remember which half a name lives in:
`@faifoapp/ketjs` re-exports the view entrypoint whole, so the same import works from there.

## TSX templates

TSX produces a `TemplateResult` through `ketjs-view`'s automatic JSX runtime. It does not require React or build a virtual DOM:

```tsx
// File: src/ui/order-page.tsx
const OrderCard = ({ order }: { order: Order }) => (
  <article class="order-card">
    <h2>{order.number}</h2>
    <p>{order.customerName}</p>
    <strong>{order.total}</strong>
  </article>
)
```

Dynamic values are escaped during SSR. On the client, cached template shapes let later renders update dynamic values in place.

Use `when()` for conditional content:

```tsx
// File: src/ui/order-page.tsx
const OrderStatus = ({ order }: { order: Order }) => (
  <section>{when(order.overdue, () => <span class="danger">Overdue</span>)}</section>
)
```

Use keyed `each()` for collections:

```tsx
// File: src/ui/order-page.tsx
const OrderList = ({ orders }: { orders: Order[] }) => (
  <ul>{each(orders, (order) => order.id, (order) => <li data-id={order.id}>{order.number}</li>)}</ul>
)
```

Stable keys let the renderer move or update existing instances instead of rebuilding the list.
An entry whose template starts or ends with a hole, such as a fragment around one child, moves
together with what that hole shows at the time of the move, on the server-rendered page as after a
client render.

### Character references

Static text and static attributes may use HTML character references. The template parser decodes
them, so the server and the client show the same text: `&copy;`, `&#169;` and `&#xA9;` are all ©. A
name the parser does not know is refused with `E_TEMPLATE_ENTITY`; write the character itself or its
number instead. Bound values are data and are never decoded: a string that holds `&lt;` shows exactly
those four characters.

A template that ends inside a tag, a quoted attribute or a comment is refused with
`E_TEMPLATE_SYNTAX` and the text where the open part starts.

## Events

TSX uses event props such as `onClick`:

```tsx
// File: src/ui/order-page.tsx
const count = signal(0)
const Counter = () => (
  <button type="button" onClick={() => count.set((value) => value + 1)}>
    Count: {count()}
  </button>
)
```

Handlers are not serialized into server HTML. Hydration attaches the listener once and updates its current callback without detach/reattach churn.

## Form controls

The `value`, `checked` and `selected` attributes are only the defaults of a control: a browser ignores
them once the user has edited it. A changed binding to one of them therefore also sets the live
property of the `<input>`, `<textarea>`, `<select>` or `<option>`:

```tsx
// File: src/ui/filter-form.tsx
const search = signal('')
const Filter = () => (
  <form>
    <input name="q" value={search()} onInput={(event) => search.set(event.target.value)} />
    <button type="button" onClick={() => search.set('')}>Clear</button>
  </form>
)
```

- The property is written only when the binding changed and the control shows something else, so
  typing keeps the caret and an IME composition. A binding that did not change leaves the edit alone.
- A `value` binding on a `<select>` picks the option when the options arrive in the same or a later
  render, until the user chooses another one. On a `<textarea>` it sets the text.
- Server HTML has no `value` attribute for `<select>` and `<textarea>`. Such a binding is applied in the
  browser; where the first paint matters, bind `selected` on the options or write the text as the content
  of the `<textarea>`.
- Hydration keeps what the user entered before the script arrived. Read the control on submission, or
  in `mount()`, when the state behind the binding has to know about it.

## Signals

```ts
// File: src/ui/order-page.tsx
import { batch, computed, effect, signal } from '@faifoapp/ketjs-view'

const quantity = signal(2)
const unitPrice = signal(15)
const total = computed(() => quantity() * unitPrice())

const stop = effect(() => {
  console.log('total', total())
})

batch(() => {
  quantity.set(3)
  unitPrice.set(20)
})

stop()
total.dispose()
```

- Calling a signal reads and tracks it.
- `.set()` accepts a value or updater.
- `.peek()` reads without subscribing.
- `computed()` settles before ordinary effects observe the graph.
- `batch()` coalesces several writes into one flush.
- `effect()` returns a disposer and may return its own cleanup callback. An effect that disposes itself
  while it runs still runs the cleanup it returns.
- A failing effect does not stop the others queued by the same write; the writer receives the error after the flush.
- An effect that runs more than 100 times in one flush is reported as a `signal cycle` instead of hanging the page.

For execution timing, lifecycle cleanup, async requests, SSR initial data and stale-response protection, read [Effects and data fetching](/docs/view-effects-data/). The step-by-step exercises are [Reactive effects](/learn/effects/) and [Data fetching](/learn/data-fetching/).

## Client rendering

Mount a reactive view into a DOM container:

```ts
// File: src/ui/order-page.tsx
import { domHost, mount } from '@faifoapp/ketjs-view'

const mounted = mount(domHost(document), container, Counter)

mounted.refresh()
mounted.dispose()
```

`dispose()` stops reactivity and detaches behavior; it leaves the current DOM in place.

## Server rendering

```ts
// File: src/ui/order-page.tsx
import { renderToString } from '@faifoapp/ketjs-view'

const markup = renderToString(orderCard(order))
```

SSR emits comment markers around dynamic holes. `hydrateRoot()` or `mountHydrated()` adopts those
nodes rather than creating a second tree. A mismatch throws `HydrationMismatch` with a hint when the
HTML parser inserted implied structure such as `<tbody>`.

The adopted page then behaves exactly like one the client rendered itself. A hole inside an `<svg>`
creates its later content in the SVG namespace and a hole inside `<foreignObject>` in the HTML one,
as the parser did on the server. Each adopted list entry keeps its position, so the first reorder
moves only the entries that changed place.

A browser that runs scripts reads the content of `<title>`, `<textarea>`, `<style>`, `<script>` and
`<noscript>` as text, so SSR writes no markers inside them. Hydration adopts the element itself and
builds its content again: a hole in a `<textarea>` keeps updating, and a `<noscript>` notice inside an
island is not a mismatch.

The first hydrated render is also the first reactive dependency-collection pass. The browser calls
the view once, adopts the existing nodes during that call, and subscribes to every signal it reads.
Later signal changes re-run the view normally. If that first pass fails, ketjs rolls back its partial
dependencies and DOM behavior before surfacing the error.

Write valid explicit HTML structure on both server and client. Do not suppress a mismatch caused by
different input.

## Static document rendering

Use `renderToStaticString()` when the result is final document markup rather than a root that the
browser will hydrate. It walks the template directly without emitting and then stripping comments:

```tsx
// File: tools/render-static.tsx
import { renderToStaticString } from '@faifoapp/ketjs-view'

const markup = renderToStaticString(
  <main>
    <h1>{page.title}</h1>
    <p>{page.description}</p>
  </main>
)
```

Interpolated values are still escaped, and nested templates, conditions, and keyed lists inherit the
static mode. Do not pass this output to `hydrateRoot()` or `mountHydrated()`: ordinary holes no longer
have the anchors those APIs require.

Explicit island boundaries are the exception. Descendants of both the legacy `<ket-island>` host and
the standard `<div data-ket-island>` host keep hydration markers automatically. This lets a static
document remain inert and comment-free outside the small regions that `hydrateIslands()` adopts.

For file-based routes, CSS and JavaScript bundling, live reload, and automatic island bootstrapping,
use the [static site toolkit](/ketjs/view-static-sites/).

## JSX authoring

Configure TypeScript's automatic runtime:

```jsonc
// File: tsconfig.json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "jsxImportSource": "@faifoapp/ketjs-view"
  }
}
```

Then write TSX without React:

```tsx
// File: src/ui/order-page.tsx
import { signal } from '@faifoapp/ketjs-view'

const count = signal(0)

export const Counter = () => (
  <button type="button" onClick={() => count.set((value) => value + 1)}>
    Count: {count()}
  </button>
)
```

JSX compiles to the same `TemplateResult` runtime. There is no VDOM. The runtime rejects mutable refs
and `dangerouslySetInnerHTML`; pass only trusted compiler output through `trustedMarkup()`.

TypeScript only rewrites the syntax: every element still calls the runtime when it renders. The runtime
caches each element's shape by tag and prop names and validates a shape only the first time it sees it.
Children written out in source share their parent's template, while a list built at run time fills one
hole. A JSX element is still one template, so a hot path that renders many rows renders fastest as one
`html` template per row, or with the build-time JSX compiler described in
[Compile JSX](/ketjs/view-static-sites/#compile-jsx). Hydration markers follow these shapes, so server
markup must be hydrated by the same `ketjs-view` version and the same JSX build that rendered it.

## Interactive islands

An island is the boundary between server-rendered pages and browser behavior. A module registers the
island and its prop contract; a theme chooses its placement. Themes may also ship browser JavaScript
for presentation enhancements. See [Browser JavaScript in themes](/docs/themes/#browser-javascript)
for the distinction between theme assets and module-owned runtime registrations.

```tsx
// File: src/modules/example/islands.tsx
import { defineModule } from '@faifoapp/ketjs'
import { defineIsland, signal } from '@faifoapp/ketjs-view'

type CartCounterProps = { cartId: string; initial: number }

const islands = {
  'cart.counter': defineIsland<CartCounterProps>()({
    props: { cartId: 'id', initial: 'int' },
    key: ['cartId'],
    client: 'cart-counter.mjs',
    export: 'cartCounter',
    view: (props) => {
      const count = signal(props.initial)
      return () => (
        <button onClick={() => count.set((value) => value + 1)}>
          Cart ({count()})
        </button>
      )
    },
  }),
}

export default defineModule({
  name: 'cart',
  assets: new URL('./client/', import.meta.url),
  islands,
})
```

Island props are declared scalar contracts and must be plain JSON all the way down. The server
serializes exactly those props beside the rendered island. Functions, cyclic objects, non-finite
numbers, and class instances are rejected.

Use `defineIsland<Props>()` rather than annotating a heterogeneous registry with
`Record<string, IslandDefinition>`. The helper keeps the props schema, identity keys, `view()` input,
and `update()` input on one TypeScript contract; a broad registry annotation erases those checks.

The browser client export must create the same view for the same props. ketjs publishes a tenant-aware
island bootstrap and serves the module under `/_ket/asset/<module>/`.

### When island modules load

By default the bootstrap loads the module of every island on the page before it hydrates them. Set
`load: 'idle'` on an island the page places but nobody sees at first, such as a dialog host:

```ts
// File: modules/product/islands.ts
import { defineIsland } from '@faifoapp/ketjs-view'
import { comboDialogHost } from './combo-dialog.tsx'

export const islands = {
  'product.combo-dialog': defineIsland()({
    view: () => ({ view: comboDialogHost }),
    client: 'combo-dialog.mjs',
    export: 'comboDialog',
    load: 'idle',
  }),
}
```

The page then runs in this order:

1. The browser behaviors that match the page start to download, alongside the eager islands.
2. Eager islands load and hydrate, then the behaviors mount.
3. After the page has painted and the browser is idle, the idle islands load and hydrate. The
   bootstrap then dispatches `ket:islands-idle` on the document.

The reader's first `pointerdown`, `keydown` or `focusin` starts step 3 at once, and a navigation
that places an idle island loads it immediately. Browser code can also call
`globalThis.__ketNavigation.loadIdleIslands()`, which returns a promise that settles once the idle
islands have hydrated. Events dispatched before an idle island mounts are not replayed. Read
initial state, such as the record named in the address, when the island mounts.

### How assets are sent

Assets under `/_ket/asset/`, the view runtime under `/_ket/view/` and shared chunks under
`/_ket/chunk/` are sent with brotli or gzip compression when the request's `Accept-Encoding`
allows it, with `Vary: Accept-Encoding`. Each encoding has its own `ETag`, and a matching
`If-None-Match` returns `304`. The server uses the `.br` or `.gz` file beside an asset when that file
is at least as new as the asset. Otherwise it compresses the asset on the first request and keeps
the result in a bounded in-memory cache. Images, `woff`/`woff2` fonts, video, PDF and files under
1 KiB are sent unchanged. Shared chunks and module assets whose URL version
(`/_ket/asset/<module>/v<hash>/…`) matches the file's uncompressed content hash are cached with
`public, max-age=31536000, immutable`. Other asset URLs use `no-cache` and revalidate against the
`ETag`. This includes stale versions and relative CSS references that inherit a stylesheet's hash
instead of the referenced file's own hash. Stylesheets, islands and behaviors are linked by their
versioned URL; use [`ctx.assetUrl`](/docs/modules/#name-one-asset-from-server-code) for other files.
A missing asset or chunk returns `404` with `Cache-Control: no-store`, so a cache does not keep the
answer of a process that lacks the file during a rollout.

Low-level callers may render an island into a standard `div`:

```ts
// File: tools/render-static.ts
import { renderIsland } from '@faifoapp/ketjs-view'

const counter = renderIsland(
  'cart.counter',
  islands['cart.counter'].view,
  { cartId: 'cart-1', initial: 0 },
  { key: ['cartId'], tag: 'div' },
)
```

The result uses `<div data-ket-island="" data-island="cart.counter">`. Omitting `tag` keeps emitting
`<ket-island>` for compatibility. Hydration, reconciliation, fragment loading, and server bootstrap
recognize both forms. `data-ket-island` marks the host boundary; `data-island` remains the registry
name and must not be replaced with an opaque numeric flag.

### Persistent identity

Every server-rendered island carries canonical JSON in `data-key`. Its identity is the pair
`data-island + data-key`:

| Declaration | Identity |
| --- | --- |
| `key: ['cartId']` | The listed prop values, in declaration order. |
| `key: []` | One stable identity for that island name inside a reconciliation boundary. |
| No `key` | All canonicalized props. |

A key field must name a required scalar prop. Optional, missing, or `json` props fail composition
because they cannot provide a stable identity contract. Two instances with the same identity in one
replacement boundary are ambiguous: ketjs warns and remounts them instead of preserving an arbitrary
one. `key: []` therefore suits a singleton shell indicator, not repeated row widgets.

During fragment reconciliation, an island with the same identity and unchanged props keeps its exact
DOM node, signals, subscriptions, focus, and local state. If props changed, preservation requires an
`update()` method; otherwise the old instance is disposed and the new server instance is hydrated.

An island nested in a preserved island stays inside it and keeps running. The preserved island owns the
DOM of its host, so what it nests changes only through its own view, not through the incoming page.

### Controllers and cleanup

A factory may still return a plain view, or return a lifecycle controller:

```tsx
// File: src/ui/order-page.tsx
import { signal } from '@faifoapp/ketjs-view'
import type { IslandController, IslandFactory } from '@faifoapp/ketjs-view'

const cartCounter: IslandFactory = (initialProps) => {
  const props = signal(initialProps)
  let request: AbortController | null = null

  const controller: IslandController = {
    view: () => <button>Cart {String(props().initial)}</button>,
    mount({ root, lifetime }) {
      // DOM, URL, storage, timers, observers, and network start only here. SSR
      // and the browser's first hydration pass therefore produce the same tree.
      request = new AbortController()
      lifetime.addEventListener('abort', () => request?.abort(), { once: true })
      const target = Array.from(root.querySelectorAll('[data-autofocus]'))[0]
      ;(target as unknown as HTMLElement | undefined)?.focus()
    },
    update(next) {
      props.set(next)
    },
    dispose() {
      request?.abort()
    },
  }
  return controller
}
```

`mount()` runs once in the browser after hydration adopts the server DOM; it never runs during SSR.
Scope DOM queries to `root`, and bind event listeners to `lifetime` where the browser supports an
abort signal. On removal ketjs aborts `lifetime`, stops the reactive root, then calls `dispose()` once.
Use `dispose()` for resources that do not accept an abort signal. An exception from `update()` aborts
fragment reconciliation so the navigation runtime can fall back to a full reload.

Do not read `window`, URL state, storage, or the document while constructing the controller. Doing so
can make the browser's first tree differ from SSR. Adopt browser-only state in `mount()` and let signals
render the next state after hydration. An island owns its root descendants; code outside it must not
replace that DOM behind the renderer.

### Browser-wide behaviors

An island owns a local rendered tree. A behavior progressively enhances an existing document surface
without pretending to be a visual component. Use a behavior for delegated shell actions, navigation
guards, or form interception that spans several server-rendered regions:

```ts
// File: src/modules/backend/index.ts
export default defineModule({
  name: 'backend',
  assets: new URL('./client/', import.meta.url),
  behaviors: {
    'backend.shell': {
      client: 'backend-shell.mjs',
      export: 'backendShell',
      when: '[data-ui="app-shell"]',
    },
  },
})
```

```ts
// File: src/modules/backend/client/backend-shell.ts
import type { BrowserBehavior } from '@faifoapp/ketjs'

export const backendShell: BrowserBehavior = ({ document, navigation, lifetime }) => {
  document.addEventListener('submit', handleSubmit, { signal: lifetime })
  // navigation.navigate(url), navigation.apply(response), navigation.replace(url),
  // and navigation.reload(url) are the public routing boundary.
}
```

`when` is an optional CSS selector. ketjs loads and mounts the behavior while it matches, aborts its
lifetime and cleanup when it stops matching, then evaluates it again after every fragment update.
Behavior failures emit `ket:behavior-error` and do not prevent unrelated enhancements from mounting.
A behavior may listen, focus, toggle attributes, or submit through `navigation`; it must not take over
an island's rendered descendants or keep module-global “installed” flags. The runtime, not a private
global such as `__ketNavigation`, owns history and fragment application.

## Hydrate islands

Framework pages normally load the generated bootstrap. Low-level applications can hydrate a registry:

```ts
// File: src/ui/order-page.tsx
import { createIslandManager, domHost, hydrateIslands } from '@faifoapp/ketjs-view'
import type { IslandElement } from '@faifoapp/ketjs-view'

// Islands use a small element interface, so browser nodes are cast at this boundary.
const element = (node: Node) => node as unknown as IslandElement
const live = hydrateIslands(domHost(document), element(document.body), registry)

for (const island of live) {
  console.log(island.name)
}

const manager = createIslandManager(domHost(document), registry)
manager.hydrate(element(document.body))
manager.reconcile(element(contentSlot), element(nextTemplate.content))
manager.dispose(element(contentSlot))
```

Only `<ket-island>` and `<div data-ket-island>` elements hydrate. Headings, layout, and other server
HTML remain inert. Unknown islands fail in strict mode; `{ strict: false }` leaves intentionally
server-only islands untouched.

A `HydrationMismatch` stays inside its island. By default the manager discards that island's server DOM,
renders it on the client and continues with the other islands, so one stale or altered island does not
leave the rest of the page inert. Islands nested in the discarded markup are dropped, and the hosts the
new render places are hydrated in their turn. Each recovered mismatch goes to `onHydrationMismatch(error, island)`, or to `console.error`
when no handler is given. Pass `{ hydrationMismatch: 'throw' }` to fail the call instead; `ket-view dev`
does this so a mismatch is visible while developing. Other island errors, such as unreadable props or
an unknown island in strict mode, still throw.
`hydrateIslands()` remains the compatibility wrapper for applications that do not reconcile slots.

## Fragment navigation and persistent islands

To render selected destinations locally, register [View routes](/docs/view-router/) in a shell
behavior. A local visit disposes the islands inside its outlet and mounts the route controller.
Keep persistent islands and the router behavior outside that outlet. The shell uses its existing
fragment transport for destinations that the router declines.

Fetch response URLs omit fragments. A requested anchor is retained when the response still names
the same origin, path and query and was not redirected. History, anchor focus and the navigation
completion event use the complete destination. Redirects and changed destinations do not inherit
the original anchor; an explicit destination anchor remains authoritative.

A document opts into enhanced navigation by exposing named elements such as
`data-ket-slot="backend.content"`. Same-origin GET links and GET forms then request server-rendered slot
fragments. The manager moves matching old island nodes into the new fragment before inserting it, so
preserved islands never rehydrate or recreate their reactive graph.

Working surfaces can set `data-ket-preserve-context` on a container. Same-path GET links and forms
inside it retain window and nested scroll positions and restore focus when the corresponding control
still exists. Modified clicks, downloads, external links and `data-ket-reload` keep native behaviour.
Back/Forward retrieves the URL's server state and restores the saved scroll positions.

Browser behaviors can request the same treatment with
`navigation.navigate(href, { preserveContext: true })`. Pass `fallback: 'error'` to receive a rejected
promise instead of a document reload on failure, and an optional `signal` to cancel stale requests.
Network failures and HTTP 5xx errors carry `retryable: true`; HTTP refusals carry `retryable: false`.
Aborted requests reject with `AbortError` in this mode for both local pages and fragments.
The shell commits a local URL before loading its data and a fragment URL after applying its response.
A server/browser build mismatch still reloads to obtain compatible assets.

Put long-lived islands outside slots that do not need them. For example, a global inbox indicator may
live in a stable sidebar footer while the server replaces sidebar navigation, topbar, and content.
Because `navigablePage()` receives lazy slot callbacks, a fragment request never calls the document or
stable-island renderer at all. Put a record island inside a slot only when its keyed identity should
follow that slot and be reconciled.

This is progressive hydration, not resumability. Initial HTML is still rendered on the server, and
the browser still executes each island view once to attach behavior and collect signal dependencies.
ketjs does not serialize closures or reactive graphs. A full reload always creates new island
instances.

## Trusted markup

Plain strings in template holes are escaped. `trustedMarkup()` exists for markup that a trusted
framework producer constructed or validated, such as restricted KTL compiler output. Higher-level
helpers such as the static toolkit's `island()` own that trust decision internally:

```tsx
// File: src/ui/order-page.tsx
import { trustedMarkup } from '@faifoapp/ketjs-view'

const ThemeRegion = () => <section>{trustedMarkup(compiledThemeOutput)}</section>
```

Never wrap request or database text merely to make HTML render. The trust decision must belong to the
producer, not the final template call.

A hole inside `<style>` or `<script>` is the same rule applied to code. A plain string there is escaped
text, so it can never close the element, and CSS such as `a > b` or script such as `a && b` arrives as
`a &gt; b` and `a &amp;&amp; b` and does not work. Write fixed CSS and script in the template itself,
serve them as an asset, or pass trusted code through `trustedMarkup()`. Trusted code must not contain
`</style` or `</script`, and data for a script belongs in a `<script type="application/json">`
element whose JSON has `<` escaped. A browser reads these elements as one text node, so the server writes
no hydration markers inside them and hydration cannot claim a hole there: render them in the page
document, outside any island or other hydrated root:

```tsx
// File: src/ui/order-page.tsx
import { trustedMarkup } from '@faifoapp/ketjs-view'

const PrintStyles = () => <style>{trustedMarkup(compiledPrintCss)}</style>
```

## URL attributes and inline script

Escaping protects the characters of an attribute value, not what the browser does with it. A link
bound from data could still say `javascript:` and run script with the page origin when it is followed,
so every renderer — SSR, JSX, the client renderer and hydration — checks a value bound to `href`, `src`,
`action`, `formaction`, `xlink:href`, `poster`, `data` or `cite`:

| Bound value | Rendered |
| --- | --- |
| `https:`, `mailto:`, `tel:`, an app scheme, a relative URL or a fragment | Unchanged |
| `data:image/…`, `data:video/…`, `data:audio/…` | Unchanged; inline media is inert |
| `javascript:`, `vbscript:` or any other `data:` type, in any case and with spaces or controls inside | `unsafe:` followed by the value, which no browser follows |

An attribute the author writes out in the template is markup, not data, and is left as written. Two
bindings are refused when the template is parsed, because no check of the value can make them safe:
`srcdoc=${...}`, whose value is a whole document, and a string inline handler such as `onclick=${...}`;
bind a function with `on:click=${...}` instead. `safeUrl()` and `isUrlAttribute()` are exported for
code that writes HTML without the renderer.

Continue with [Themes and KTL](/ketjs/themes/) for the restricted presentation layer.
