import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bootDeployment,
  composeWorkspace,
  defineModule,
  httpRoutes,
  KetError,
  serviceRpcContracts,
  serviceRpcContractSource,
} from '@ketvietlab/ketjs'
import type { ServiceRpcBinding, ServiceRpcRequest } from '@ketvietlab/ketjs'
import { rpcFixture, tokens } from './fixtures/service-rpc.ts'

const env = { KET_LOG: 'null', KET_SQLITE: ':memory:' }
const query: ServiceRpcRequest = { name: 'items.list', version: 1, input: {}, credential: tokens.north }
const command: ServiceRpcRequest = {
  name: 'items.create',
  version: 1,
  input: { id: 'item-a', name: 'Tea', cost: '100000000000000000000.9' },
  credential: tokens.north,
  idempotencyKey: 'same-command',
}

test('Experiment Service RPC generates dependency-free types only for published operations', () => {
  const { receiver } = rpcFixture()
  const ws = composeWorkspace([receiver])
  const contracts = serviceRpcContracts(receiver, ws.deployments[receiver.name]!)
  assert.deepEqual(
    contracts.map((c) => c.name),
    ['items.list', 'items.create'],
  )
  assert.deepEqual(contracts[0]?.output, { id: 'id', name: 'text' })
  const source = serviceRpcContractSource(contracts)
  assert.match(source, /"items\.list\/v1": \{ kind: "query"; input: \{ "limit"\?: number \| null \}/)
  assert.match(source, /"cost": string/)
  assert.doesNotMatch(source, /import |inventory|notPublished/)
  assert.deepEqual(serviceRpcContracts({ name: receiver.name }, ws.deployments[receiver.name]!), [])
})

test('Experiment Service RPC refuses invalid contracts at composition', () => {
  const binding: ServiceRpcBinding = { name: 'items.list', version: 1, kind: 'query', fn: 'inventory.list' }
  for (const [operations, code] of [
    [[binding, binding], 'E_SERVICE_RPC_DUPLICATE'],
    [[{ ...binding, fn: 'inventory.missing' }], 'E_SERVICE_RPC_FUNCTION'],
    [[{ ...binding, fn: 'inventory.unprojected' }], 'E_SERVICE_RPC_OUTPUT'],
    [[{ ...binding, fn: 'inventory.create' }], 'E_SERVICE_RPC_KIND'],
    [[{ ...binding, kind: 'command' }], 'E_SERVICE_RPC_KIND'],
    [[{ ...binding, version: 0 }], 'E_SERVICE_RPC_BINDING'],
  ] as const) {
    const { receiver } = rpcFixture({ serviceRpc: { operations } })
    assert.throws(
      () => composeWorkspace([receiver]),
      (error) => error instanceof KetError && error.items?.some((item) => item.code === code) === true,
    )
  }
})

test('Experiment Service RPC cannot expose actor, company, or branch inputs bound by HTTP', () => {
  for (const identity of ['actor', 'company', 'branch'] as const) {
    const { receiver } = rpcFixture({
      serviceRpc: { operations: [{ name: 'identity.read', version: 1, kind: 'query', fn: 'identity.read' }] },
    })
    const identityModule = defineModule({
      name: 'identity',
      functions: {
        read: {
          input: { subject: 'id?' },
          output: { subject: 'id?' },
          returns: 'one',
          handler: (_ctx, input) => input,
        },
      },
      routes: httpRoutes(
        { profile: 'identity', prefix: '/identity' },
        { 'GET /read': { call: 'identity.read', bind: { subject: identity } } },
      ),
    })
    const deployment = { ...receiver, modules: [...receiver.modules, identityModule] }
    const withoutRpc = composeWorkspace([{ ...deployment, serviceRpc: undefined }])
    assert.deepEqual(withoutRpc.deployments[deployment.name]?.routes['/identity/read']?.binding?.inputs, {
      subject: { from: 'identity', value: identity, type: 'id?' },
    })
    assert.throws(
      () => composeWorkspace([deployment]),
      (error) =>
        error instanceof KetError &&
        error.items?.some((item) => item.code === 'E_SERVICE_RPC_IDENTITY_INPUT'),
    )
  }
})

test('Experiment Service RPC authenticates and authorizes before a datastore lease', async (t) => {
  const { receiver, leases } = rpcFixture()
  const booted = await bootDeployment(receiver, { port: 0, env })
  t.after(() => booted.close())
  const rpc = booted.serviceRpc!
  for (const [request, code] of [
    [{ ...query, credential: null }, 'unauthenticated'],
    [{ ...query, credential: 'unknown' }, 'unauthenticated'],
    [{ ...query, credential: tokens.denied }, 'permission_denied'],
    [{ ...query, credential: tokens.unknownTenant }, 'permission_denied'],
    [{ ...query, name: 'items.not-published' }, 'permission_denied'],
    [{ ...query, input: { tenant: 'south' } }, 'invalid_argument'],
    [{ ...query, input: { limit: Number.MAX_SAFE_INTEGER + 1 } }, 'invalid_argument'],
    [{ ...command, idempotencyKey: undefined }, 'invalid_argument'],
  ] as const) {
    const result = await rpc.dispatch(request)
    assert.equal(result.ok ? 'unexpected success' : result.error.code, code)
  }
  assert.deepEqual(leases, [])
  assert.deepEqual(await rpc.dispatch(command), { ok: true, value: { id: 'item-a' } })
  assert.deepEqual(
    await rpc.dispatch({ ...command, input: { cost: '100000000000000000000.9', name: 'Tea', id: 'item-a' } }),
    { ok: true, value: { id: 'item-a' } },
  )
  const conflict = await rpc.dispatch({ ...command, input: { id: 'item-a', name: 'Other', cost: '1' } })
  assert.equal(conflict.ok ? 'unexpected success' : conflict.error.code, 'idempotency_conflict')
  assert.deepEqual(await rpc.dispatch(query), { ok: true, value: [{ id: 'item-a', name: 'Tea' }] })
  assert.deepEqual(await rpc.dispatch({ ...query, credential: tokens.otherCompany }), { ok: true, value: [] })
  assert.deepEqual(await rpc.dispatch({ ...query, credential: tokens.south }), { ok: true, value: [] })
  assert.deepEqual(leases, ['north', 'south'])
})

test('Experiment Service RPC remains off without an explicit deployment opt-in', async (t) => {
  const {
    receiver: { serviceRpc: _optIn, ...receiver },
  } = rpcFixture()
  const booted = await bootDeployment(receiver, { port: 0, env })
  t.after(() => booted.close())
  assert.equal(booted.serviceRpc, undefined)
})

test('Experiment Service RPC cancellation stops waiting without dropping the command receipt', async (t) => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { receiver, leases } = rpcFixture({
    beforeWrite: async () => {
      entered.resolve()
      await release.promise
    },
    serviceRpc: { maxInFlight: 1 },
  })
  const booted = await bootDeployment(receiver, { port: 0, env })
  t.after(async () => {
    release.resolve()
    await booted.close()
  })
  const rpc = booted.serviceRpc!
  const expired = await rpc.dispatch({ ...query, deadlineAt: Date.now() - 1 })
  assert.equal(expired.ok ? 'unexpected success' : expired.error.code, 'deadline_exceeded')
  assert.deepEqual(leases, [])
  const controller = new AbortController()
  const reply = rpc.dispatch({ ...command, signal: controller.signal })
  await entered.promise
  controller.abort()
  const cancelled = await reply
  assert.equal(cancelled.ok ? 'unexpected success' : cancelled.error.code, 'cancelled')
  const atCapacity = await rpc.dispatch(query)
  assert.equal(atCapacity.ok ? 'unexpected success' : atCapacity.error.code, 'resource_exhausted')
  release.resolve()
  for (let attempt = 0; attempt < 40; attempt++) {
    const replay = await rpc.dispatch(command)
    if (replay.ok) {
      assert.deepEqual(replay.value, { id: 'item-a' })
      assert.deepEqual(await rpc.dispatch(query), { ok: true, value: [{ id: 'item-a', name: 'Tea' }] })
      return
    }
    assert.equal(replay.error.code, 'resource_exhausted')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.fail('The detached command did not finish')
})
