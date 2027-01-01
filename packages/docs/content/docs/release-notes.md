---
title: Release notes
description: ketjs {{VERSION}} release notes, upgrade changes and earlier package releases.
group: Project evolution
order: 1
---

## Current release

Coordinated package version: **{{VERSION}}**.

ketjs releases seven packages together: View, View Tools, Create View, the core framework, the optional PostgreSQL and MySQL adapters and Lantern. Keep the framework packages used by an application on the same version.

KetSuite, its design system, Flow and website clients are maintained and released from the KetSuite source. They are consumers of the framework rather than packages built in this repository.

Use [npm](https://www.npmjs.com/package/@faifoapp/ketjs) and the [{{VERSION}} GitHub release](https://github.com/faifoapp/ketjs/releases/tag/v{{VERSION}}) for the coordinated packages and release status.

## What {{VERSION}} changes

This release candidate adds [page routing](/docs/view-router/) to KetJS View. Use `defineRoute` for a page or a group of nested paths, then `attachRouter` in a browser behavior. The shell handles links, history and focus, and the application supplies the view, authorized data loader and draft guard. Existing server routes serve direct visits and reloads.

This candidate fixes browser loading for [immutable assets on an HTTPS origin](/docs/modules/#immutable-browser-assets).
KetJS now admits the configured host for stylesheets, fonts and images in its generated
content security policy. See [Changes in 1.2.0-rc.4](/docs/upgrading/#changes-in-1-2-0-rc-4).

It also supports PostgreSQL 17, 18 and 19 and MySQL 8.4 LTS and 9.7 LTS, as listed in the [support policy](/docs/support-policy/#supported-runtimes). A worker now claims only the jobs its deployment declares, and shutting down with subscribed sockets open exits cleanly. [Changes in 1.2.0-rc.3](/docs/upgrading/#changes-in-1-2-0-rc-3) covers the upgrade from 1.2.0-rc.2.

All seven packages share this version under npm's `next` tag. Stable 1.x releases follow the [support policy](/docs/support-policy/).

Upgrading from 0.9.0 needs application changes: work through [Changes in 1.0](/docs/upgrading/#changes-in-1-0) on a staging copy first. Then apply [Changes in 1.1.0-rc.4](/docs/upgrading/#changes-in-1-1-0-rc-4), which also covers applications that already run a release candidate. [Changes in 1.1.0-rc.5](/docs/upgrading/#changes-in-1-1-0-rc-5) covers the client build.

### New since 1.1.0-rc.4

- **Shared client chunks.** View Tools builds every browser entry of `ket.dev.json` (`islands` and the new `clients`) in one graph with code splitting. Code that entries share is written once to `ket-chunk-<hash>.mjs` and served immutable from `/_ket/chunk/`.
- **Compressed assets.** `/_ket/asset`, `/_ket/view` and the chunks are sent with brotli or gzip, with an ETag for each encoding and `304` revalidation. Production builds write the `.br` and `.gz` copies.
- **Idle dialog loading.** An island that declares `load: 'idle'` loads after paint or at the first interaction, so it no longer holds back the page's behaviors.
- **Lantern.** `@faifoapp/lantern` now shares the framework version and matches the `@faifoapp/ketjs` installed beside it. It carries its own renderer, which fixes reference pages that showed placeholder text instead of content.

### Fixed since 1.1.0-rc.3

A full review of the framework before the stable release found the problems below. Some fixes refuse input that earlier releases accepted or change a result an application may depend on, so work through [Changes in 1.1.0-rc.4](/docs/upgrading/#changes-in-1-1-0-rc-4) first.

**Data and workers**

- A PostgreSQL transaction stays on one session and reports what really happened. Before, losing the connection halfway could store only the later writes and still report success. See [transactions](/docs/data/#transactions) for the error codes and what each means for a retry.
- A job keeps running when one heartbeat fails, and stops only when its lease expires. Rescue leaves a job alone when its worker has renewed the lease.
- One failing tenant no longer stops a worker from serving the others. A schedule tick and its job commit together, so a failed enqueue is tried again. A second stop signal no longer cuts a worker's drain short.
- SQLite waits up to five seconds for another connection's lock instead of failing at once.
- `ctx.db.group()` returns the same types on SQLite and PostgreSQL, and datetime values in queries and list filters follow the same rules as writes.
- PostgreSQL stores a JSON array that starts with a boolean, and sequences use a 64-bit counter.
- MySQL accepts a model change that needs no DDL, and `ket migrate baseline` accepts a database whose queue came from an early release.

**HTTP and streams**

- A malformed request, such as `GET //x`, can no longer stop the server. It always gets a JSON `400`.
- A rate limit on `/auth/login` also covers `/auth/%6Cogin`. Deployment callbacks see one spelling of the path. See [Rate limiting](/docs/http/#rate-limiting).
- A stream client that reconnects gets exactly the chunks after the last event it received, also through `Last-Event-ID`. A failed background write reaches the code that ends the stream instead of leaving a gap. See [Resumable streams](/docs/integrations/#resumable-streams).
- A session cookie lasts for the absolute session lifetime, and the server still enforces the idle limit.
- Service RPC verifies credentials before it reserves a slot or reads the body. An S3 request that makes no progress for 60 seconds fails. A call that lost its idempotency claim cannot change the newer one.
- `ket serve` fails at boot when its port is taken.

**Composition and CLI**

- Composition refuses function types it cannot parse, references to models that do not exist, and unknown effects. Before, a misspelt type was accepted and never checked.
- A module route that omits `anonymous` answers `401` when the deployment configures no authentication. It was public before. See [Anonymous routes](/docs/http/#anonymous-routes).
- `ket` commands refuse options they do not know before doing anything, and every command accepts `--help`.
- `ket diff` also reports changed or newly required job and function inputs, changed outputs, removed routes, and routes that became anonymous. `ket types` types each output by its declared `returns`.
- A server or worker that fails to boot closes what it opened. `ket dev` works from a path that contains a space, and `ket permissions --role` reads the deployment's own database.

**Views and forms**

- `value`, `checked` and `selected` bindings update a control the user has already changed. See [Form controls](/docs/rendering/#form-controls).
- An island nested inside a preserved island stays in place during fragment navigation.
- `attachForm` shows held values in radios, checkbox groups and multi-selects, and `createForm().errors()` is reactive.
- A view that throws while it shows the result no longer turns a committed write into a failed one or sends it again. [Mirror](/docs/view-mirror/) reloads an entry when overlapping writes left it uncertain.
- Character references such as `&copy;` render the same on the server and in the browser. A template that never closes a tag or a comment fails with its source instead of hanging.

**Themes, reports and static sites**

- KTL checks the whole value of a URL attribute, so a `javascript:` address split over conditions, loops or several outputs is caught. Filter chains run from left to right. See [Output and expressions](/docs/themes/#output-and-expressions).
- A region inside a loop sees the loop's variables, and a page keeps the sections of a module that is switched off.
- PDF reports repeat a heading only for the table that continues, print Vietnamese text typed with separate accents, and show grayscale and CMYK JPEGs in their own colors.
- A static page loads only the built script and stylesheet, whatever else is in `public/assets/`.

### MySQL 8.4

- **MySQL 8.4 adapter.** The new optional `@faifoapp/ketjs-mysql` package supports MySQL 8.4 LTS, and 9.7 LTS from 1.2.0-rc.3, through `mysql2`, installed by the application as an optional peer. It uses InnoDB with `utf8mb4_0900_bin`, verified TLS and one reserved connection per transaction. Document sequences prepare on boot. Schema changes use committed SQL artifacts generated with `ket migrate generate --dialect mysql` and applied externally; `ket migrate status` verifies the catalog, and startup requires it to match the release tip. MariaDB is not supported. See the [MySQL adapter guide](https://github.com/faifoapp/ketjs/tree/master/packages/ketjs-mysql#readme) and [MySQL 8.4 external apply](/docs/migrations/#mysql-8-4-external-apply).
- **Indexed text on MySQL.** A `text` field used in a model index, including scope and relation indexes, is stored as `VARCHAR(191)` with `utf8mb4_0900_bin`. Unindexed text stays `TEXT`. A write longer than 191 characters fails with `E_MYSQL_FIELD` and names the field; MySQL never truncates it. MySQL artifacts stay additive, so artifact generation rejects a new index over a text field that an earlier artifact created as `TEXT`. Index a new optional field instead. Index keys keep the InnoDB limits of 16 columns and 3,072 bytes, which fits four indexed text fields. See [MySQL 8.4 external apply](/docs/migrations/#mysql-8-4-external-apply).
- **Idempotency and rate limits on MySQL.** `Idempotency-Key` on form actions, function calls and HTTP bindings, `transactional` functions and `serve.rateLimit` now run on MySQL with the same replay, `E_IDEMPOTENCY_IN_FLIGHT`, `E_IDEMPOTENCY_CONFLICT` and `429 E_RATE_LIMITED` behavior as PostgreSQL. Idempotency keys are case-sensitive. A duplicate claim leaves the calling transaction usable. Replicas share one rate counter per window. See [Rate limiting](/docs/http/#rate-limiting).
- **Durable jobs, schedules and the worker on MySQL.** `ctx.jobs.enqueue` with `runAt` and `uniqueKey`, scheduled jobs and `ket worker` run on MySQL. An enqueue inside `ctx.tx` joins the InnoDB transaction. Workers claim with `FOR UPDATE SKIP LOCKED`, and one schedule tick runs once across workers. MySQL has no `LISTEN/NOTIFY`, so idle workers poll between `worker.pollMinMs` and `worker.pollMaxMs`. A `uniqueKey` may hold at most 255 characters on MySQL. See [Configure the worker](/docs/jobs/#configure-the-worker).
- **MySQL framework tables at startup.** After the model artifact chain matches, startup creates each missing `ket_idem`, `ket_rate`, `ket_job` and `ket_schedule` table with one `CREATE TABLE` outside any transaction, as it already did for `ket_sequence`. It creates `ket_job` only when the deployment declares jobs and `ket_schedule` only when a job declares a schedule. `ket migrate status` accepts each table whether or not it exists yet and checks its shape when it does. Before upgrading a 1.1.0-rc.1 MySQL deployment, keep `CREATE` on the startup account and grant the runtime account the per-table privileges listed in the [MySQL adapter guide](https://github.com/faifoapp/ketjs/tree/master/packages/ketjs-mysql#readme). The database stream store is still not supported on MySQL.

### Also new since 0.9.0

- **Service RPC (Experiment).** Deployments can opt in to authenticated unary HTTP/JSON calls for explicitly published operations. A separate Node adapter supports Connect and native gRPC with caller-authored Protobuf contracts and optional dependencies. Neither transport changes native routes, forms, HTTP function bindings or the browser function endpoint. The experimental APIs and wire formats are not stable. See [Service RPC](/docs/service-rpc/).
- **Lantern.** The OpenAPI reference adds inline operation details and a try-it console, expandable schema trees, a language menu and light and dark themes. Schema rendering bounds recursive references and keeps response examples and translated constraint hints in the reference. Lantern was numbered separately up to 1.0.0-rc.6. It shares the framework version from 1.1.0-rc.5. See [Lantern](/docs/lantern/).
- **Node.js security floor.** Use [Node.js 24.24.0](https://nodejs.org/en/blog/release/v24.24.0) or later on 24.x, or [26.15.0](https://nodejs.org/en/blog/release/v26.15.0) or later. Both scaffolds declare this floor, and the `ket new` container template uses Node.js 26.15.0.
- **Committed SQL migrations.** Opt-in deployments can generate and review versioned SQL before applying it to SQLite or PostgreSQL. Verify an existing datastore before adopting a baseline, and apply pending artifacts before booting artifact-mode services. Legacy deployments keep their existing migration path. See [Committed SQL artifacts](/docs/migrations/#committed-sql-artifacts).
- **Composition and public API.** Undeclared cross-module read and write effects fail composition. Declare required modules in `depends` and soft integrations in `optional`. Composition warnings now cover only token conflicts. Remove `registerFunctions`, `registerJobs` and `_resetIdempotency`, and use `ParsedType` in place of `TypeParse`. Check the public API documentation for exports marked experimental.
- **Deployment and HTTP.** `ket serve` binds to loopback by default. Containers that accept external traffic must set `HOST=0.0.0.0`. Review framing, HSTS, CSP nonces, cache behavior and opt-in CORS. Switch platform probes to `/_ket/health/live` or `/_ket/health/ready`, and use CLI commands for workspace diagnostics in production.
- **Datastores and observability.** Rehearse the persisted-format upgrade in staging. Preserve session signing secrets and tenant bindings. Review the nullable queue `traceparent` column before deploying HTTP and worker roles together. ketjs also reuses committed queue and idempotency schema setup on SQLite and PostgreSQL.
- **Integrations and new projects.** SMTP is available from `@faifoapp/ketjs/smtp`. Both `ket new` starters include a non-root container image with a readiness check.
- **View entry point.** `defineStore`, `createMirror` and their public types are exported from the root `@faifoapp/ketjs-view` entry point. The `@faifoapp/ketjs-view/store` and `@faifoapp/ketjs-view/mirror` subpaths remain supported.
- **Support.** The stable 1.x policy covers SemVer, deprecation windows and the Node.js 24/26 and database support matrix. See the [support policy](/docs/support-policy/) before changing runtime images.

## 1.0 behavior changes

See [Changes in 1.0](/docs/upgrading/#changes-in-1-0) for the compatibility
changes, new deployment defaults and datastore upgrade steps.

- **HTTP diagnostics are development-only.** In production, `/_ket/agent` and `/_ket/manifest` return 404, and `/_ket/health` returns only `{ "ok": true }`. Use `ket agent` and `ket manifest` to inspect the workspace and use `/_ket/health/live` and `/_ket/health/ready` for platform probes. See [Framework diagnostics](/docs/http/#framework-diagnostics).

<span id="what-0-9-0-adds"></span>

## Previous release 0.9.0

- **Source development from ketjs.** The generated `npm run dev` runs `ket dev --source`, checks TypeScript incrementally, and keeps the running server on a failed check or island build. A cold island build error still permits the server to render HTML. See [Development islands](/ketjs/quick-start/#development-islands).
- **Selective island builds.** View Tools reads `ket.dev.json` and keeps a separate dependency graph per island. An edit rebuilds the affected entries. Browser-only edits remount affected islands in place; server and shared-source edits restart the runtime. `ket-view islands` writes the production bundles.
- **Runtime startup.** `ket serve` and `ket worker` reuse the composed deployment manifest from workspace validation.

<span id="current-release-0-8-2"></span>
<span id="what-0-8-2-fixes"></span>

## Previous release: 0.8.2

- **Catalogue translation for static sites and islands.** Import `translator`, `missingMessages` and the pseudo-locale from `@faifoapp/ketjs-view/i18n`. It uses message catalogues directly and keeps the manifest-based server API available. See [Menus and localization](/docs/menus-i18n/#catalogues-for-static-sites).
- **WebSocket message limits.** `maxMessageBytes` is enforced per message, including its fragments. Receiving one complete message resets the byte budget for the next.
- **OpenAPI multipart contracts.** A handwritten route can declare `bodyMediaType: 'multipart/form-data'` and `maxBodyBytes` with its body schema. The generated OpenAPI document records the media type and size limit for clients and documentation. See [Streaming request contracts](/docs/openapi/#streaming-request-contracts).
- **Node.js security floor.** Run Node.js 24.22.3 or later on 24.x, or 26.13.1 or later. Both project scaffolds declare this range and the repository pins 26.13.1.

<span id="current-release-0-8-1"></span>
<span id="what-0-8-1-fixes"></span>

## Previous release: 0.8.1

- **Node.js security floor.** The release required Node.js 24.22.1 or later on 24.x, or 26.12.1 or later. `create-view` added the same requirement to newly scaffolded sites.
- **Security floor verification.** The daily workflow began comparing the pinned Node.js version and package engine ranges with Node.js security releases and the support schedule.

<span id="current-release-0-8-0"></span>
<span id="what-0-8-0-adds"></span>

## Previous release: 0.8.0

- **Mirror server state.** `@faifoapp/ketjs-view/mirror` provides keyed reads, shared requests, parsing, invalidation, optimistic writes and rollback. Scope changes isolate cached answers and queued writes; consumers own transport and explicitly start browser wiring. See [Server state with Mirror](/docs/view-mirror/).
- **Island stores.** `@faifoapp/ketjs-view/store` groups read-only state, derived values, batched actions and cancellable tasks for one island instance. Connections start after mount and owned resources are disposed with the store. See [Island state with stores](/docs/view-stores/).
- **Strict composition checks.** `ket check --strict` fails on contract warnings as well as errors, allowing applications to enforce the upcoming contract boundaries before 1.0. Plain `ket check` keeps its existing warning behavior. See [CLI and configuration](/docs/cli-config/).
- **PDF table wrapping.** Table cells wrap within measured column bounds, and row height accommodates the wrapped content. See [Reports](/docs/reports/).
- **Release verification.** Historical audits survive metadata-only Git rewrites through verifiable original commit objects. Current release evidence still requires the exact source and executable docs/lab checks. The release workflow rebuilds the documentation site after npm publication. See [Publishing packages](/docs/releasing/).

Mirror and stores are opt-in additions. This release changes no application data schema; deploy matching server and client bundles together and review [Upgrading ketjs](/docs/upgrading/). The documented `ket install` and architecture-lint designs remain plans, not shipped CLI commands.

Use [npm](https://www.npmjs.com/package/@faifoapp/ketjs) and the [0.8.0 GitHub release](https://github.com/faifoapp/ketjs/releases/tag/v0.8.0) for the coordinated packages and release status.

<span id="current-release-0-6-2"></span>
<span id="what-0-6-2-fixes"></span>

## Previous release: 0.6.2

- **Return anchors survive fragment navigation.** Fetch drops the fragment from a response URL, so a fragment navigation to a link such as a native Back link with `#row=…` lost the row it should return to. The runtime keeps the requested anchor when the response names the same origin, path and query and was not redirected, and uses that complete URL for history, anchor focus and `ket:navigation-complete`. A redirected or changed destination keeps its own URL and never inherits the anchor. See [Fragment navigation and persistent islands](/docs/rendering/#fragment-navigation-and-persistent-islands).

This patch changes no public API or application data schema, and applications need no change. Deploy matching server and client bundles together.

<span id="current-release-0-6-1"></span>
<span id="what-0-6-1-fixes"></span>

## Previous release: 0.6.1

- **Conflict status.** A `/_ket/fn` call whose handler throws `KetError` with code `conflict` or `E_CONFLICT` answers HTTP `409` instead of `400`. The body and the transaction rollback are unchanged, and other domain codes still answer `400`. See [the generic transport](/docs/functions/#the-generic-transport).
- **Text-only elements hydrate.** SSR writes no hydration markers inside `<noscript>`, and hydration builds the content of `<title>`, `<textarea>`, `<style>`, `<script>` and `<noscript>` instead of walking it. An island with a `<noscript>` notice no longer fails hydration and renders again, and a hole in a `<textarea>` keeps updating. See [Server rendering](/docs/rendering/#server-rendering).
- **Working playground.** The [playground](/playground/) preview runs `onSubmit` handlers again and still cannot send a form anywhere.

This patch keeps application data schemas unchanged. Deploy matching server and client bundles together, and check clients that expect `400` for a conflict; see [Changes in 0.6.1](/docs/upgrading/#changes-in-0-6-1).

<span id="current-release-0-6-0"></span>
<span id="what-0-6-0-changes"></span>

## Previous release: 0.6.0

The 0.6.0 release closes defaults that failed open before 1.0, so most applications need changes. Work through [Changes in 0.6.0](/docs/upgrading/#changes-in-0-6-0) on a staging copy first and read every `contract_warning` that `ket check` prints.

- **Company scope is opt-in.** A deployment sets `companies: true` to scope rows by company. Without it, models need no `scope`, and requests, sessions and jobs carry no company. See [Models and scopes](/docs/models/#company-scope-is-opt-in).
- **Fail-closed identity.** Signing users in requires `serve.permissions`. The development identity needs `KET_DEV=1`. Outside development, sessions need a stable secret and the cookie is always `Secure`. A `/_ket/fn` call with a session must be same-origin JSON.
- **Explicit previews.** A real call returns `{ ok, value, dryRun }`. Dry runs are opt-in per function and discard the jobs they enqueue.
- **Stricter contracts.** Effects are held to the transitive `depends` and the new `optional` key. Views cannot expose sensitive fields. Names and `compatible` ranges are validated. A company's row cannot reference another company's row (`E_CROSS_COMPANY_REFERENCE`).
- **Safer values and rendering.** `datetime` accepts ISO-8601, read in `KET_TIMEZONE` when it has no offset, and `int` must be a safe integer. A bound scripting URL renders as `unsafe:`. `text()`, `bytes()` and `streamed()` refuse markup types.
- **Operations.** Migrations take a PostgreSQL advisory lock. Deployments sharing a datastore migrate to the union of their schemas. Schema verification finds PostgreSQL indexes whose names exceed 63 bytes. HTTP shutdown is bounded by `serve.shutdownGraceMs`.

<span id="current-release-0-5-1"></span>
<span id="what-0-5-1-fixes"></span>

## Previous release: 0.5.1

- **Hydrated SVG updates.** Dynamic holes retain their SVG namespace, including nested templates and keyed entries. Content inside `foreignObject` uses the HTML namespace, and its mixed-case tag no longer causes a hydration mismatch. See [Rendering](/docs/rendering/).
- **Reliable keyed moves.** Both hydrated and client-rendered entries move the current content of top-level holes with their anchors. Reordering no longer restores removed server content or leaves current content behind.
- **Minimal first reorder.** Adopted list entries retain their actual positions, so the first reconciliation moves only entries whose position changed.

This patch keeps public APIs and application data schemas unchanged. Deploy matching server and client bundles together; see [Upgrading ketjs](/docs/upgrading/).

<span id="current-release-0-5-0"></span>
<span id="what-0-5-0-adds"></span>

## Previous release: 0.5.0

- **Independent session-auth starter.** `ket new NAME --auth=session` generates application-owned User, Role, Grant and Assignment models, hidden/stdin provisioning, native login/logout/me routes and owner-filtered sample operations. There is no KetSuite dependency or default password. Bare `--auth` preserves the project name and directory options. See [Authentication starter](/docs/auth-starter/).
- **Explicit companyless identities.** `sessions.requireCompany: false` separates authentication from company scope. The default remains company-required; the opt-in does not grant access to company data. Cookie issuance, reads, updates and gateway assertions share company/branch membership validation. See [Sessions and tenants](/docs/sessions-tenants/).
- **Credential and proxy contracts.** The starter preserves UTF-8 credentials across stdin chunks, uses bounded scrypt verification, shares origin host/port checks through TLS termination and supports explicit trusted proxy IPs for per-client login limits. Grants use one combined query, and initial authenticated reads avoid unnecessary session-context revision updates. Existing KetSuite credential helpers and account models remain unchanged.
- **Executable release evidence.** One root `VERSION` drives package, scaffold, docs and learning-lab mirrors. `CHANGE_LOG` records the version commit, reason and verified docs/lab/download evidence; CI rejects missing or stale evidence. See [Publishing packages](/docs/releasing/).

<span id="current-release-0-4-0"></span>
<span id="what-0-4-0-adds"></span>

## Previous release: 0.4.0

- **Shared nested form contracts.** Declare objects, arrays and records, explicit null/empty handling, bounded collections and stable keyed issue paths. The same browser-safe validation contract runs on the client and server. See [Form validation](/docs/form-validation/).
- **Edit sessions and native binding.** `createFormSession` retains immutable drafts and baselines, tracks revision and dirty state, prevents concurrent submits and preserves the intent for an unknown-outcome retry. `attachForm` binds native controls and accessible errors. Existing `createForm` consumers remain supported. See [Forms and edit sessions](/docs/view-forms/).
- **Atomic form actions.** `defineFormAction` commits domain writes and the accepted receipt together. Refusals roll back, declared public projections filter outcomes, and notifications publish after commit. Permissions, ownership and revision checks remain in domain handlers. See [Transactional form actions](/docs/form-actions/).
- **Measured adapter performance.** The adapter indexes controls, groups issues once, avoids unchanged DOM assignments and caches baseline validation. In the recorded 500-field synthetic workload, one invalid edit fell from a 64.05 ms median to 2.35 ms. Full draft validation still scales with form size; these are dispatch-to-DOM-settlement measurements, not paint or INP. See [Benchmarks](/docs/benchmarks/) for the pinned RHF/Formik comparison and limitations.

<span id="current-release-0-3-0"></span>
<span id="what-0-3-0-adds"></span>

## Previous release: 0.3.0

- **HTTP function bindings.** Publish server functions as ordinary HTTP operations using `httpRoutes()`, with input mapping and explicit public output projections. Validation, permissions and idempotency remain in `ctx.call`. See [HTTP contracts and OpenAPI](/docs/openapi/).
- **Declared result cardinality.** Function contracts describe one result, many results or no result, so the runtime and generated response schemas agree.
- **OpenAPI export.** Export the composed deployment with `httpOpenApiDocument()` or `ket openapi`. See [CLI and configuration](/docs/cli-config/).
- **Spec in new projects.** `ket new` scaffolds `npm run openapi` and `npm run api:docs`, using the separately released Spec 0.1.41. Its successor is [Lantern](/docs/lantern/).

The 0.3.0 history is recorded in its [GitHub release](https://github.com/faifoapp/ketjs/releases/tag/v0.3.0).

## Previous release: 0.2.0

- **Faster server rendering.** The JSX runtime caches element shapes, and the server writer compiles each template once. See [Benchmarks](/docs/benchmarks/).
- **Opt-in JSX compiler.** `defineConfig({ compileJsx: true })` compiles static JSX subtrees into `html` templates for pages and islands together. See [Compile JSX](/ketjs/view-static-sites/#compile-jsx).
- **Island-local hydration recovery.** A hydration mismatch now re-renders only its island on the client, and the islands after it still hydrate. `ket-view dev` keeps mismatches loud. See [Rendering](/docs/rendering/).
- **View Tools and starter.** `definePages()` collections, Open Graph `property` metadata, safely serialized JSON-LD, external head scripts and TSX starter files.

Server markup must be hydrated by the same ketjs-view version and the same JSX build that rendered it, so deploy server and client together.

<span id="preview-stability"></span>

## Stability

Stable 1.x releases follow Semantic Versioning. Install the same exact version of every framework
package you use. Review the [upgrade guide](/docs/upgrading/) and rehearse application and datastore
changes in staging. Exports marked `@experimental` can change in a minor release; see the
[support policy](/docs/support-policy/) and the [compatibility policy](/docs/api/#compatibility-policy).

## Track changes

Published tags and release descriptions are on [GitHub Releases](https://github.com/faifoapp/ketjs/releases). Guides state the minimum framework version needed for new contracts; future source-only contracts are labelled separately.

Start a new application with [Installation](/docs/quick-start/). Release maintainers should use [Publishing packages](/docs/releasing/).
