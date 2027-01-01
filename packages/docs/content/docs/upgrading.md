---
title: Upgrading ketjs
description: Audit compatibility, physical schemas, queries, and tenant sessions before changing a ketjs version.
group: Project evolution
order: 2
---

Treat a ketjs version change as an application and datastore upgrade. Pin an exact released version or
commit, read the changed contracts, and rehearse the deployment against a recent production copy before
moving the application lock. Include the [persisted format contracts](#persisted-format-contracts) in the rehearsal.

## Current package line

The current coordinated release is `{{VERSION}}`. Use the same exact version for the ketjs packages your
application needs. KetSuite and its design system have their own release process.

ketjs `{{VERSION}}` requires Node.js 24.24.0 or later on 24.x, or 26.15.0 or later.
Update development, CI and production images before upgrading. Work through
[Changes in 1.2.0-rc.4](#changes-in-1-2-0-rc-4), [Changes in 1.2.0-rc.3](#changes-in-1-2-0-rc-3), [Changes in 1.2.0-rc.2](#changes-in-1-2-0-rc-2), [Changes in 1.2.0-rc.1](#changes-in-1-2-0-rc-1), [Changes in 1.1.0-rc.5](#changes-in-1-1-0-rc-5), [Changes in 1.1.0-rc.4](#changes-in-1-1-0-rc-4) and, when you come from 0.9.0, [Changes in 1.0](#changes-in-1-0).
See [Changes in 0.9.0](#changes-in-0-9-0) for the previous line.

The 1.2 line adds opt-in [page routing](/docs/view-router/) for hydrated KetJS shells. Register the
client paths and outlet in a browser behavior and keep their server GET routes for deep links and
reloads. Applications with existing client navigation should assign each URL to one owner.

The 1.1 line adds the optional MySQL 8.4 adapter `@faifoapp/ketjs-mysql` without changing SQLite or
PostgreSQL deployments. Adopting MySQL is an explicit datastore choice: follow
[MySQL external apply](/docs/migrations/#mysql-external-apply) for its schema workflow.
MySQL supports indexed text fields, idempotency keys, rate limits, durable jobs, schedules and the
worker. Deployments that started on 1.1.0-rc.1 gain these on upgrade; 1.1.0-rc.2 was never published to
npm. Startup creates their framework tables, so an upgraded MySQL deployment keeps
`CREATE` on the startup account and grants the runtime account the privileges listed in the
[MySQL adapter guide](https://github.com/faifoapp/ketjs/tree/master/packages/ketjs-mysql#readme).

The 0.8.0 release added opt-in Mirror and island stores without changing application data schemas.
Use the dedicated `/mirror` and `/store` entry points. Mirror scope must follow the authenticated user
and tenant context, and its browser listeners belong to an explicit lifetime. Create stores per island
instance and dispose them when the island ends. See [Server state with Mirror](/docs/view-mirror/) and
[Island state with stores](/docs/view-stores/) for the ownership and cancellation contracts.

PDF tables now wrap within measured column widths, so review representative multi-line reports before deployment.

The 0.6.1 patch answers a `/_ket/fn` conflict with HTTP `409` and hydrates text-only elements such as
`<noscript>` and `<textarea>`. Application data schemas are unchanged. Deploy matching server and client
bundles together and read [Changes in 0.6.1](#changes-in-0-6-1).

The 0.6.0 line closes defaults that failed open before 1.0, so most applications need changes. Work
through [Changes in 0.6.0](#changes-in-0-6-0) on a staging copy first.

The 0.5.1 patch fixes hydration namespaces and keyed entry movement without changing public APIs or
application data schemas. Rebuild and deploy matching server and client bundles together. Check SVG
updates, HTML content inside `foreignObject`, and reordered entries whose templates start or end with
dynamic holes. See [Rendering](/docs/rendering/) for the adopted-node contract.

The 0.5.0 line adds an independent [Authentication starter](/docs/auth-starter/) and explicit
companyless sessions. Existing deployments keep the company-required default. No account-model or
credential migration happens automatically: KetSuite retains its own models, permission policy and
stored hashes. Adopt the generated auth module only as an application-owned composition choice.

Session contexts must select a readable company and, when branches are restricted, a readable branch.
Invalid stored contexts are now destroyed, and gateway assertions apply the active session manager's
policy. Reconcile real memberships in your live identity resolver rather than relying on invalid
company/branch combinations. See [Sessions and tenants](/docs/sessions-tenants/).

For the new starter behind TLS termination, preserve and validate the public Host header, enable secure
cookies and configure `KET_AUTH_TRUSTED_PROXIES` with the edge's actual IPs. Forwarded addresses are ignored
by default; an unconfigured proxy shares a peer rate window. Existing deployments keep their own network
and rate policy. Follow the starter's deployment guide before exposing its login routes.

The 0.4.0 line adds nested form contracts, immutable edit sessions, native control binding and
transactional save receipts. Existing `createForm` consumers remain supported; adopting
`createFormSession` is explicit. Follow [Form validation](/docs/form-validation/),
[Forms and edit sessions](/docs/view-forms/) and [Transactional form actions](/docs/form-actions/)
when migrating an editor. Keep domain permissions, ownership and revision checks in the server
handler, and use primitive field selectors to isolate unchanged field views.

The 0.3.0 line introduced typed HTTP function bindings, explicit result cardinality and OpenAPI export.
When publishing an existing function through HTTP, declare its `returns` shape and the route's public
projection. Review [HTTP contracts and OpenAPI](/docs/openapi/) before exposing an endpoint.
[Lantern](/docs/lantern/) can render the resulting contract without changing the API implementation.

Server-rendered islands must be hydrated by the same ketjs-view version and JSX build that rendered
them, so deploy the server and client bundles of a view upgrade together. Read the remaining
compatibility checks before upgrading an existing datastore.

<span id="current-release-changes"></span>

## Changes in 1.2.0-rc.4

When `serve.assetDelivery.base` points to a dedicated HTTPS origin, KetJS includes that origin in
its generated content security policy for stylesheets, fonts and images. A public CDN can serve
these assets directly. Serve modules and fonts with CORS. If a route supplies its own content
security policy, allow the origin there where needed. The package APIs and datastore schema are
unchanged.

## Changes in 1.2.0-rc.3

Read this when you upgrade from 1.2.0-rc.2. It widens database support and fixes two defects in the
server runtime. No application data schema changes. The one public API change is additive:
`Queue.claimBatch` accepts an optional `jobs` list. Deployments that share a database must all upgrade,
because a worker on an earlier version still discards the jobs of the others.

| Area | What changes | What to do |
| --- | --- | --- |
| [PostgreSQL](/docs/support-policy/#supported-runtimes) | PostgreSQL 18 and 19 join 17 in the support matrix and the verification gate. | Nothing to change in the application. Use client tools at least as new as the server for your own dumps and restores. |
| [MySQL](/docs/support-policy/#supported-runtimes) | The adapter also opens MySQL 9.7 LTS. 1.2.0-rc.2 refused every release other than 8.4. | Rehearse a server upgrade on a copy of the data and run `ket migrate status` against it before serving. |
| MySQL error messages | Messages that named `MySQL 8.4` now name `MySQL`. Error codes do not change. | Match on the error code rather than the message text. |
| [Jobs](/docs/jobs/) | A worker claims only the jobs its deployment declares. A job no running deployment declares, for example from a removed module, stays `available` instead of being discarded. | Upgrade every deployment that shares the database. Look for waiting jobs with `ket jobs list --state available` and remove them with `ket jobs cancel`. |
| [Shutdown with open sockets](/docs/http/) | The function returned by `ctx.subscribe()` no longer rejects, so shutting down with subscribed sockets exits cleanly and keeps the last log flush. | Do not start a write in a socket `close` hook that must be stored: the hook is not awaited. |

## Changes in 1.2.0-rc.2

Read this when you upgrade from 1.2.0-rc.1. It fixes two defects. No public API or application data
schema changes. Rebuild and deploy matching server and client bundles together. From an earlier
release, read [Changes in 1.2.0-rc.1](#changes-in-1-2-0-rc-1) as well.

| Area | What changes | What to do |
| --- | --- | --- |
| [Native controls](/docs/view-forms/#attach-native-controls-or-a-custom-editor) | `attachForm` adds and removes only the error IDs it added to `aria-describedby`. 1.2.0-rc.1 rewrote the attribute with the value it first saw, which erased a description the view rendered later. Detaching now removes the added IDs instead of restoring the earlier value. | Remove workarounds that put a hint back after validation. An error ID the view renders itself stays the view's to remove. |
| Client bundles | `defineRoute` is marked pure, so a bundler can drop it when nothing imports it. In 1.2.0-rc.1 any import from `ketjs-view` carried the page router and the renderer into the bundle. | Nothing beyond the rebuild. Check size budgets or snapshots that recorded the larger 1.2.0-rc.1 bundles. |

## Changes in 1.2.0-rc.1

Read this when you upgrade from 1.2.0-rc.0. Application data schemas are unchanged. Deploy matching
server and client bundles together.

**Experimental contracts that change.** Form sessions and Mirror are
[experimental](/docs/api/#compatibility-policy), and code written against 1.2.0-rc.0 may need an edit:

- `session.status()` and `FormAttempt` gain `refused`, so an exhaustive switch no longer compiles. Neither does
  code that reads `outcome.issues` after ruling out only `committed` and `unknown`: a refusal carries `httpStatus`
  and `code`, not issues. Handle `refused` before reading them.
- `MirrorStorage` requires `clear`, so a custom storage adapter no longer compiles.
- `MirrorReading` and `MirrorPersistence` gain members, so hand-written test doubles need them.

**Stable contracts.** Page routing and assets only add names, and routes typed against 1.2.0-rc.0 still
compile. The rows below also list the behavior that changes without a type error.

| Area | What changes | What to do |
| --- | --- | --- |
| [Form sessions](/docs/view-forms/#keep-a-draft-until-the-outcome-is-known) | A submission the server answers with 401, 403 or another definite refusal ends as `refused` instead of `unknown`: the draft unlocks and the next submission is a new intent. `FormAttempt` and `session.status()` gain `refused`; `unknown` may carry the `refusal` of a retry. | Add the `refused` case to exhaustive switches and status copy. Remove transports that turned a 403 into an `invalid` issue only to unlock the form. |
| [Native controls](/docs/view-forms/#attach-native-controls-or-a-custom-editor) | `attachForm` links an error to the control `options.control` returns, not to the first control with the field's name, and also marks a control outside `form.elements`. | Remove code that set `aria-describedby` or `aria-invalid` on that control. |
| [Mirror storage](/docs/view-mirror/#persist-selected-answers) | `MirrorStorage` requires `clear(scope, select?)`. A custom adapter without it fails the type check, and at run time `cache.clear()` and a filtered `cache.remove()` return `false`. | Add `clear` to custom adapters. |
| [Mirror removal](/docs/view-mirror/#remove-an-answer-the-reader-may-no-longer-see) | New `mirror.remove`, `reading.removed()`, `cache.remove`, `cache.clear` and `cache.capture`. `cache.save` still accepts a projection function and also `{ project, since }`. | Test doubles of `MirrorReading` and `MirrorPersistence` need the new members. Replace the workarounds below. |
| [IndexedDB adapter](/docs/view-mirror/#expiry-and-limits) | Optional `maxAgeMs`, `maxEntries` and `maxBytes`. The database version is unchanged and either release reads the other's rows. | With `maxAgeMs`, answers saved by an earlier release expire at once. |
| [Behavior URLs](/docs/rendering/#how-assets-are-sent) | Without `assetDelivery`, a behavior's URL carries its content version like an island's, so the default `buildId` changes when a behavior file changes. | Remove a `serve.buildId` set only for behavior changes. If two hand-written behaviors share state through a relative import, each now gets its own copy: build them with `clients` in `ket.dev.json`, or import the shared file by one absolute URL. |
| [Asset URLs](/docs/modules/#name-one-asset-from-server-code) | New `ctx.assetUrl('<module>/<file>')`. Plain `/_ket/asset/` paths still work without a cache lifetime. | Replace hard-coded `/_ket/asset/` strings in server code. Before enabling `assetDelivery`, list those files in `entries`. Test doubles of `ServeContext` need the new member. |
| [GET forms](/docs/view-router/) | With a router attached, a GET form whose address matches a client route opens that route instead of a fragment. Fields may be named `method`, `action` or `target`. | Remove a `submit` listener that sent the form to `navigation.navigate()`. Add `data-ket-reload` to keep a native GET. |
| [Route loaders](/docs/view-router/#send-the-reader-elsewhere-from-a-loader) | `load` can return `redirect(url)` or `openDocument(url?)`, and its context carries `mode`. | Optional: replace the workarounds in [the routing guide](/docs/view-router/#replace-an-application-side-wrapper). |
| [Downloads](/docs/view-router/#declare-a-download) | New `defineRoute({ path, download: true })` leaves a file to the browser. | Declare exports so they are requested once. |
| [Several routers](/docs/view-router/#compose-routes-from-several-bundles) | Each bundle can register its own router; every `beforeLeave` is asked. | Remove a registry that gathered the routes of all bundles. |
| Back and Forward | A Back pressed while the document starts, while a guard is consulted or after a loader redirected opens the page the address names. Anchors followed while that loader ran leave no entry that redirects again. | Nothing. Remove workarounds that reloaded the page. |
| [Date buckets](/docs/data/#group-and-aggregate) | On PostgreSQL, `groupBy` with an `interval` and `bucketEq` use the stored day of a `date` column. Earlier releases could put it in the previous day, month, quarter or year when the session's `TimeZone` was ahead of the requested timezone. `datetime` columns and SQLite are unchanged. | Recompute stored totals or snapshots grouped by a `date` column if the two timezones differed. Remove workarounds that shifted the date. |
| Published packages | JavaScript source maps are no longer in the framework packages. They pointed to TypeScript files the packages never contained. | Nothing. A bundler that warned about the missing sources stops doing so. |
| Missing assets | A 404 under an asset mount carries `Cache-Control: no-store`. | Nothing. Check that a CDN rule does not override it. |

A chat or inbox that built these policies around Mirror can drop them:

| Workaround | Replacement |
| --- | --- |
| Seeding `[]` or `{ items: [] }` with `updatedAt: 0` to hide a denied answer | `mirror.remove(key)`, or `cache.remove(key)` to delete the stored copy too; show `removed()` |
| A set of restored keys kept to find device copies again | `cache.remove(match)`; it covers staged and displayed copies |
| A denial counter or generation token compared before a write | `const since = cache.capture()` before the read, then `cache.save(key, { since })` |
| Waiting for pending writes before deleting a scope at sign-out | `cache.clear()` |
| Row dates and size accounting beside the projection | `createIndexedDBStorage({ name, maxAgeMs, maxEntries, maxBytes })` |

Encryption, a server-side session check and coordination between tabs remain in the application.

## Changes in 1.1.0-rc.5

Applications that build islands with `ket-view islands` need no source change: build again and deploy
the new files.

| Area | What changes | What to do |
| --- | --- | --- |
| [Client builds](/docs/cli-config/) | Code shared by browser entries moves to `ket-chunk-<hash>.mjs`, written beside the first output or in `chunks`. | Run `ket-view islands` again and ship the chunks with that module's assets. |
| Own esbuild scripts | Entries built outside `ket-view` do not share the chunks. | Optional: list them under `clients` in `ket.dev.json` and run `ket-view clients`. |
| Asset responses | `/_ket/asset`, `/_ket/view` and `/_ket/chunk` answer with brotli or gzip and `Vary: Accept-Encoding`. | Check that a proxy or CDN keeps `Vary` and does not compress the response twice. |
| Dialog islands | `load: 'idle'` is new. Without it an island still loads eagerly. | Add it to islands that the first paint does not need. |
| Lantern | `@faifoapp/lantern` shares the ketjs version. | Install the same version as `@faifoapp/ketjs` and delete the two `overrides` that Lantern 1.0.0-rc.6 needed. |

## Changes in 1.1.0-rc.4

These changes apply to every application that upgrades from an earlier version, including 0.9.0 and
the 1.0 and 1.1 release candidates. Run `ket check` first: it reports the composition errors.

| Area | What changes | What to do |
| --- | --- | --- |
| [PostgreSQL transactions](/docs/data/#transactions) | A transaction whose session ended, or that PostgreSQL rolled back because the body hid a failed statement, now rejects. It could report success before. | Let a failed statement end the transaction, or use a savepoint. Retry `E_COMMIT_UNKNOWN` only when the write is idempotent. |
| [Sequences on PostgreSQL](/docs/data/#document-numbers) | The first use after the upgrade changes `ket_sequence.next` from `integer` to `bigint`. | Run the upgrade with the database role that owns `ket_sequence`, or change the column beforehand. |
| Datetime [queries](/docs/data/#execute-reads-and-deletes) and [list filters](/docs/data/#declarative-list-search) | Datetime values in predicates use the deployment timezone when they have no offset, and an invalid one fails with `E_INVALID_DATETIME`. In a list filter a date alone means the whole local day: `lte` includes it and `gt` starts after it. `parseListState()` drops an invalid filter value with a warning, and compiling one fails with `E_LIST_FILTER`. | Check saved filters and reports that compare a datetime field with a date. Pass `{ timezone }` if you call `toSQL()` yourself. |
| [`ctx.db.group()`](/docs/data/#group-and-aggregate) | PostgreSQL returns integers and averages as numbers. SQLite returns booleans as `true` and `false` and JSON keys parsed. | Remove code that converted these values. |
| [Delete queries](/docs/data/#execute-reads-and-deletes) | `ctx.db.all()`, `one()` and `count()` refuse a delete with `E_NOT_A_READ`. An ordered, limited or offset delete fails with `E_DELETE_LIMIT` on SQLite and PostgreSQL. | Use `ctx.db.del()`. Read the ids first, then delete by id. |
| [SQLite transactions](/docs/data/#transactions) | A transaction takes the write lock when it starts, even if it only reads. | Keep long reads outside `ctx.tx`. |
| [Jobs](/docs/jobs/) | Decimal inputs accept exact text or a finite number, and refuse text with an exponent such as `'1e5'`. `retryNow` fails with `E_JOB_UNIQUE_KEY_HELD` while another live job holds the same key. | Send decimals in plain notation. Let the newer job finish or cancel it before you retry the old one. |
| [Module routes](/docs/http/#anonymous-routes) | Without `serve.sessions` or `serve.resolveIdentity`, a module route that omits `anonymous` answers `401`. It was public before. `serve.routes`, pages, assets and health probes are unaffected. | Add `anonymous: true` to each module route that is meant to be public. |
| [Function signatures](/docs/functions/#signatures) and [effects](/docs/functions/#declared-effects) | An unknown type such as `integer`, or a reference to a missing model, fails with `E_BAD_TYPE`. An unknown effect, such as a bare `write`, fails with `E_FN_EFFECT` or `E_JOB_EFFECT`. | Correct the names. A bare `write` never granted anything; name the model, as in `write:sale.Order`. |
| [CLI options](/docs/cli-config/) | A command refuses an unknown option, an option without its value, and a value given to a switch, such as `--dry-run=true`. `ket worker` and `ket call` refuse `--port`, which they ignored before. | Correct the scripts that call `ket`. |
| [`ket diff`](/docs/cli-config/#compare-manifests) and `ket types` | `ket diff` reports more breaking changes. Generated outputs are `T[]` for `many`, `T \| null` for `optional` and `null` for `none`. | Expect new findings in CI. Generate the types again and correct the callers the compiler reports. |
| [Streams](/docs/integrations/#resumable-streams) | The id of the first event of a batch is `3.0`, not `3`. An invalid cursor gets `400 E_STREAM_CURSOR`. A reader that stops reading is dropped after `streamTimeoutMs`. `flush()` and `end()` throw an earlier background write error. | Keep event ids as text. Await `end()` and treat its rejection as a failed stream. |
| [Rate limiting](/docs/http/#rate-limiting) | A policy whose `limit` or `windowMs` is `NaN` answers `500`. It limited nothing before. | Check the variables these values come from. |
| [S3 storage](/docs/integrations/#s3-compatible-storage) | A request without progress for 60 seconds fails. | Pass `timeoutMs` to `s3Storage()` if your storage needs longer. |
| [Service RPC](/docs/service-rpc/#operate-the-receiver) | `maxInFlight` no longer limits concurrent `authenticate` calls. | Limit expensive credential checks in the hook itself. |
| [View templates](/docs/rendering/#character-references) | An unknown character reference fails with `E_TEMPLATE_ENTITY`, and a tag, comment or quoted value that never ends fails with `E_TEMPLATE_SYNTAX`. | Write the character itself. Close the markup the error shows. |
| [Form controls](/docs/rendering/#form-controls) | A changed `value`, `checked` or `selected` binding replaces what the user entered. | Bind the state that follows the input, or leave the attribute static for a default. |
| [KTL templates](/docs/themes/#output-and-expressions) | Unclosed blocks, malformed filter chains and filter names such as `constructor` are refused. More addresses may start with `unsafe:`. Regions count toward the limit of 16 nested templates. | Render every theme once in staging and correct what it reports. |
| [Theme tokens](/docs/themes/#tokens-and-css-layers) | A value with an unbalanced bracket or a comment is refused, and a stored one is not rendered. | Correct stored values before deploying. |
| `loadTemplates` | A directory without a trailing slash reads that directory. It read the parent before. | Remove a workaround that named a subdirectory only for this. |
| [Static sites](/docs/view-static-sites/#configure-delivery) | Stylesheets in `public/assets/` are not linked automatically. | Add them to the page's `head.links`. |
| [PDF images](/docs/reports/) | A JPEG that is not grayscale, RGB or CMYK is refused. | Convert the image. |

## Changes in 1.0

Use this checklist when upgrading from 0.9.0 to any 1.x release.

| Area | What changes | What to do |
| --- | --- | --- |
| [Function effects](/docs/functions/#declared-effects) | An undeclared cross-module `read:` or `write:` effect now fails composition with `E_FN_EFFECT_NOT_DEPENDED`. Plain `ket check` and `ket check --strict` both fail. | Use `depends` for required modules and `optional` for soft integrations. Guard access to optional modules at runtime. |
| [Composition warnings](/docs/cli-config/#compose-and-inspect) | `CompositionWarning` now allows only `E_TOKEN_CONFLICT`. This narrows `Manifest.diagnostics`, `Diagnostics.warnings`, and the argument to `Diagnostics.warn()`. Strict mode fails on these token conflicts between unrelated modules. | Update code that matches other composition warning codes. Use an application-owned diagnostic type or collection for application warnings. |
| [Removed exports](#changes-in-0-6-0) | `registerFunctions`, `registerJobs`, and `_resetIdempotency` have been removed. | Delete their imports and calls. `compose()` binds function and job handlers to the manifest. Use a fresh test datastore for clean idempotency records. |
| [Removed type](/docs/api/#composition-and-application-model) | `TypeParse` is no longer exported from `@faifoapp/ketjs`. It described the return value of the internal field type parser. | Remove the import. Use the stable `ParsedType` to describe parsed field metadata. |
| [Public API compatibility](/docs/api/#compatibility-policy) | Public exports are stable by default. Mirror, island stores, form actions and edit sessions, and the agent capability descriptors carry `@experimental`. The [API snapshot workflow](https://github.com/faifoapp/ketjs#contributing) records published entry points, export names and declaration signatures. | Import from supported entry points and check the upgrade notes before changing minor versions if you use experimental APIs. |
| [Persisted formats](#persisted-format-contracts) | The contract records migration metadata, signed sessions, jobs, idempotency records and stream cursors from 0.9.0. The upgrade test exercises datastore reuse on SQLite and PostgreSQL. | Rehearse on a staging copy, keep the session signing secret and tenant binding, and use framework APIs to access these records. |
| [Support policy](/docs/support-policy/) | The stable 1.x line follows SemVer, with a documented migration path and at least one minor release for deprecations. The support matrix covers Node.js 24 and 26, Linux for production, macOS for development, PostgreSQL 17 to 19 and MySQL 8.4 and 9.7 LTS. The policy also defines when Node.js security fixes can raise the minimum patch version. | Check the runtime matrix and deprecation guidance before upgrading your application and deployment images. |
| [HTTP listener](/docs/deployment/#run-separate-roles) | `ket serve` binds to `127.0.0.1` by default. | Set `HOST=0.0.0.0` in containers or pods that must accept traffic from outside their network namespace. |
| [HTTP headers](/docs/deployment/#http-security-headers) and [CORS](/docs/http/#cross-origin-browser-access) | ketjs denies framing by default, sends HSTS for HTTPS, and applies a nonce-based CSP and `Cache-Control: no-store` to markup with ketjs-managed CSP. CORS is opt-in per route or HTTP binding group. | Add the nonce to application-authored scripts, configure a framing policy where necessary, list trusted TLS proxies if ketjs handles HSTS behind them, and declare the origins allowed on each cross-origin route. |
| [Liveness and readiness](/docs/deployment/#health-and-graceful-shutdown) | `/_ket/health/live` checks whether the process answers HTTP. `/_ket/health/ready` checks boot and readiness and returns 503 when a readiness check fails or shutdown begins. | Point platform probes at the matching endpoint and configure a readiness check if the deployment needs to verify a shared dependency. |
| [Framework diagnostics](/docs/http/#framework-diagnostics) | `/_ket/agent` and `/_ket/manifest` require `KET_DEV=1` and return 404 in production. Production `/_ket/health` returns only `{ "ok": true }`. | Use `ket agent` and `ket manifest` for inspection and switch platform probes to the live and ready endpoints. Remove dependencies on the old production health response fields. |
| [Lifecycle tracing](/docs/logging/#lifecycle-tracing) | Node.js diagnostics channels cover requests, functions, queries and job attempts. Queue schema setup adds nullable `ket_job.traceparent` on SQLite and PostgreSQL and preserves existing rows. Workers restore the stored W3C trace context across attempts. | Review the queue schema change before deploying HTTP and worker roles together. Subscribe to the lifecycle channels if your application collects traces. |
| [Queue and idempotency schema setup](/docs/migrations/#adapter-contract) | SQLite and PostgreSQL reuse completed setup across transactions for the same opened datastore. | Custom adapters can opt in by implementing `databaseIdentity` and `afterCommit` according to the adapter contract. |
| [SMTP transport](/docs/integrations/#smtp-transport) | The core package adds `smtpTransport()` at `@faifoapp/ketjs/smtp`. | To use SMTP, return this transport from `serve.openTransport`. Existing providers can stay in place. |
| [Scaffolded containers](/docs/deployment/#containerize-a-scaffolded-application) | Both `ket new` starters generate a multi-stage `Dockerfile` and `.dockerignore`. The image runs as a non-root user and checks `/_ket/health/ready`. | Commit the npm lockfile before building and follow the deployment guide for persistent data and worker configuration. |
| [Prerelease publishing](/docs/releasing/#publish) | The release workflow publishes coordinated SemVer prereleases to npm's `next` tag and preserves `latest` for stable releases. | Install the same exact version of every framework package you use. |

## Changes in 0.9.0

| Area | What changes | What to do |
| --- | --- | --- |
| Development command | New projects use `ket dev --source` with project-local TypeScript and `tsx`. The artifact watcher remains available through `ket dev`. | Existing projects can opt into source development by updating their dev script. |
| Browser islands | `ket.dev.json` declares entries and browser-only source paths. View Tools builds all entries in one graph with shared chunks, and ketjs remounts changed browser-only islands. | Keep shared rendering sources outside `browserOnly`. Use `ket-view islands` to emit production bundles and chunks and deploy them with the server. Move other browser bundles into `clients` so they share chunks, and mark dialog islands `load: 'idle'`. |
| Runtime startup | The HTTP and worker CLI commands reuse the selected workspace manifest. | Upgrade the server and worker packages together using normal deployment procedures. |

See [Development islands](/ketjs/quick-start/#development-islands) for configuration and build commands.

## Changes in 0.8.2

| Area | What changes | What to do |
| --- | --- | --- |
| Node.js | The range is `^24.22.3 \|\| >=26.13.1`, including projects scaffolded by `ket new` and `create-view`. | Update Node.js in development, CI and production. For existing projects, mirror the range in your own manifest to surface incompatible runtimes. |
| Catalogue translation | Static sites and islands can import `@faifoapp/ketjs-view/i18n` with their own message catalogues. | Use the subpath for new browser-safe translation code. Existing server code can continue calling `translator(manifest, locale)`. |
| WebSockets | An open connection applies its byte limit separately to each message. | Keep the configured per-message limits and deploy the updated server. |
| OpenAPI | A handwritten route can declare multipart media and a request byte limit in its body contract. | When documenting uploads, regenerate OpenAPI after declaring the media type and limit that the route enforces. |

## Changes in 0.8.1

This patch raises the supported Node.js floor to releases that carry the current Node.js security
fixes. Application code and data schemas are unchanged.

| Area | What changes | What to do |
| --- | --- | --- |
| Node.js | Every package declares `engines.node` `^24.22.1 \|\| >=26.12.1`. Node.js 25, whose support ended on 2026-06-01, is no longer admitted, and neither are 24.x releases before 24.22.1 or 26.x releases before 26.12.1. | Run 24.22.1 or later on 24.x, or 26.12.1 or later, in development, CI and production images. npm warns about an unsupported Node.js version and refuses it with `engine-strict`. |
| New projects | `create-view` writes the same `engines.node` into a new project. | Raise the floor in projects created earlier if they should refuse unpatched runtimes. |

<span id="changes-after-0-6-0"></span>

## Changes in 0.6.1

This patch changes one HTTP status and how text-only elements hydrate. Application data schemas are
unchanged.

| Area | What changes | What to do |
| --- | --- | --- |
| `/_ket/fn` | A `KetError` with code `conflict` or `E_CONFLICT` answers HTTP `409` instead of `400`. The body and the transaction rollback are unchanged; other domain codes still answer `400` unless an HTTP binding maps them. | Treat `409` as a state conflict: keep the editable draft and let the user reload or resolve it. |
| Hydration | SSR writes no markers inside `<noscript>`, and hydration builds the content of `<title>`, `<textarea>`, `<style>`, `<script>` and `<noscript>` instead of walking it. An island with a `<noscript>` notice or a `<textarea>` hole no longer fails hydration and renders again on the client. | Nothing. Deploy the server and client bundles together, as for every view upgrade. |

<span id="changes-in-the-next-release"></span>

## Changes in 0.6.0

Most of these changes turn a default that failed open, or a declaration that composed and then
misbehaved, into a refusal. Upgrade a staging copy first and review the diagnostics printed by `ket check`.

| Area | What changes | What to do |
| --- | --- | --- |
| Company scope | Company scoping is opt-in: a deployment sets `companies: true`, and `compose()` takes the same option. Without it every model is shared and may omit `scope`, a `company` or `company+branch` model fails composition (`E_COMPANIES_DISABLED`), and requests, sessions, sequences, job keys and replay keys carry no company; `KET_COMPANY` and `X-Ket-Company` are ignored. Sessions and gateway identities require a company by default only with `companies: true`. | Add `companies: true` to every deployment and direct `compose()` call that composes a company-scoped model. A deployment with only shared models that counted sequences or job unique keys under the implicit `default` company keeps them by setting `companies: true`. |
| Development identity | Only `KET_DEV=1` takes the company from `X-Ket-Company` and allows every function. Without it, a deployment with no authentication resolves only the `KET_COMPANY` company and serves only anonymous functions. | Set `KET_DEV=1` for local work; `ket dev` and the test harness do. Production gets sessions or a resolver. |
| Signing in | Sessions or `resolveIdentity` without `serve.permissions` refuse to boot (`E_PERMISSIONS_REQUIRED`). Outside `KET_DEV=1`, sessions need `KET_SECRET` or `sessions.secret` (`E_SESSION_SECRET_REQUIRED`) and the cookie is always `Secure`. A changed security version destroys the session. | Write `permissions`, returning `null` where every function is intended. Set a stable secret. |
| `/_ket/fn` | A session call must be same-origin JSON (`E_HTTP_CSRF`, `E_HTTP_CONTENT_TYPE`). A function with an identity `bind` is served only by its binding (`E_FUNCTION_BOUND`). A call returns `{ ok, value, dryRun }`; the write log comes only from `dryRun: true`, which also discards enqueued jobs. Outside `KET_DEV`, error bodies have no hint or source location. | Send `content-type: application/json` from the page origin. Read `value`, not `writes`. |
| Write log | `WriteRecord` gains `op: 'delete'` and `{ op: 'enqueue', job }`, so TypeScript no longer lets code read `model` from any record. | Narrow on `op` first: `write.op === 'enqueue' ? write.job : write.model`. |
| Responses | `text()`, `bytes()` and `streamed()` refuse markup types, including XML, and every response carries `X-Content-Type-Options: nosniff`. | Return HTML with `page()` or `fragment()`, or trusted markup such as an XML sitemap with `raw()`. |
| Function effects | 0.6.0 introduced `optional` and warned when a function named a model outside its own module, its transitive `depends`, and its `optional` modules. Jobs and `enqueue` effects already failed composition. See [Changes in 1.0](#changes-in-1-0) for current enforcement. | Add the module to `depends` or `optional`, or fix the name. |
| Composition checks | Refused: a scoped model declaring `companyId` or `branchId` (`E_SCOPE_FIELD_RESERVED`), a field that is not a plain identifier (`E_FIELD_NAME`), a malformed function name (`E_FUNCTION_NAME`), a menu cycle (`E_MENU_CYCLE`), two deployments with one name (`E_DEPLOYMENT_DUPLICATE`), an unreadable `compatible` range (`E_MODULE_COMPATIBILITY_RANGE`). `compatible` now reads caret and tilde ranges as npm does, so `^1.5.0` no longer accepts `1.2.0`. | Fix the declaration the error names. |
| Theme views | A view cannot expose a sensitive field (`E_VIEW_SENSITIVE_FIELD`) or a model outside `depends` (`E_VIEW_NOT_DEPENDED`). A view over another module's model is widened only by fields its own module contributed to that model. | Remove the field from the view or depend on its module. |
| Data values | `datetime` accepts a `Date` or ISO-8601 text; date-time text without an offset is wall-clock time in `KET_TIMEZONE` (default `UTC`), not the server zone, and a date alone stays UTC midnight. `int` must be decimal digits within the safe-integer range. Direct `ctx.db` writes refuse impossible dates. A comparison operator or sort direction outside the fixed set throws `E_INVALID_OPERATOR` or `E_INVALID_ORDER`. | Set `KET_TIMEZONE` and send ISO instants. Check imports that wrote free-form dates. |
| Rendering | A bound URL attribute with `javascript:`, `vbscript:` or a non-media `data:` URL renders as `unsafe:…`. Binding `srcdoc` or a string inline handler is refused. The KTL `json` filter escapes `<`, `>`, `&`, U+2028 and U+2029. A hole inside `<style>` or `<script>` has no hydration markers. | Bind handlers as functions with `on:click`. Pass trusted CSS or script through `trustedMarkup()`. |
| Company references | A write to a company-scoped model, a dry run included, is refused with `E_CROSS_COMPANY_REFERENCE` when a `ref:` field points at a row of another company. An operation that declares `crossCompany: true` may link companies. | Fix code that links companies by mistake; declare `crossCompany: true` where linking legal entities is intended. |
| Shared datastores | Deployments sharing one database migrate to the union of their recorded schemas instead of dropping each other's tables; a model scoped differently by two deployments is refused (`E_DATASTORE_SCOPE_CLASH`). | Migrate the deployment with the most models first so the union starts complete. |
| Jobs | A job `uniqueKey` is unique per company. The migration creates the new index before dropping the old one. | None; check that no code relied on a key shared across companies. |
| Ordering and digests | Names are compared with the `en` collation, so module order and permission digests no longer depend on `LANG`. Under an unset, `C` or `POSIX` locale nothing changes. | Re-record a permission digest computed under another locale. |
| Labels and categories | A permission bundle or role template needs only an `en` label; other locales are optional. A module without a category is `Other`, a theme `Theme`. | Give a category explicitly if the old default was shown. |
| Tokens | Two unrelated modules giving one token different values are reported as `E_TOKEN_CONFLICT`. | Make one depend on the other, or agree on the value. |
| Upgrade diff | `diffManifests` reports permission widening as `risky`: a function made anonymous, moved to HTTP or agents, given wider effects, and wider bundles or role templates. | Review new risky findings in the upgrade gate. |
| Storage | `namespacedStorage` refuses a namespace containing `/` (`E_STORAGE_NAMESPACE`). | Use one segment per tenant. |
| Shutdown | `close()` ends event streams and drops connections still busy after `serve.shutdownGraceMs` (10 seconds by default). | Set it below the platform's kill timeout. |
| Handlers | Function and job handlers belong to the manifest that composed them. `registerFunctions` and `registerJobs` were deprecated in 0.6.0. | Remove the calls. `compose()` binds the handlers. |
| Signals | A flush runs every scheduled effect even when one throws, then rethrows that error or an `AggregateError`. More than 100 runs in one flush report a signal cycle. | Fix an effect that writes a signal it reads. |
| Manifest and scaffold | `manifest.ket` is the real framework version. `ket new` pins the exact version and installs one `ketjs-view`. `_resetIdempotency` was deprecated in 0.6.0. | Remove calls to `_resetIdempotency`. |

## Preflight

From the application built with the candidate framework:

```bash
# Run from: /path/to/example-app
ket check --workspace dist/ket.workspace.js
ket schema verify --deployment backoffice --workspace dist/ket.workspace.js
ket migrate --deployment backoffice --workspace dist/ket.workspace.js

# Tenant fleets
ket schema verify --deployment erp --all --workspace dist/ket.workspace.js
ket migrate --deployment erp --all --dry-run --workspace dist/ket.workspace.js
```

`schema verify` is read-only and checks the physical catalog as well as `ket_migration`. This matters for
databases migrated by older framework versions: a marker can claim that a field is required even when the
physical column is still nullable. A schema diff alone cannot discover that legacy drift.
For tenant fleets, implement the non-mutating `serve.tenants.exists(key, config)` hook before running the
preflight; verification refuses to call a potentially creating adapter factory without it.

Back up the datastore before DDL. Apply required-column backfills and other manual transitions in an
application-owned transaction, then use `confirmManualMigration()` to verify and record the result. Do not
edit the migration marker directly. The schema planner is deliberately data-independent, so adding a
required column to a table already present in the marker requires this manual path even when that table is
currently empty. Model fields do not carry SQL defaults that could make the transition automatic.

## Persisted format contracts

ketjs 1.0 preserves the existing identifiers and encodings from 0.9.0 and adds nullable job trace
context on SQLite and PostgreSQL.
When a future release changes a persisted format, it must still read the existing data or migrate it
explicitly. Use the supported runtime and migration APIs to work with these records.

| Store | Table and columns | Persisted values |
| --- | --- | --- |
| Applied schema | `ket_migration` with `id`, `schema`, `applied_at` | The single row has `id = 1`. `schema` is JSON text with `version` and `tables` for the whole datastore. |
| Per-deployment schema | `ket_migration_deployment` with `deployment`, `schema`, `applied_at` | Each `deployment` records its own schema in the same JSON format. |
| Session | `ket_session` with `id`, `tenant`, `user_id`, `companies`, `company`, `branch`, `branches`, `security_version`, `revision`, `created_at`, `expires_at` | Company and branch memberships use JSON arrays of string identifiers. `branches` can be null for unrestricted branches. Timestamps are Unix milliseconds. |
| Durable job | `ket_job` with `id`, `job`, `queue`, `args`, `state`, `priority`, `attempt`, `max_attempts`, `scheduled_at`, `attempted_at`, `completed_at`, `worker_id`, `lease_until`, `actor`, `traceparent`, `company_id`, `companies`, `branch`, `branches`, `unique_key`, `errors`, `inserted_at`, `updated_at` | `job` is the qualified job name. `args` is a JSON object and the source of the `payload` alias. `traceparent` is W3C version `00` text or SQL `NULL`. Existing rows and scheduled jobs can have `NULL`. `companies` and `branches` are nullable JSON arrays. `errors` is a JSON array of `{ at, attempt, message }` objects. |
| Idempotency | `ket_idem` with `key`, `fn`, `state`, `result`, `digest`, `created_at` | `key` is `v2:` followed by the SHA-256 hex digest of the canonical request identity, including the qualified function name, key, namespace, actor, and scope. `digest` identifies the request arguments. A `done` row stores the JSON call result for replay. |
| Stream batch | `ket_stream` with `topic`, `seq`, `chunks`, `ended`, `summary`, `created_at` | `(topic, seq)` identifies a batch, `seq` starts at zero, and `chunks` is a JSON array. An end row has `ended = 1` and contains the optional JSON summary. |

The `ket_session` cookie value is `<id>.<signature>`. `id` is a base64url-encoded 32-byte session ID and
`signature` is the base64url-encoded HMAC-SHA256 of that ID with the session signing secret. Keep the
same signing secret and tenant binding for sessions that need to survive an upgrade.

A stream resume position is a topic and an integer next-batch cursor. Save `since().nextSeq` and pass
it as `fromSeq` with the same topic. A returned chunk sequence is the batch sequence plus its zero-based
position divided by 1,000. Resuming after the end still returns the completion status and summary.
See [Resumable streams](/docs/integrations/#resumable-streams).

The framework upgrade test generates a fresh datastore with the npm-published 0.9.0 packages,
then uses the current build to migrate it, read its signed session, replay a stored idempotency
result, drain pending jobs, and resume a stream from its saved cursor.

```bash
# Run from: /path/to/ketjs
npm run test:one -- test/persisted-upgrade.test.ts
```

Set `KET_TEST_PG` to a test PostgreSQL connection with permission to create databases to exercise
both adapters. The test provisions and removes its scratch database.

## Query compatibility

Review queries whose observable result depends on any of these contracts:

- Generated ascending order places nulls last; descending order places nulls first on SQLite and
  PostgreSQL. Audit nullable sorts combined with `LIMIT`, `OFFSET`, or cursor pagination.
- Decimal `avg` requires both a finite `scale` and `rounding: 'half-away-from-zero'`. Use `sum` and `count`
  and divide in the domain when another rounding policy is required.
- Column handles are opaque values from `table()` or `ctx.table()`. Replace hand-built or persisted
  `{ model, name }`/`{ model, name, base }` objects with handles resolved from the current manifest.

Run the same boundary fixtures against SQLite and PostgreSQL when the deployment supports both adapters.
Include nulls, equivalent decimal spellings, values beyond JavaScript's safe integer range, grouping,
aggregates, and pagination boundaries.

## Tenant session compatibility

Shared session stores bind every session to its tenant key. Legacy unbound rows fail closed and users must
sign in again. Keep the session signing secret, cookie policy, anonymous scope, tenant binding, and backing
store identity stable when a pooled tenant adapter is evicted and recreated; ketjs rejects policy drift
rather than silently changing authentication behavior.

`AdapterPool.close()` is terminal and idempotent. Create a new pool after shutdown; queued, concurrent,
or later acquisitions are rejected so no adapter can escape the deployment lifecycle.

## Rollout

1. Verify every physical datastore and review every reported difference.
2. Apply and confirm manual migrations before starting the new application code.
3. Run adapter-specific integration tests and nullable ordering regressions.
4. Start application processes with `KET_MIGRATE=0` when migrations are managed by the deployment step.
5. Monitor authentication failures, schema-verification output, and paginated list boundaries during the
   rollout.
