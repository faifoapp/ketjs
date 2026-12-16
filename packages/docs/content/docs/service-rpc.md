---
title: 'Service RPC (Experiment)'
description: Opt in to authenticated unary HTTP/JSON, Connect, or native gRPC between KetJS deployments.
group: Request execution
order: 8
---

**Experiment.** Service RPC is off unless the receiving deployment opts in. The API and wire
format may change without a compatibility period. It does not change native routes, forms,
HTTP function bindings, the browser function endpoint, or the outbound email transport.

## Publish a versioned operation

The receiver decides which functions another service may call. Each binding names the published
operation, version, kind, and qualified function. Inputs and projected outputs come from the
composed function manifest. A query must not write or enqueue. A command must declare both
`transactional: true` and `idempotent: true`. Every function must declare `returns`. All
return modes except `none` also need a non-empty `output` field set. Provisioning and
cross-company functions are not bindable.

```ts
// File: apps/inventory/ket.workspace.ts
import { defineDeployment } from '@faifoapp/ketjs'
import { inventory } from './modules/inventory.ts'
import { authorizeInventoryCall, verifyServiceCredential } from './service-auth.ts'

export const receiver = defineDeployment({
  name: 'inventory',
  modules: [inventory],
  headless: true,
  companies: true,
  serviceRpc: {
    experiment: true,
    operations: [
      { name: 'items.list', version: 1, kind: 'query', fn: 'inventory.list' },
      { name: 'items.create', version: 1, kind: 'command', fn: 'inventory.create' },
    ],
    authenticate: verifyServiceCredential,
    authorize: authorizeInventoryCall,
  },
})
```

`authenticate(credential, signal)` verifies the bearer credential and returns a stable service
identity or `null`. The receiver can use an existing identity provider or a deployment-owned
credential store. `authorize(identity, operation, signal)` returns an explicit grant or `null`.
A grant names one tenant and one company when those scopes are enabled, plus an `allow` list of
qualified function keys. Use `null` for tenant on a single-datastore deployment and `null` for
company on a company-off deployment. An optional branch narrows a company grant to one branch.
Without it the grant covers the company's branches. A fleet grant must name a key present in
`serve.tenants.list()`. There is no default tenant, company, identity, or broad grant. Route headers,
cookies, and JSON data cannot set any of these values. The dispatcher checks the grant before leasing
a datastore and still passes the explicit allow-list to `callFn`.

Author operation names in lowercase and use positive integer versions. Composition and `ket check`
refuse duplicate name/version pairs, missing functions, unsupported kinds and unprojected returns.
They also refuse a function if any composed HTTP binding supplies one of its inputs from the
verified actor, company, or branch. Give RPC its own function and read identity from `ctx.actor`
and `ctx.scope` instead of accepting it as input.
Keep an operation's name/version tied to its contract. Use a new version when you intentionally change
that contract and need old and new callers to coexist. A binding can publish an `internal` function
on the authenticated Service RPC surface without making it available at `/_ket/fn`.

Queries are read-only in the function context, including inside `ctx.tx`. They cannot change models,
enqueue jobs, advance sequences, publish notifications, or open stream writers. This checks KetJS
capabilities, not arbitrary side effects in deployment-owned JavaScript. Use a command for durable
changes.

## Generate caller types

Generate the type from the compiled receiver workspace at build time. The generated file imports
nothing from KetJS or the receiver's modules. Share the generated type, not the receiver deployment
or its credentials.

```ts
// File: apps/inventory/tools/export-service-rpc.ts
import { writeFile } from 'node:fs/promises'
import { composeWorkspace, serviceRpcContracts, serviceRpcContractSource } from '@faifoapp/ketjs'
import { receiver } from '../ket.workspace.ts'

const workspace = composeWorkspace([receiver])
const contracts = serviceRpcContracts(receiver, workspace.deployments[receiver.name]!)
await writeFile('contracts/inventory-rpc.ts', serviceRpcContractSource(contracts))
```

Use `createServiceRpcClient` on the server. Map names to trusted bare HTTPS origins when you
construct the client. The call does not accept an origin, path override, or credential from the user.
The client does not follow redirects or retry commands. An explicit `allowInsecureHttp: true` is
available for loopback or networks protected outside the application.

```ts
// File: apps/orders/src/inventory-client.ts
import { createServiceRpcClient } from '@faifoapp/ketjs'
import type { ServiceRpcOperations } from '../contracts/inventory-rpc.ts'

const inventory = createServiceRpcClient<ServiceRpcOperations>({
  inventory: {
    url: 'https://inventory.internal.example',
    credential: () => process.env.INVENTORY_SERVICE_CREDENTIAL!,
    timeoutMs: 5000,
  },
})

export async function listInventory(signal: AbortSignal) {
  return inventory.call('inventory', 'items.list/v1', {}, { signal })
}
```

## HTTP/JSON wire contract

Send a `POST` to `/_ket/service-rpc/{name}/v{version}` with a JSON object, `Content-Type:
application/json` and `Authorization: Bearer <credential>`. The receiver accepts UTF-8 without
compression, does not use cookies or send CORS grants, and rejects unexpected input fields. Use
strings for exact decimals, safe JS integers for `int`, finite numbers for `float`, and offsets for
`datetime`. An optional field can be absent or `null`. A `json` input is an object or array. On output,
projection keeps declared row fields, not an arbitrary handler result. An optional projected field
set to `undefined` is omitted before validation and before storing the command receipt. An explicit
`null` is retained. Invalid output rolls back the command's datastore transaction. A projected
`json` field is still the whole value, so return only data suitable for the caller there.

Commands require `Idempotency-Key` with 1–255 visible ASCII characters. Queries refuse that header.
A command receipt and its datastore writes commit together. The namespace includes the receiver,
tenant, service identity, authorized company/branch, and operation name/version. It does not include
the wire adapter or private function name. Renaming only the function does not invalidate the receipt
as long as the updated binding and service grant still authorize the same operation. Reuse the same
key for an explicit retry of the same command input. Reordering JSON object members, including nested
members, does not change the input. Field names are compared exactly, without Unicode normalization,
and array order matters. Changing the input under the same key produces a conflict. A remote command
is not part of the caller's transaction.
Do not make remote calls inside a local datastore transaction expecting them to roll back with it.

The client sends an absolute deadline in Unix milliseconds as `X-Ket-Rpc-Deadline` and accepts
an `AbortSignal`. It sends `X-Ket-Correlation-Id` and forwards a valid W3C `traceparent` from the
active trace or call options. The receiver clamps deadlines to its own limit, returns the correlation
ID in `X-Ket-Correlation-Id`, and uses existing function tracing and logs. A timeout or lost response
means the caller did not get an answer. It does **not** mean the command rolled back. After a handler
starts, a timeout or disconnect stops waiting but does not forcibly cancel its datastore transaction.

Success is HTTP `200` with `{ "ok": true, "value": ... }`. Errors contain only `ok: false` and an
`error` object with `code`, `message`, and `requestId`. They never include handler exceptions, write
logs, or permission details.

| Logical error | HTTP status |
| --- | --- |
| `invalid_argument` | 400 |
| `unauthenticated` | 401 |
| `permission_denied` (including an unpublished operation) | 403 |
| `method_not_allowed` | 405 |
| `cancelled` (if a response can still be sent) | 408 |
| `idempotency_conflict`, `idempotency_in_flight` | 409 |
| `payload_too_large` | 413 |
| `unsupported_media_type` | 415 |
| `resource_exhausted` | 429 |
| `internal` | 500 |
| `unavailable` | 503 |
| `deadline_exceeded` | 504 |

## Operate the receiver

Use HTTPS at the ingress. Forward `Authorization`, `Idempotency-Key`, deadline, trace and correlation
headers without rewriting identities, and do not log credentials or request bodies. Set ingress body
and timeout limits to match the application. Receiver defaults are `maxBodyBytes` of 1 MiB,
`maxInFlight` of 32, and `maxTimeoutMs` of 30 seconds. The client bounds response reads to 1 MiB by
default with `maxResponseBytes`, and defaults to a 10-second call deadline.

The receiver calls `authenticate` before it reads the body or counts the call against `maxInFlight`, so
callers without a valid credential cannot keep services out by uploading slowly. That also means
`maxInFlight` does not limit concurrent `authenticate` calls: keep the hook cheap, honor its signal, and
limit anonymous traffic at the ingress.

HTTP/JSON uses the same listener and readiness lifecycle as [the deployment](/docs/deployment/).
During shutdown the receiver stops accepting RPC dispatches. The HTTP grace still bounds sockets,
but a started command retains its datastore lease until it finishes or the process is terminated.
Allow enough process termination time for that work and for datastore and logging cleanup.

## Connect and native gRPC (Experiment)

Opt in separately by mounting `@faifoapp/ketjs/service-rpc-connect` in Node. The default listener
does not expose these routes. Only deployments using this subpath need the optional peers.

```sh
# Run from: examples/inventory-receiver
npm install '@bufbuild/protobuf@^2.17.0' '@connectrpc/connect@^2.3.2' '@connectrpc/connect-node@^2.3.2'
```

Author a proto3 contract in a package ending in the operation version, such as `inventory.v1`.
Choose field numbers in that file and generate descriptors with Protobuf-ES v2. Renaming or
reordering a field in ketjs never assigns it a wire number. Do not reuse retired Protobuf numbers.
For example, the following deployment uses the `ListItems` descriptor and field numbers from
`test/fixtures/service-rpc.proto`.

```ts
// File: examples/inventory-receiver/server.ts
import { readFileSync } from 'node:fs'
import { createSecureServer, type ServerHttp2Session } from 'node:http2'
import { bootDeployment } from '@faifoapp/ketjs'
import { createServiceRpcConnect } from '@faifoapp/ketjs/service-rpc-connect'
import { receiver } from './deployment.js'
import { Inventory } from './gen/service-rpc_pb.js'

const running = await bootDeployment(receiver)
const options = {
  allowHTTP1: true,
  key: readFileSync('secrets/tls.key'),
  cert: readFileSync('secrets/tls.crt'),
}
const handler = createServiceRpcConnect({
  experiment: true,
  dispatcher: running.serviceRpc,
  bindings: [{
    method: Inventory.method.listItems,
    name: 'items.list',
    version: 1,
    input: { limit: { number: 5, nullable: { value: 2, null: 9 } } },
    output: { kind: 'many', row: 4, fields: { id: { number: 11 }, name: { number: 3 } } },
  }],
})
const listener = createSecureServer(options, handler)
const sessions = new Set<ServerHttp2Session>()
listener.on('session', session => {
  sessions.add(session)
  session.once('close', () => sessions.delete(session))
})
listener.listen(8443)

export async function close() {
  const stopped = new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve())
  })
  for (const session of sessions) session.close()
  await Promise.all([stopped, running.close()])
}
```

The compiler rejects duplicate operations and method paths, streaming, version and cardinality
mismatches, implicit scalar presence, and missing or unmapped fields. Binary and ProtoJSON request
fields that the bound schema does not recognize are rejected. ProtoJSON rejects invalid UTF-8
instead of replacing malformed bytes. Use these mappings for each member.

| Operation shape | Protobuf shape |
| --- | --- |
| `id`, `ref`, `text`, `date`, `datetime`, `decimal` | Explicitly present `optional string`. Decimals remain exact text. |
| `text` with an enum view | Explicitly present `optional enum`, with a unique literal for every declared number in `enum`. Unknown inputs and unmapped outputs fail. |
| `bool`, `float` | `optional bool`, `optional double`. Non-finite doubles fail shared validation. |
| `int` | `optional int64`, `sint64`, or `sfixed64`. Bigints outside the JS safe integer range are rejected, never rounded. |
| `json` | `optional string` containing JSON text. Input must decode to an object or list. Encode precision-sensitive values inside JSON as strings. |
| Nullable operation field `T?` | Singular wrapper message with one `oneof` containing a value and `google.protobuf.NullValue` at distinct field numbers. Absent wrapper means omit, null case means explicit null, and an empty wrapper is invalid. |
| `one`, `optional`, `many`, `none` result | Row message, wrapper with one singular row field, wrapper with one repeated row field, or empty response, respectively. |

Send `POST` to `/<protobuf-package>.<service>/<method>`. Connect uses unary
`application/proto` or `application/json` with `Connect-Protocol-Version: 1`. Native gRPC uses
`application/grpc` over HTTP/2. gRPC-Web, streaming, reflection, Connect GET, and compression are
not enabled. Use [Connect for Node](https://connectrpc.com/docs/node/getting-started/) client
generation or a native gRPC client consuming the same `.proto`.

Both protocols use `Authorization: Bearer ...`, `Idempotency-Key`, `X-Ket-Correlation-Id`, and
`traceparent`, with duplicate singleton metadata rejected. The shared dispatcher validates the
trace context and selects the tenant/company from the verified identity and grant only. A command
retried under the same operation, scope, exact normalized input and idempotency key reuses the
same receipt across HTTP/JSON, Connect, and gRPC.

| Logical error | Connect code | Native gRPC status |
| --- | --- | --- |
| `invalid_argument` | `invalid_argument` | `INVALID_ARGUMENT` (3) |
| `unauthenticated` | `unauthenticated` | `UNAUTHENTICATED` (16) |
| `permission_denied` | `permission_denied` | `PERMISSION_DENIED` (7) |
| `idempotency_conflict` | `already_exists` | `ALREADY_EXISTS` (6) |
| `idempotency_in_flight` | `aborted` | `ABORTED` (10) |
| `payload_too_large`, `resource_exhausted` | `resource_exhausted` | `RESOURCE_EXHAUSTED` (8) |
| `cancelled` | `canceled` | `CANCELLED` (1) |
| `deadline_exceeded` | `deadline_exceeded` | `DEADLINE_EXCEEDED` (4) |
| `unavailable` | `unavailable` | `UNAVAILABLE` (14) |
| `internal` | `internal` | `INTERNAL` (13) |

Handler errors include `x-ket-rpc-code` and `x-ket-correlation-id` in error metadata when a reply can
still be sent. Errors at the HTTP or protocol boundary may lack that metadata. An unbound method
path is HTTP 404, a known non-POST route is HTTP 405, and native gRPC over HTTP/1 is HTTP 415.
If Connect rejects an unsupported media type before an HTTP/1.1 upload finishes, the adapter
closes that connection. Later 415 responses still follow the normal keep-alive rules.
Connect uses its [protocol's HTTP status mapping](https://connectrpc.com/docs/protocol/). Native gRPC
normally returns its status in trailers. Keep enum values compatible with the operation output and
receipts. A wire encoding failure is reported as `internal` and can occur after a command commits.

Use TLS with ALPN and preserve HTTP/2 and its trailers across gRPC hops. A proxy may use TLS or
trusted cleartext HTTP/2 upstream, but must not downgrade gRPC to HTTP/1.1. Preserve the path and
wire metadata, avoid retrying commands implicitly, and set proxy header, body, idle, and request
timeouts. The adapter applies the deployment's `maxBodyBytes` per incoming message and
`maxInFlight` at admission, after `authenticate` has accepted the caller and before the body is read.
This order needs the booted deployment's own dispatcher: a wrapper around it authenticates only once the
body has been read. The dispatcher still limits active operations across listeners.
Set a proxy body limit too because a per-message limit is not a total HTTP/2 stream budget.
Connect uses `Connect-Timeout-Ms` and gRPC uses `grpc-timeout`. Out-of-range client timeouts are
rejected by Connect for Node. The deadline also stops a pending body read and frees its admission
slot before dispatch. Without a wire deadline, the deployment's `maxTimeoutMs` applies from
the start of authentication. The dispatcher receives the remaining deadline and disconnect signal. Neither
cancellation nor a transport timeout implies rollback.

Withdraw the listener from readiness and stop admitting connections on shutdown. Close HTTP/2
sessions gracefully, and close the booted deployment to stop dispatch and wait for started commands
before releasing tenant datastores. A service manager should give both listeners and the dispatcher
enough drain time before terminating the process. This experiment does not promise a stable API or
wire contract.
