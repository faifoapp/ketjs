import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { request } from 'node:http'
import { test } from 'node:test'
import { bootDeployment, createServiceRpcClient } from '@faifoapp/ketjs'
import { rpcFixture, tokens } from './fixtures/service-rpc.ts'

const env = { KET_LOG: 'null', KET_SQLITE: ':memory:' }
const path = '/_ket/service-rpc'
const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'

type FixtureOperations = {
  'items.list/v1': { kind: 'query'; input: { limit?: number | null }; output: { id: string; name: string }[] }
  'items.create/v1': {
    kind: 'command'
    input: { id: string; name: string; cost: string }
    output: { id: string }
  }
}

const post = (origin: string, operation: string, body: string, headers?: HeadersInit) => {
  const merged = new Headers({ authorization: `Bearer ${tokens.north}`, 'content-type': 'application/json' })
  new Headers(headers).forEach((value, key) => {
    merged.set(key, value)
  })
  return fetch(`${origin}${path}/${operation}`, { method: 'POST', body, headers: merged })
}

test('Experiment HTTP/JSON mounts only when opted in and leaves the generic transport unchanged', async (t) => {
  const { receiver, leases } = rpcFixture({ serviceRpc: { maxBodyBytes: 128 } })
  const { serviceRpc: _optIn, ...disabled } = receiver
  const off = await bootDeployment(disabled, { env, port: 0 })
  t.after(() => off.close())
  const on = await bootDeployment(receiver, { env, port: 0 })
  t.after(() => on.close())
  const origin = `http://127.0.0.1:${on.port}`
  assert.equal((await post(`http://127.0.0.1:${off.port}`, 'items.list/v1', '{}')).status, 404)
  assert.equal((await fetch(`${origin}/_ket/health`)).status, 200)
  const generic = await fetch(`${origin}/_ket/fn/inventory.list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.north}` },
    body: '{}',
  })
  assert.equal(generic.status, 400)
  assert.equal(((await generic.json()) as { code: string }).code, 'E_FUNCTION_INTERNAL')
  for (const [response, status, code] of [
    [await fetch(`${origin}${path}/items.list/v1`), 405, 'method_not_allowed'],
    [await post(origin, 'items.list/v1', '{}', { authorization: '' }), 401, 'unauthenticated'],
    [
      await post(origin, 'items.list/v1', '{}', { authorization: `Bearer ${tokens.denied}` }),
      403,
      'permission_denied',
    ],
    [await post(origin, 'not-published/v1', '{}'), 403, 'permission_denied'],
    [
      await post(origin, 'items.list/v1', '{}', { 'content-type': 'text/plain' }),
      415,
      'unsupported_media_type',
    ],
    [await post(origin, 'items.list/v1', '{'), 400, 'invalid_argument'],
    [await post(origin, 'items.list/v1', '{"company":"other"}'), 400, 'invalid_argument'],
    [
      await post(origin, 'items.list/v1', '{}', { 'x-ket-rpc-deadline': String(Date.now() - 10) }),
      504,
      'deadline_exceeded',
    ],
    [
      await post(origin, 'items.list/v1', JSON.stringify({ overLimit: 'x'.repeat(180) })),
      413,
      'payload_too_large',
    ],
  ] as const) {
    const result = (await response.json()) as { error: { code: string; requestId: string } }
    assert.equal(response.status, status, JSON.stringify(result))
    assert.equal(result.error.code, code)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-ket-correlation-id'), result.error.requestId)
  }
  const chunked = await new Promise<number | undefined>((resolve, reject) => {
    const wire = request(
      `${origin}${path}/items.list/v1`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.north}`, 'content-type': 'application/json' },
      },
      (res) => {
        res.resume()
        res.once('end', () => resolve(res.statusCode))
      },
    )
    wire.on('error', reject)
    wire.write('{"overLimit":"')
    wire.end(`${'x'.repeat(180)}"}`)
  })
  assert.equal(chunked, 413)
  assert.deepEqual(leases, [])
})

test('Experiment typed server client uses configured destinations and propagates trace metadata', async (t) => {
  const { receiver } = rpcFixture()
  const on = await bootDeployment(receiver, { env, port: 0 })
  t.after(() => on.close())
  const origin = `http://127.0.0.1:${on.port}`
  const options = { url: origin, credential: tokens.north, allowInsecureHttp: true } as const
  assert.throws(
    () => createServiceRpcClient({ inventory: { url: origin, credential: tokens.north } }),
    TypeError,
  )
  const client = createServiceRpcClient<FixtureOperations>({ inventory: options })
  const starts = channel('tracing:ketjs:function:start')
  const events: unknown[] = []
  const record = (span: unknown) => {
    events.push(span)
  }
  starts.subscribe(record)
  t.after(() => starts.unsubscribe(record))
  const created = await client.call(
    'inventory',
    'items.create/v1',
    { id: 'id-1', name: 'Tea', cost: '2.50' },
    {
      idempotencyKey: 'create-id-1',
      traceparent,
      correlationId: 'rpc-test-trace',
    },
  )
  assert.deepEqual(created, { ok: true, value: { id: 'id-1' } })
  assert.equal((events[0] as { traceparent?: string })?.traceparent, traceparent)
  const result = await client.call('inventory', 'items.list/v1', {})
  assert.deepEqual(result, { ok: true, value: [{ id: 'id-1', name: 'Tea' }] })
  const unknown = await client.call(origin, 'items.list/v1', {})
  assert.equal(unknown.ok ? 'unexpected success' : unknown.error.code, 'unavailable')
})

test('an unauthenticated upload is refused at its headers and never holds an in-flight slot', async (t) => {
  let checks = 0
  const { receiver } = rpcFixture({ serviceRpc: { maxInFlight: 1 } })
  const spec = receiver.serviceRpc!
  const booted = await bootDeployment(
    {
      ...receiver,
      serviceRpc: {
        ...spec,
        authenticate: (credential, signal) => {
          checks++
          return spec.authenticate(credential, signal)
        },
      },
    },
    { env, port: 0 },
  )
  t.after(() => booted.close())
  const origin = `http://127.0.0.1:${booted.port}`
  /** Sends the headers and one byte of a two-byte body, then waits. */
  const unfinished = (credential: string) => {
    const wire = request(`${origin}${path}/items.list/v1`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/json',
        'content-length': '2',
      },
    })
    t.after(() => wire.destroy())
    const status = new Promise<number | undefined>((resolve, reject) => {
      wire.once('response', (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      wire.once('error', reject)
      wire.setTimeout(2_000, () => wire.destroy(new Error('no answer before the body arrived')))
    })
    wire.write('{')
    return { wire, status }
  }
  assert.equal(await unfinished('not-a-credential').status, 401)

  // A caller that is authenticated does hold the slot while its body arrives.
  checks = 0
  const held = unfinished(tokens.north)
  while (checks === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal((await post(origin, 'items.list/v1', '{}', { authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await post(origin, 'items.list/v1', '{}')).status, 429)
  checks = 0
  held.wire.end('}')
  assert.equal(await held.status, 200)
  assert.equal(checks, 0, 'the credential was already verified for this call')
  assert.equal((await post(origin, 'items.list/v1', '{}')).status, 200)
  assert.equal(checks, 1)
})
