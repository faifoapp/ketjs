<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/docs/public/logo-dark.svg">
  <img src="packages/docs/public/logo.svg" alt="ketjs" width="240">
</picture>

# ketjs

**Build modular fullstack applications. Keep the contracts explicit.**

ketjs brings your data model, business operations, web UI, background jobs, and agent capabilities
into one composed application. Start with SQLite, move to PostgreSQL or MySQL when you need it, and
reuse the same modules across multiple deployments.

Server-rendered pages. Reactive islands. Durable workflows. A small dependency surface.

**[Get started](#get-started)** · [Create a static site](#static-site) ·
[View packages](#a-small-core-optional-adapters)

> [!NOTE]
> **This is a release candidate for 1.1.0.** Install it with the `next` tag and rehearse upgrades in staging.
> Stable 1.x releases follow Semantic Versioning; the [support policy](https://ketjs.dev/docs/support-policy/)
> lists supported runtimes and databases. Install the same exact version of every `@faifoapp` framework
> package. Upgrading from 0.9.0? Start with the [upgrade guide](https://ketjs.dev/docs/upgrading/#changes-in-1-0).

## Compose your application from modules

A module declares what it owns, what it depends on, and where other modules can extend it.
Add a feature by composing modules: extend a published model, fill a UI extension point, declare a
function, or enqueue a job. Missing dependencies and unpublished extension points fail composition,
so incompatible combinations are caught before the application serves requests.

One workspace can ship several deployments, each with its own immutable module selection. Share
common features while keeping each deployment's schema, permissions, routes, and workers aligned.
For model schema changes, opt into [committed SQL migrations](packages/docs/content/docs/migrations.md#committed-sql-artifacts)
to review and commit SQL before applying it. MySQL deployments always use this workflow.

```mermaid
%% File: README.md
flowchart TB
  modules["Composable modules"] --> deployment["Declared deployment"]
  deployment --> manifest["One checked manifest"]
  manifest --> data["Models and migrations"]
  manifest --> business["Functions, permissions and jobs"]
  manifest --> web["Routes, themes and islands"]
  manifest --> agents["Agent capability descriptor"]
  data --> runtime["Fullstack application"]
  business --> runtime
  web --> runtime
  agents --> runtime
  runtime --> sqlite["SQLite"]
  runtime --> postgres["PostgreSQL - optional adapter"]
  runtime --> mysql["MySQL 8.4 - optional adapter"]
```

## Business logic with enforceable boundaries

Server functions declare their inputs, permissions, and effects. The runtime checks access to
models, queues, storage, and transports against those declarations. Changesets cast allowed fields
and validate domain data; tenant-aware resolution keeps application data scoped to its owner.

Use the same business operations from HTTP, application code, and exposed agent tools. Functions
can opt into dry runs and idempotency, giving callers a way to inspect a mutation and retry it with
an explicit key.

## Render on the server. Add interaction where it matters.

The ketjs-view layer combines server rendering with signals and targeted DOM updates. Explicit
islands hydrate interactive regions while the rest of the page stays ordinary HTML. Write views
in TypeScript and TSX, reuse browser-safe form schemas, and keep browser state in client runtimes.

Themes combine KTL templates, styles, and browser JavaScript for interactive presentation. KTL's
server expressions read declared data; browser modules own client-side effects. Modules publish
extension points so themes and add-ons can customize the UI through declared contracts.

The view layer also stands on its own: build static sites with HTML, CSS, and JavaScript, using the
same templates and islands without a ketjs server.

```mermaid
%% File: README.md
flowchart LR
  views["Views and restricted themes"] --> html["Server-rendered HTML"]
  html --> page["Ordinary page content"]
  html --> islands["Explicit islands"]
  islands --> client["Hydration and client state"]
  client --> updates["Signals and targeted DOM updates"]
```

## Keep workflows durable

Enqueue jobs in the same transaction as your business data. A separate worker process runs the
committed work using leases and retries, backed by SQLite, PostgreSQL or MySQL. Redis is not required.

Resume streams from a cursor, store blobs through a tenant-namespaced local or S3-compatible
storage contract, and declare printable documents beside their owning module. ketjs provides
HTML previews and deterministic PDF rendering for those report contracts.

## More of the application, covered

| Capability | What it gives you |
| --- | --- |
| Models, queries, and migrations | A schema derived from the modules your deployment actually ships |
| Native HTTP routes and forms | Web behavior connected to your domain functions and validation contracts |
| Transactional form actions | Shared nested contracts, scoped drafts, revision-aware commands and atomic retry receipts |
| HTTP function bindings and OpenAPI | REST-style operations derived from server functions, checked both ways, with a generated OpenAPI 3.1 document |
| Service RPC (Experiment) | Opt-in unary calls between deployments over [HTTP/JSON, Connect, or native gRPC](packages/docs/content/docs/service-rpc.md) |
| API reference | New applications can build a static reference with `npm run api:docs`; [Lantern](https://ketjs.dev/docs/lantern/) is the current renderer |
| Sessions, permissions, and tenant isolation | Explicit identity and access boundaries for business operations |
| Agent capability descriptors | Discoverable operations with declared permissions and effects |
| Menus and localization | Module-owned navigation and messages that compose with the application |
| Headless end-to-end testing | Real HTTP calls, session cookies, isolated SQLite data and storage, and worker draining |
| Operational logging | Structured events, log drivers, and redaction rules |
| TypeScript and TSX | Typed authoring with compiled JavaScript for production |

## A small core, optional adapters

The core uses Node built-ins and the separately published ketjs-view package. SQLite uses Node's
built-in driver. PostgreSQL and MySQL drivers stay in their optional adapters. The browser-safe view package
has no runtime dependencies.

| Package | Use it for |
| --- | --- |
| [`@faifoapp/ketjs`](packages/ketjs) | Fullstack applications, module composition, data, HTTP, jobs, and CLI |
| [`@faifoapp/ketjs-view`](packages/ketjs-view) | Signals, templates, DOM updates, server rendering, islands, island stores, and the Mirror server-state cache |
| [`@faifoapp/ketjs-postgres`](packages/ketjs-postgres) | PostgreSQL support |
| [`@faifoapp/ketjs-mysql`](packages/ketjs-mysql) | MySQL 8.4 support with externally applied SQL artifacts |
| [`@faifoapp/ketjs-view-tools`](packages/ketjs-view-tools) | Static page building, asset bundling, and development tools |
| [`@faifoapp/create-view`](packages/create-view) | Static-site scaffolding |
| [`@faifoapp/lantern`](packages/lantern) | API reference and request console for OpenAPI 3 documents |

These packages share one framework release. KetSuite, its design system, Flow, and Website clients
live outside this repository and consume ketjs from npm.

[Lantern](packages/lantern/README.md) turns an OpenAPI 3 document into an API reference and request
console. Serve it as a static site or mount it with the optional KetJS module adapter. It joins the
shared version with the first release after 1.1.0-rc.4; npm has 1.0.0-rc.6 until then.

## Get started

Requires **Node.js 24.24.0 or later on 24.x, or 26.15.0 or later**, and npm.

See the [support policy](https://ketjs.dev/docs/support-policy/) for version and platform support and
[SECURITY.md](SECURITY.md) for private vulnerability reporting.

### Fullstack application

```bash
# Run from: /path/to/projects
npx -y @faifoapp/ketjs@next new my_app --dir ./my-app
cd my-app
npm install
npm run dev
```

Your application starts at `http://127.0.0.1:3000` with SQLite. Application identifiers start with
a lowercase letter and use lowercase letters, digits, and underscores; directory names may use
hyphens. Keep `@next` to avoid reusing an older locally installed CLI, or choose an exact version
for a reproducible scaffold.

Already have a project? Install the framework with `npm install @faifoapp/ketjs@next`.
Add `@faifoapp/ketjs-postgres` when you need the PostgreSQL adapter. For MySQL 8.4, see the [MySQL adapter guide](packages/ketjs-mysql/README.md) for setup and the supported migration workflow.

### Authenticated API starter

For an application with sign-in already wired, add `--auth=session`:

```bash
# Run from: /path/to/projects
npx @faifoapp/ketjs@next new notes --auth=session
cd notes
npm install
npm run user:add
npm run dev
```

The generated application owns its User, Role, Grant and Assignment models. Provisioning prompts
for credentials, then cookie-authenticated login/logout/me routes protect an owner-filtered notes
API. It uses no KetSuite models. The deployment does not set `companies: true`, so its sessions carry
no company. Follow the generated README or
the [authentication starter guide](https://ketjs.dev/docs/auth-starter/) for the HTTP flow.

### Static site

```bash
# Run from: /path/to/projects
npm create @faifoapp/view@next my-site
cd my-site
npm install
npm run dev
```

Build the generated site with `npm run build`; deploy the output in `dist/`.

Website and framework guides: [ketjs.dev](https://ketjs.dev). The site source and local development
instructions are in [packages/docs](packages/docs/README.md).

Coding agents that write application code on ketjs can load the [`ketjs` skill](skills/ketjs/SKILL.md).
It condenses the documented contracts into one way of writing functions, results and errors,
transactions, scope, permissions, decimals, time, jobs and tests.

## Contributing

Read [AGENTS.md](AGENTS.md) for repository boundaries, contribution rules, and local verification
scope. Each package's README describes its public purpose and entry points.

The root [VERSION](VERSION) is the single source of the coordinated release version, including the
documentation site and learning downloads. npm manifests and locks are generated mirrors. Every version
change has a commit with a `Version-Reason` trailer and executable documentation/lab evidence in
[CHANGE_LOG](CHANGE_LOG). See [Publishing packages](https://ketjs.dev/docs/releasing/) for the workflow.
Stable releases use npm's `latest` tag and release candidates use `next`.

The [public API snapshots](api-snapshots/) record each published framework entry point's export
names, TypeScript declarations, and the workspace declarations those signatures rely on. Both
the root build and snapshot tooling use the framework workspaces from `package.json`, so Lantern,
which builds separately, is excluded. Run `npm run build` followed by `npm run api:snapshot:check`
to verify the snapshots.
For an intentional API change, run `npm run api:snapshot:update` after building and review the diff
before committing it.

## License

[MIT](LICENSE). Copyright © 2026 KETVIET JSC, Vietnam.
