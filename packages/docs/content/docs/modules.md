---
title: Modules and manifest
description: Build composable ketjs modules and understand the immutable manifest derived from a deployment.
group: Application composition
order: 1
---

A module is ketjs's unit of ownership and composition. It declares a capability's data, operations,
presentation contracts, background work, assets, and messages in one object. `defineModule()` has no
side effects; a `DeploymentSpec` explicitly selects which modules exist in a running system.

## Define a module

```ts
// File: src/modules/inventory/index.ts
import { defineModule, from } from '@faifoapp/ketjs'

export const inventory = defineModule({
  name: 'inventory',
  version: '1.0.0',
  title: 'Inventory',
  summary: 'Stock levels and replenishment',
  models: {
    Warehouse: {
      scope: 'company',
      fields: { id: 'id', name: 'text', active: 'bool' },
    },
  },
  functions: {
    listWarehouses: {
      output: { id: 'id', name: 'text', active: 'bool' },
      effects: ['read:inventory.Warehouse'],
      handler: (ctx) => ctx.db.all(from(ctx.table('inventory.Warehouse'))),
    },
  },
})
```

Local keys are qualified during composition. `Warehouse` becomes `inventory.Warehouse`, and
`listWarehouses` becomes `inventory.listWarehouses`.

## Declaration surface

| Concern | Module fields |
| --- | --- |
| Identity | `name`, `kind`, `version`, `depends`, `optional`, `compatible`, `title`, `summary`, `category` |
| Data | `models`, `extend`, `relations`, `views` |
| Operations | `functions`, `permissions`, `jobs`, `routes`, `reserves` |
| Navigation and language | `menus`, `messages` |
| Presentation contracts | `joints`, `fills`, `omits`, `sections`, `islands`, `behaviors` |
| Content registry | `contentTypes`, `taxonomies` |
| Theme resources | `templates`, `tokens`, `requires`, `provides` |
| Printable documents | `reports` |
| Static resources | `assets`, `styles` |

Unknown keys fail with `E_MODULE_UNKNOWN_KEY`. Module names must be snake_case and stable. ketjs has
no module install state, module group catalogue, or runtime enable/disable lifecycle.

Five of these fields have no guide of their own or are easy to miss:

- `kind` is `'module'` unless `defineTheme()` sets it to `'theme'`; do not write it yourself.
- `reserves` lists absolute path prefixes that only this module, and modules using its published route factory,
  may serve. See [Reserved API prefixes](/docs/http/#reserved-api-prefixes).
- `behaviors` registers document-wide browser modules from `assets`. See
  [Browser-wide behaviors](/docs/rendering/#browser-wide-behaviors).
- `contentTypes` and `taxonomies` register the content a CMS module may store and how it is classified. ketjs checks
  the declarations and puts them in the manifest; storing and rendering entries is the CMS module's job.

```ts
// File: src/modules/blog/index.ts
export const blog = defineModule({
  name: 'blog',
  contentTypes: {
    Post: {
      label: 'post.label',
      pluralLabel: 'post.plural',
      fields: { author: 'text', readingMinutes: 'int?' },
      taxonomies: ['Topic'],
      detailPath: '/blog/{slug}',
    },
  },
  taxonomies: {
    Topic: { label: 'topic.label', pluralLabel: 'topic.plural', contentTypes: ['Post'] },
  },
})
```

Labels are message keys of the declaring module. `fields` uses the model field types, `detailPath` must contain
`{slug}`, and a content type backed by a business module names its `source: { list, get }` functions. A reference
without a module prefix means this module; naming another module's type or taxonomy requires depending on it.

String entries in `styles` resolve inside the module's `assets` directory. A module consuming a
stylesheet owned by another installed package passes the resolved file URL instead; ketjs serves
that package directory directly, so relative CSS imports continue to work and the consumer does not
keep a copied bundle. In this example, `@your-org/design-system` stands for the installed package
that owns the stylesheet:

```ts
// File: src/modules/backend/index.ts
const designSystemStyles = new URL(import.meta.resolve('@your-org/design-system/styles.css'))

export const backend = defineModule({
  name: 'backend',
  styles: [designSystemStyles],
})
```

Published packages should expose a bundled stylesheet at that URL. The package keeps its authored
CSS import graph as the only source; the release artifact gives the complete graph one immutable
cache identity.

## Immutable browser assets

A deployment can publish a closed set of browser files under a dedicated path or an HTTPS
origin. Leave `serve.assetDelivery` unset for the existing module fingerprints, shared chunk
mount and view runtime paths. Development islands use the development server.

After building the production clients, run the following in the application project with the
matching `@faifoapp/ketjs-view-tools` installed. Use a fresh composition of the same modules and
themes as the HTTP deployment, before boot rewrites any URLs.

```ts
// File: tools/publish-assets.ts
import { buildAssetRelease, composeWorkspace, resolveWorkspace } from '@faifoapp/ketjs'
import workspace from '../ket.workspace.js'

const resolved = await resolveWorkspace(workspace, {
  baseUrl: new URL('../ket.workspace.js', import.meta.url),
})
const { deployments } = composeWorkspace(resolved.deployments)
const release = await buildAssetRelease(deployments.store!, { directory: '.ket/public' })
console.log(release.version)
```

The build starts with island and behavior entries, module and package stylesheets (including
layered imports) and the shared view runtime. It follows static imports, re-exports, literal
dynamic imports, shared `ket-chunk-*.mjs` files, view subpaths such as `mirror.js`, CSS
`@import` and local `url()` references including images and fonts. Use `entries` for additional
public roots such as a generated shell script or a theme stylesheet. These are logical paths
like `/_ket/asset/store/shell.mjs`. Keep dependencies inside their public directories.
Bundle bare imports before this step. For a computed import such as
`import(new URL(name, import.meta.url).href)`, list every possible relative target in
`dynamicImports`, keyed by the logical path of the importing file. For example, use
`{ '/_ket/asset/store/shell.mjs': ['./charts/index.mjs'] }`. The build follows those targets
and leaves the expression intact. It rejects an undeclared computed import. External HTTP(S)
and data URLs stay external.
Only include files safe to share across every tenant, user, session and locale.

The result is also written to `<directory>/<version>/manifest.json`. Each file records its
relative `path`, `contentType`, byte `size` and `sha256`. The version is a SHA-256 digest of
the sorted file records. Imports within this tree are relative, so cycles work and the same
tree can be served at different origins. Upload only the listed files, byte for byte, under
`<base>/<version>/<path>` before switching HTML traffic. Preserve older trees through rollback
and the lifetime of open tabs. Use the same artifact and version in the server image.

```ts
// File: apps/store.ts
const assetDelivery = {
  base: 'https://static.example.com/store',
  directory: '.ket/public',
  version: process.env.ASSET_VERSION!,
  retain: [process.env.PREVIOUS_ASSET_VERSION!].filter(Boolean),
}
```

Pass this object as `serve.assetDelivery`. A path such as `/store-static` works on the same
origin. A bare HTTPS origin uses the path `/_ket/static`. Reserve the entire prefix for this mount. The server verifies and snapshots the current
and retained trees at boot. Only exact listed paths support immutable GET and HEAD responses,
with representation-specific ETags and compression. Unknown versions and files return a
non-cacheable 404. A separate host must enforce the same allowlist and cache policy, serve
modules and fonts with CORS. KetJS adds the configured HTTPS origin to the stylesheet, font,
and image sources of its generated content security policy. Explicit `'none'` directives and
route-authored policies remain authoritative. Script execution still uses the framework nonce.

Server-rendered style links and the request-selected island and behavior clients use the active
tree. The generated `/_ket/islands.js` imports its renderer there too, including after in-page
navigation. HTML, the bootstrap itself, `/_ket/tokens.css`, site overrides and application routes
keep their existing request and access policies. Keep these endpoints on the application origin.
Change an explicitly configured `serve.buildId` with every release to trigger stale-tab reloads.

### Name one asset from server code

Styles, islands and behaviors get their URLs from the manifest. For any other file, such as a logo or a
script a page starts itself, call `ctx.assetUrl('<module>/<file>')` in a route instead of writing a
`/_ket/asset/` path:

```ts
// File: src/modules/store/routes.ts
import { page } from '@faifoapp/ketjs'
import type { Route, ServeContext } from '@faifoapp/ketjs'
import { html } from '@faifoapp/ketjs-view'

export const orders =
  (ctx: ServeContext): Route =>
  async (_url, req) =>
    page({
      body: ctx.document({
        lang: 'en',
        head: await ctx.styles(req),
        body: html`<img src=${ctx.assetUrl('store/logo.svg')} alt="Store" />`,
      }),
    })
```

| Delivery | Result |
| --- | --- |
| Without `assetDelivery` | `/_ket/asset/store/v<hash>/logo.svg`, versioned by the content read at boot. |
| With `assetDelivery` | `<base>/<version>/asset/store/logo.svg` in the active release. |

Both URLs may be cached as immutable. The function throws `E_UNKNOWN_ASSET` when the module or file does
not exist, when ketjs does not serve the file type, and when the active release does not contain the file.
A release holds what its entries reach, so add such files to `entries`, for example
`entries: ['/_ket/asset/store/logo.svg']`. Island views and browser code have no `ctx`: pass the URL as a
prop. Name a file, not a directory, since each file has its own version.

### Publish to S3 or R2

Pass the optional `s3` setting to `buildAssetRelease` in the build process. It uses the existing
[SigV4 storage transport](/docs/integrations/#s3-compatible-storage). The following example
publishes under `store/` for the public base `https://static.example.com/store`.

```ts
// File: tools/publish-assets.ts
const release = await buildAssetRelease(deployments.store!, {
  directory: '.ket/public',
  s3: {
    endpoint: process.env.ASSET_S3_ENDPOINT!,
    bucket: process.env.ASSET_S3_BUCKET!,
    region: 'auto',
    pathStyle: true,
    prefix: 'store',
    accessKeyId: process.env.ASSET_S3_KEY!,
    secretAccessKey: process.env.ASSET_S3_SECRET!,
  },
})
```

Use the account S3 API endpoint and region `auto` for [Cloudflare R2](https://developers.cloudflare.com/r2/api/s3/api/).
For [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html), use the regional
endpoint and bucket region, and omit `pathStyle` for virtual-hosted addressing. The prefix is
an object key prefix without a leading slash. Use a dedicated bucket or prefix, separate from
tenant uploads. Keep credentials out of the deployment configuration and browser code.

Each upload signs a conditional PUT with `If-None-Match: *`, the payload digest, content type and
immutable cache policy. A retry checks the existing bytes and headers with GET on HTTP 412.
Grant both operations on the asset prefix. A conflict or failed upload stops the build. Switch
traffic only after success. The manifest stays local. The publisher does not change bucket
permissions, CORS, CDN settings or older releases.

## Permission bundles

A permission-bearing module classifies exact qualified function keys. Bundle names describe bounded
business capabilities; they must not use `manager`, `all`, or wildcards. High-risk functions require a
domain policy authority in addition to their capability grant.

```ts
// File: src/modules/inventory/index.ts
export const inventory = defineModule({
  name: 'inventory',
  functions: {
    listWarehouses: {
      output: { id: 'id', name: 'text', active: 'bool' },
      effects: ['read:inventory.Warehouse'],
      handler: (ctx) => ctx.db.all(from(ctx.table('inventory.Warehouse'))),
    },
  },
  permissions: {
    posture: 'permission-bearing',
    owner: 'inventory',
    bundles: {
      'inventory.view': { labels: { en: 'View inventory', vi: 'Xem tồn kho' } },
    },
    functions: {
      'inventory.listWarehouses': {
        risk: 'read',
        bundles: ['inventory.view'],
        owner: 'inventory',
      },
    },
    exemptions: {},
  },
})
```

Every anonymous, internal, provision-only, worker-only, or otherwise non-grantable function uses an exact
exemption with a machine-readable reason and named authority. Set `permissions.requireCoverage` on the
deployment to make any unclassified function or missing module posture fail composition. Product-owned,
versioned role templates compose the bundle catalog:

```ts
// File: src/deployment.ts
export const business = defineDeployment({
  name: 'business',
  modules: [inventory],
  permissions: {
    requireCoverage: true,
    roleTemplates: {
      'business.inventory-clerk': {
        version: 1,
        labels: { en: 'Inventory clerk', vi: 'Nhân viên kho' },
        bundles: ['inventory.view'],
      },
    },
  },
})
```

Bundle and role template `labels` require an `en` entry, the framework's fallback; any other locale is
optional but cannot be empty. A module without `category` is listed under `Other`, and a theme under
`Theme`; set `category` to the label your tooling should show.

As an alternative to embedding `permissions` in each module object, a package may export exact declarations
and bind them through `permissions.modules`. This keeps a reviewed product baseline centralized without
mutating reusable module objects. A deployment cannot supply an overlay for a module that already embeds a
declaration.

Composition stores the deterministic catalog and digest in `manifest.permissions`. Every ordering composition uses — module order, the catalog and the digest — compares names with the `en` collation, so `LANG` or `LC_ALL` on the host cannot change them. See the
[permission and session guide](/docs/sessions-tenants/#resolve-function-permissions) for runtime
permission resolution.

## Dependencies and extensions

```ts
// File: src/modules/stock_forecast/index.ts
export const stockForecast = defineModule({
  name: 'stock_forecast',
  depends: ['inventory'],
  extend: {
    'inventory.Warehouse': { forecastHorizonDays: 'int?' },
  },
  fills: {
    'inventory:warehouse.detail.footer':
      '<p>Forecast horizon: {{ warehouse.forecastHorizonDays }}</p>',
  },
})
```

The extension field must be optional because existing rows predate the extending module. A module may
extend a model or fill a joint only when it depends on the owner. Duplicate fields, missing
dependencies, and unpublished joints are composition errors.

A module that only reads or writes another module's models when that module is installed lists it in
`optional` instead. See [Declared effects](/ketjs/functions/#declared-effects) for what each may reach.

## Compose the manifest

```ts
// File: src/deployment.ts
import { compose } from '@faifoapp/ketjs'
import { inventory } from './modules/inventory/index.ts'
import { stockForecast } from './modules/stock_forecast/index.ts'

const manifest = compose([inventory, stockForecast])
```

Composition topologically orders modules and produces one immutable manifest:

| Manifest section | Runtime use | Composition checks |
| --- | --- | --- |
| `modules`, `order` | Dependency and version inventory | Missing dependencies and cycles |
| `models`, `relations` | Schema, queries, generated types | Duplicate models, fields, bad relations |
| `functions`, `jobs` | HTTP, workers, permissions, agents | Signatures, effects, queue declarations |
| `permissions` | Exact bundles, classifications, exemptions, and role templates | Coverage, ownership, graph, policy, and function existence |
| `joints`, `fills`, `regions` | Extension and theme contracts | Ownership and unpublished targets |
| `routes`, `menus` | Request dispatch and navigation | Duplicate paths and IDs |
| `islands`, `sections`, `styles` | Interactive and static presentation | Duplicate providers and asset boundaries |
| `messages`, `tokens` | Translation and CSS variables | Deterministic merge and provenance |
| `reports` | Printable documents | Target and read-only source exist; IDs are unique |

Every contributed field records its source module in `by`. The same manifest drives schema migration,
HTTP routes, worker jobs, generated types, themes, permissions, and agent inspection.

## Deployment semantics

The authored module list is the runtime contract:

```ts
// File: src/deployment.ts
import { defineDeployment } from '@faifoapp/ketjs'

export const business = defineDeployment({
  name: 'business',
  modules: [inventory, stockForecast],
  headless: true,
})
```

Both modules are composed, both schemas are migrated, and both behaviors run for every tenant of this
deployment. To produce a different product shape, declare another deployment with a different module
list and release it as a separate artifact. A runtime database never changes the composition.

## Manifest inspection

```bash
# Run from: /path/to/example-deployment
ket check --workspace dist/ket.workspace.js
ket manifest --deployment business --workspace dist/ket.workspace.js
ket snapshot --deployment business --workspace dist/ket.workspace.js
ket diff --against .ket/manifest.business.json --workspace dist/ket.workspace.js
ket types --deployment business --workspace dist/ket.workspace.js
```

`ket diff` reports contract breaks as `breaking`:

- a removed function, or an input or output field that is removed (`INPUT_REMOVED`, `OUTPUT_REMOVED`) or
  changes type (`INPUT_TYPE_CHANGED`, `OUTPUT_TYPE_CHANGED`);
- an input that is new and required, or was optional and no longer is (`INPUT_ADDED_REQUIRED`,
  `INPUT_NOW_REQUIRED`), and a changed `returns` (`RETURNS_CHANGED`);
- the same input changes on a background job (`JOB_INPUT_*`), whose queued records carry the old input;
- a removed route (`ROUTE_REMOVED`). Renaming a path parameter is not reported, because the URLs stay the same.

It also reports changes that widen access without a grant changing: a function or route that becomes anonymous
(`ANONYMOUS_GAINED`, `ROUTE_ANONYMOUS_GAINED`) or is new and anonymous (`FUNCTION_ADDED_ANONYMOUS`,
`ROUTE_ADDED_ANONYMOUS`); a function that moves from internal to HTTP (`FUNCTION_HTTP_EXPOSED`), is offered to
agents (`AGENT_GAINED`) or gains a write or enqueue effect (`EFFECTS_WIDENED`); a changed permission risk;
and a bundle or role template that now grants more functions (`BUNDLE_WIDENED`,
`ROLE_TEMPLATE_WIDENED`). Each is `risky`, for a reviewer to confirm before deploy.

Continue with [Workspaces and deployments](/ketjs/workspaces/) for HTTP, worker, datastore, and
multi-deployment composition.
