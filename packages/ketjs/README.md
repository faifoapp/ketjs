# KetJS

KetJS is a module-composable, SSR-first full-stack framework for Node.js. It provides models,
migrations, typed functions, jobs, themes, fragment navigation, and persistent islands without a
required application-server dependency.

> **This is a release candidate for 1.2.0**, published under the `next` tag.
> Stable 1.x releases follow Semantic Versioning. Install the same exact version of every framework package,
> and review the [upgrade guide](https://ketjs.dev/docs/upgrading/) before upgrading a deployment.

Fragment navigation preserves a requested URL anchor when Fetch returns the same destination
without its fragment. History, anchor focus and `ket:navigation-complete` use that complete URL.
Redirected or changed destinations keep their own URL and never inherit the original record anchor.

## Requirements

- Node.js 24.24.0 or later on 24.x, or 26.15.0 or later
- npm

## Model migrations

Set `migration: { mode: 'artifact', dialect, directory }` on a deployment to generate and commit SQL
offline without loading a database driver with `ket migrate generate`. Run `ket migrate apply` before
HTTP, worker or provisioning access. The CLI records a verified history on each SQLite or PostgreSQL
database, including each tenant. PostgreSQL artifact connections must have `public` as their only
effective application schema. On both dialects, model columns must be writable and the catalog must
match the model's primary key and named index semantics.
Deployments without this setting keep legacy migration. See [Migrations and adapters](../docs/content/docs/migrations.md#committed-sql-artifacts).

## Create an application

```bash
# Run from: /path/to/projects
npx -y @faifoapp/ketjs@next new notes
cd notes
npm install
npm run dev
```

The generated project uses SQLite by default, contains a real module and integration test, and runs
at `http://127.0.0.1:3000`.

Both starters include a `Dockerfile` and `.dockerignore`. Build one image for the HTTP and worker
roles using the [container deployment recipe](../docs/content/docs/deployment.md#containerize-a-scaffolded-application).

`npm run dev` uses `ket dev --source` with incremental TypeScript checks. Add
`ket.dev.json` to declare browser island and client source entries. KetJS builds them in one graph,
with code they share in hashed chunks, and refreshes mounted islands for changes scoped to
`browserOnly` paths. Declare a browser behavior under `clients` using its registered name.
A behavior edit reloads only tabs that have mounted or are loading it. Other tabs use the new
URL on their next mount.

A [page routing](../docs/content/docs/view-router.md) behavior can use `defineRouter({ outlet, routes })`
from `@faifoapp/ketjs-view` or call `attachRouter(navigation, options)` inside an existing behavior.
The shell sends matching URLs, including those of GET forms, to the router and uses its fragment
transport when the router declines. Several behaviors may each register a router; they are asked in
declaration order. An address the router declares as a download is left to the browser.
Back or Forward pressed before the shell has started opens the page the address names.
With a router attached, Back and Forward cancel pending fragment requests. Returning to the
page still on screen keeps the mounted view and its draft. If a fragment request interrupted
the local loader, that loader restarts when the reader returns or a guard refuses the departure. The shell commits a
fragment URL when it replaces the slots, before waiting for browser behaviors. Without a router,
links that only add or remove an empty `#` continue to use fragment navigation and save the scroll position.

Assets, the view runtime and chunks are sent with brotli or gzip compression. A module asset
inherits immutable caching only when the requested version matches its own content hash.
The server checks known chunk directories directly between full scans. In-place builds retain
the current and previous distinct sets of chunks. Keep older chunks separately if needed for rollback.
Use this mode on a trusted development network.

Application names use lowercase letters, digits, and underscores and must start with a letter.
The default starter uses a fixed import alias, so names such as `json` and `public` work. Use
`--dir ./my-app` when the filesystem directory should have a different name.

Keep `@next` when scaffolding inside another project so npm does not reuse an older locally
installed KetJS CLI. Use an exact tag such as `@0.1.3` for reproducible generation.

## Create an authenticated application

The current coordinated release includes the auth starter. Keep the CLI and runtime on the same release:

```bash
# Run from: /path/to/projects
npx @faifoapp/ketjs@next new notes --auth=session
cd notes
npm install
npm run user:add
npm run dev
```

`user:add` reads a login and hidden password; automated input goes through stdin, not argv.
The generated app owns the auth models and native `/auth/login`, `/auth/logout` and `/auth/me`
routes. Credentials and provisioning functions are internal, and the protected sample API filters
notes by their actor. No KetSuite dependency is installed. See the generated README and
[Authentication starter](../docs/content/docs/auth-starter.md).

Company scope is opt-in: a deployment sets `companies: true` when it has company-scoped models.
Without it there is one global scope, models may omit `scope`, and sessions carry no company. With it,
sessions require a company by default, and the explicit opt-in `serve.sessions.requireCompany: false`
separates authentication from company scope. An identity without company scope still cannot read or
write company-scoped data.
An explicit permission resolver remains required for role-based authorization; `[]` grants no
protected operations, while `null` disables restriction. Gateway identities use the same policy
when configured with those session options and otherwise require a company only with `companies: true`.

`hashPassword()` and `verifyPassword()` are server-only, dependency-free primitives for new
application-owned identity modules. They preserve the input's Unicode representation, enforce
1–1024 UTF-8 bytes and encode the current scrypt profile (N=32768, r=8, p=3), a 16-byte salt and a
32-byte key. Verification reads the encoded parameters and accepts only the bounded profiles
(32768, 8, 3), (65536, 8, 2) and (131072, 8, 1). Keep accepted profiles when changing the hashing
default so existing hashes remain usable. Unsupported or malformed parameters are refused before
expensive work. The starter applies a 15-character minimum. These additions do not replace
KetSuite's existing credential helpers or stored hashes. The profile is one of the
[OWASP scrypt configurations](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt).
Pass `null` to `verifyPassword` for an unknown account: it performs the current hashing work and
returns false rather than taking a fast missing-account path.

`isSameOriginRequest(url, req)` compares the HTTP(S) origin's host and port to the request host,
including when an edge terminates TLS. Without an Origin header it requires `Sec-Fetch-Site:
same-origin`; `{ allowMissingOrigin: true }` also permits a non-browser request without either
header, as used by the native login/logout routes. Cookie-bound HTTP operations keep the strict
default. A reverse proxy must preserve the external Host header and enforce accepted hosts.

`createClientAddressResolver({ trustedProxies })` returns a request-to-IP resolver. By default it
uses the socket peer and ignores forwarding headers. With explicitly trusted proxy IP addresses,
it walks `X-Forwarded-For` from the nearest hop until the first untrusted address; malformed chains
fall back to the socket. The starter reads the comma-separated `KET_AUTH_TRUSTED_PROXIES` variable
at workspace load. Configure the actual proxy IPs before using its per-client login limiter behind
an ingress; otherwise all clients behind that ingress share a peer rate window. IP ranges, hostnames
and wildcard trust are not accepted. The edge must append or replace forwarding headers and the
application listener must be reachable only through that edge. See the generated deployment guide.

When updating a deployment with an existing datastore, follow the
[persisted format contracts](https://ketjs.dev/docs/upgrading/#persisted-format-contracts).

## Install in an existing project

```bash
# Run from: notes
npm install @faifoapp/ketjs@next
```

```ts
// File: notes/ket.workspace.ts
import { defineDeployment, defineModule, defineWorkspace } from '@faifoapp/ketjs'
```

## Start a deployment

`ket serve` and `ket worker` each reuse the selected deployment's manifest from workspace
validation when starting their runtime. Workspace validation still covers every deployment in
the declared workspace, including configured job queues.

Function and job effects are limited to the declaring module, its transitive `depends`, and its
declared `optional` modules. `ket check` fails on composition errors. Use `ket check --strict`
to fail on token conflict warnings too. `compose()` binds function and job handlers to the manifest.

`ket serve` listens on `127.0.0.1` by default. Set `HOST=0.0.0.0` to listen on all IPv4 interfaces.
The server returned by `await createKetServer(...)` accepts `listen(port, host)`. The optional
`host` is passed to Node. Pass `0` as the port to let Node select an ephemeral port.

HTTP deployments serve `GET` and `HEAD` at `/_ket/health/live` and `/_ket/health/ready`.
Readiness succeeds after boot and returns 503 during shutdown while HTTP can still respond.
Configure `serve.readiness` for a time-bounded datastore check. See the
[deployment guide](https://ketjs.dev/docs/deployment/#health-and-graceful-shutdown).
`/_ket/health` returns only `{ "ok": true }` in production. Set `KET_DEV=1` in development to
include health diagnostics and enable `/_ket/agent` and `/_ket/manifest`. The `ket agent` and
`ket manifest` CLI commands read the workspace directly.

KetJS supplies default frame protection and an HTTPS-only HSTS header. Its markup CSP uses a
new nonce for each response, including island bootstraps. Use `cspNonce(req)` for trusted
application scripts and configure `serve.securityHeaders` for TLS termination or directive
overrides. CORS is opt-in on individual routes and `httpRoutes()` bindings. See the
[deployment guide](https://ketjs.dev/docs/deployment/#http-security-headers) and
[HTTP guide](https://ketjs.dev/docs/http/#cross-origin-browser-access) for policies and upgrade steps.

The built-in adapters prepare queue and idempotency tables on first use for each open
database connection or pool. Transactions reuse that setup after it commits, while jobs
and idempotency records still use the connection of the transaction that writes them.

Node diagnostics channels expose the lifecycles of HTTP requests, functions, context database
queries and job attempts. Incoming W3C trace context follows function calls into durable jobs
and is restored by the worker. See the [logging guide](https://ketjs.dev/docs/logging/#lifecycle-tracing)
for the event contract and an OpenTelemetry attachment.

For outbound email, use `smtpTransport()` from `@faifoapp/ketjs/smtp` in `serve.openTransport`.
It supports STARTTLS and implicit TLS without adding dependencies. See the
[SMTP transport guide](../docs/content/docs/integrations.md#smtp-transport) for configuration and receipts.

## Immutable browser assets

Use `buildAssetRelease` after the production client build and set `serve.assetDelivery` to
the resulting version, directory and public base. The deployment can retain earlier versions
for open tabs and rollback. See the [asset contract](../docs/content/docs/modules.md#immutable-browser-assets)
for the manifest, supported dependency graph and optional build-time S3 or R2 upload. The default
asset paths stay under `/_ket/asset/` when this option is absent, versioned by content. In server code,
`ctx.assetUrl('<module>/<file>')` returns the cacheable URL of a file in either mode.

## Service RPC (Experiment)

Service RPC is off unless a deployment explicitly publishes operations and configures service
authentication and authorization. It uses the same function validator, projection, and transactional
receipts as the runtime. Use `serviceRpcContracts`, `serviceRpcContractSource`, and the server-side
`createServiceRpcClient` as described in the [Service RPC guide](../docs/content/docs/service-rpc.md).
Queries cannot use write capabilities, including sequences. Functions with HTTP identity-bound
inputs cannot be published over RPC. Command receipts follow the versioned operation, not the
private function name, and store the projected response returned to the caller.
For Connect or native gRPC, explicitly install the optional peers and use the Node-only
`@faifoapp/ketjs/service-rpc-connect` entry on a separate listener. Bind generated descriptors
from an authored, versioned `.proto` to published operations by field number. The listener uses
the booted deployment's existing dispatcher, so grants and command receipts are shared with HTTP/JSON.
The experimental APIs and wire format are not stable.

## Generate API contracts

`ket openapi --deployment NAME --out openapi/NAME.json` generates an OpenAPI 3.1 document from the compiled
workspace without starting a server or database. Use `--profile` when the contract profile differs from the
deployment name and `--options FILE` for JSON metadata and security definitions. See the
[HTTP contracts and OpenAPI guide](https://ketjs.dev/docs/openapi/#generating-openapi) for protected operations.

Documentation and source: [github.com/faifoapp/ketjs](https://github.com/faifoapp/ketjs)

The `agentTools`, `agentDescriptor`, and `compositionSchema` exports are experimental. See the
[compatibility policy](../docs/content/docs/api.md#compatibility-policy) for upgrade expectations.

## Transactional form actions

`defineFormAction` and `FormActionInput` are experimental. They may change in a minor release.

`defineFormAction(contract, { effects, handler })` declares an ordinary permission- and scope-checked
function. It validates shared nested values, requires an idempotency key, and commits database writes
and the accepted receipt in one transaction. Returned invalid/conflict outcomes unwind earlier writes.
All outcomes retain the declared output boundary. Notifications reach root listeners after commit,
are discarded on rollback, and are not repeated when a receipt is replayed.
The domain handler must check and advance the aggregate revision using the supplied transaction
context; all writers must participate. External effects need staging or an outbox.

`transactional: true` is the underlying opt-in function contract and requires `idempotent: true` and a
real execution with a key. Existing functions keep their execution semantics. Read the
[Transactional form actions](../docs/content/docs/form-actions.md) for native routes and a complete
revision-guarded save example. Shared schemas and keyed rows are covered by
[Form validation](../docs/content/docs/form-validation.md); browser sessions and retry behavior are
covered by [Forms and edit sessions](../docs/content/docs/view-forms.md).

## PDF table layout

The `@faifoapp/ketjs/pdf` renderer wraps table cells using embedded font metrics,
keeps ordinary rows together when possible and repeats wrapped column headings
within page bounds. Long identifiers and oversized rows preserve their text while
continuing across lines/pages. See [Reports and PDF](../docs/content/docs/reports.md)
for the supported markup and renderer limits.
