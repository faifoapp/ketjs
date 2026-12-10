---
title: 'Service RPC (Experiment)'
description: Opt in to authenticated unary HTTP/JSON between KetJS deployments.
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
import { defineDeployment } from '@ketvietlab/ketjs'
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
import { composeWorkspace, serviceRpcContracts, serviceRpcContractSource } from '@ketvietlab/ketjs'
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
import { createServiceRpcClient } from '@ketvietlab/ketjs'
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

Service RPC uses the same listener and readiness lifecycle as [the deployment](/docs/deployment/).
During shutdown the receiver stops accepting RPC dispatches. The HTTP grace still bounds sockets,
but a started command retains its datastore lease until it finishes or the process is terminated.
Allow enough process termination time for that work and for datastore and logging cleanup.
