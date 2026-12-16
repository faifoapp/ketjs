import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { Agent, createServer, request } from 'node:http'
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Code, ConnectError, createClient } from '@connectrpc/connect'
import { createConnectTransport } from '@connectrpc/connect-node'
import { bootDeployment } from '@faifoapp/ketjs'
import { createServiceRpcConnect, type ServiceRpcProtobufBinding } from '@faifoapp/ketjs/service-rpc-connect'
import * as grpc from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { rpcFixture, tokens } from './fixtures/service-rpc.ts'
import { Inventory } from './fixtures/service-rpc_pb.ts'

const env = { KET_SQLITE: ':memory:', KET_LOG: 'null' }
const version = 1
const bindings = [
  {
    method: Inventory.method.listItems,
    name: 'items.list',
    version,
    input: { limit: { number: 5, nullable: { value: 2, null: 9 } } },
    output: { kind: 'many', row: 4, fields: { id: { number: 11 }, name: { number: 3 } } },
  },
  {
    method: Inventory.method.createItem,
    name: 'items.create',
    version,
    input: { id: { number: 8 }, name: { number: 2 }, cost: { number: 3 } },
    output: { kind: 'one', fields: { id: { number: 6 } } },
  },
] as const satisfies readonly ServiceRpcProtobufBinding[]

const bearer = (token: string, key?: string) => ({
  authorization: `Bearer ${token}`,
  ...(key ? { 'idempotency-key': key } : {}),
})
const prefix = '/inventory.v1.Inventory/'
const grpcService = loadSync(resolve('test/fixtures/service-rpc.proto'), { longs: String })[
  'inventory.v1.Inventory'
] as grpc.ServiceDefinition

function nativeCall(
  client: grpc.Client,
  method: 'CreateItem' | 'ListItems',
  body: object,
  headers: Record<string, string>,
  deadline?: Date,
) {
  const metadata = new grpc.Metadata()
  for (const [key, value] of Object.entries(headers)) metadata.set(key, value)
  const rpc = Object.values(grpcService).find(({ path }) => path === prefix + method)!
  const { promise, resolve, reject } = Promise.withResolvers<unknown>()
  const call = client.makeUnaryRequest(
    rpc.path,
    rpc.requestSerialize,
    rpc.responseDeserialize,
    body,
    metadata,
    { deadline },
    (error, result) => (error ? reject(error) : resolve(result)),
  )
  return { call, promise }
}

async function listen(server: ReturnType<typeof createServer> | ReturnType<typeof createHttp2Server>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  return `127.0.0.1:${address.port}`
}

const connectCode = (code: Code, logical?: string) => (error: unknown) =>
  error instanceof ConnectError &&
  error.code === code &&
  (!logical || error.metadata.get('x-ket-rpc-code') === logical)

test('Experiment validates explicit descriptors before exposing any listener', async (t) => {
  const { receiver } = rpcFixture()
  const running = await bootDeployment(receiver, { env, port: 0 })
  t.after(() => running.close())
  const spec = { experiment: true, dispatcher: running.serviceRpc } as const
  assert.throws(() => createServiceRpcConnect({ ...spec, dispatcher: undefined, bindings }), /opt-in/)
  assert.throws(() => createServiceRpcConnect({ ...spec, bindings: [bindings[0], bindings[0]] }), /duplicate/)
  assert.throws(
    () =>
      createServiceRpcConnect({ ...spec, bindings: [{ ...bindings[0], method: Inventory.method.watch }] }),
    /only unary/,
  )
  assert.throws(
    () => createServiceRpcConnect({ ...spec, bindings: [{ ...bindings[0], name: 'items.private' }] }),
    /not published/,
  )
  assert.throws(
    () => createServiceRpcConnect({ ...spec, bindings: [{ ...bindings[0], input: {} }] }),
    /every.*field/,
  )
  assert.throws(
    () => createServiceRpcConnect({ ...spec, bindings: [{ ...bindings[0], output: { kind: 'none' } }] }),
    /cardinality/,
  )
  assert.throws(
    () =>
      createServiceRpcConnect({ ...spec, bindings: [{ ...bindings[0], input: { limit: { number: 5 } } }] }),
    /wrapper/,
  )
  const dispatcher = running.serviceRpc!
  const list = dispatcher.contracts.find(({ name }) => name === 'items.list')!
  assert.throws(
    () =>
      createServiceRpcConnect({
        ...spec,
        dispatcher: { ...dispatcher, contracts: [{ ...list, input: { limit: 'text?' } }] },
        bindings: [
          {
            ...bindings[0],
            input: { limit: { number: 5, nullable: { value: 9, null: 9 }, enum: { 0: 'a value' } } },
          },
        ],
      }),
    /wrapper/,
  )
  assert.equal(
    (await fetch(`http://127.0.0.1:${running.port}${prefix}ListItems`, { method: 'POST' })).status,
    404,
  )
})

test('generated Connect and independent gRPC clients share scope, projection, limits and receipts with HTTP/JSON', async (t) => {
  let writes = 0
  const { receiver, leases } = rpcFixture({
    beforeWrite: async () => {
      writes++
    },
    serviceRpc: { maxBodyBytes: 200 },
  })
  const running = await bootDeployment(receiver, { env, port: 0 })
  const handler = createServiceRpcConnect({ experiment: true, dispatcher: running.serviceRpc, bindings })
  const http = createServer(handler)
  const http2 = createHttp2Server(handler)
  const origin = `http://${await listen(http)}`
  const nativeAddress = await listen(http2)
  const client = createClient(
    Inventory,
    createConnectTransport({ baseUrl: origin, httpVersion: '1.1', useBinaryFormat: true }),
  )
  const native = new grpc.Client(nativeAddress, grpc.credentials.createInsecure())
  t.after(async () => {
    native.close()
    await Promise.all([
      new Promise<void>((done) => http.close(() => done())),
      new Promise<void>((done) => http2.close(() => done())),
      running.close(),
    ])
  })

  const payload = { id: 'one', name: 'Visible', cost: '12345678901234567890.005' }
  const headers = bearer(tokens.north, 'same-wire-command')
  const connectResult = await client.createItem(payload, { headers })
  assert.equal(connectResult.id, 'one')
  assert(!Object.hasOwn(connectResult, 'ignored'))
  assert.deepEqual(await nativeCall(native, 'CreateItem', payload, headers).promise, { id: 'one' })
  const httpReplay = await fetch(`http://127.0.0.1:${running.port}/_ket/service-rpc/items.create/v1`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  assert.deepEqual(await httpReplay.json(), { ok: true, value: { id: 'one' } })
  assert.equal(writes, 1)

  const conflict = nativeCall(native, 'CreateItem', { ...payload, name: 'Different' }, headers).promise
  await assert.rejects(
    conflict,
    (error: grpc.ServiceError) =>
      error.code === grpc.status.ALREADY_EXISTS &&
      error.metadata.get('x-ket-rpc-code')[0] === 'idempotency_conflict',
  )
  const row = await nativeCall(native, 'ListItems', {}, bearer(tokens.north)).promise
  assert.deepEqual(row, { items: [{ id: 'one', name: 'Visible' }] })
  const readHeaders = bearer(tokens.north)
  assert.equal(
    (
      await client.listItems(
        { limit: { valueOrNull: { case: 'value', value: 0n } } },
        { headers: readHeaders },
      )
    ).items.length,
    0,
  )
  assert.equal(
    (await client.listItems({ limit: { valueOrNull: { case: 'null', value: 0 } } }, { headers: readHeaders }))
      .items.length,
    1,
  )
  await assert.rejects(
    client.listItems({}, { headers }),
    connectCode(Code.InvalidArgument, 'invalid_argument'),
  )
  for (const token of [tokens.south, tokens.otherCompany]) {
    const spoofed = { ...bearer(token), 'x-ket-tenant': 'north', 'x-ket-company': 'company-a' }
    assert.equal((await client.listItems({}, { headers: spoofed })).items.length, 0)
    assert.deepEqual(await nativeCall(native, 'ListItems', {}, spoofed).promise, {})
  }
  await assert.rejects(
    client.listItems({}, { headers: { ...bearer(tokens.denied), 'x-ket-correlation-id': 'review-42' } }),
    (error: ConnectError) => {
      assert.equal(error.metadata.get('x-ket-correlation-id'), 'review-42')
      return connectCode(Code.PermissionDenied, 'permission_denied')(error)
    },
  )
  await assert.rejects(
    nativeCall(native, 'ListItems', {}, bearer(tokens.unknownTenant)).promise,
    (error: grpc.ServiceError) => error.code === grpc.status.PERMISSION_DENIED,
  )
  assert(!leases.includes('unknown'))
  await assert.rejects(
    nativeCall(native, 'CreateItem', { ...payload, cost: '1e3' }, bearer(tokens.north, 'bad-decimal'))
      .promise,
    (error: grpc.ServiceError) => error.code === grpc.status.INVALID_ARGUMENT,
  )
  await assert.rejects(
    client.listItems(
      { limit: { valueOrNull: { case: 'value', value: 9007199254740992n } } },
      { headers: readHeaders },
    ),
    connectCode(Code.InvalidArgument, 'invalid_argument'),
  )
  await assert.rejects(
    client.listItems({ limit: {} }, { headers: readHeaders }),
    connectCode(Code.InvalidArgument),
  )
  await assert.rejects(
    client.createItem({ ...payload, name: 'x'.repeat(300) }, { headers: bearer(tokens.north, 'too-large') }),
    connectCode(Code.ResourceExhausted),
  )
  const json = await fetch(origin + prefix + 'ListItems', {
    method: 'POST',
    headers: {
      ...readHeaders,
      'content-type': 'application/json',
      'connect-protocol-version': '1',
      'x-ket-correlation-id': 'review-42',
    },
    body: '{"limit":{"value":"1"}}',
  })
  assert.equal(json.status, 200)
  assert.equal(json.headers.get('x-ket-correlation-id'), 'review-42')
  assert.deepEqual(await json.json(), { items: [{ id: 'one', name: 'Visible' }] })
  const invalidUtf8 = await fetch(origin + prefix + 'CreateItem', {
    method: 'POST',
    headers: {
      ...bearer(tokens.north, 'invalid-utf8'),
      'content-type': 'application/json',
      'connect-protocol-version': '1',
    },
    body: Buffer.from('{"id":"invalid-utf8","name":"Café","cost":"1"}', 'latin1'),
  })
  assert.equal(invalidUtf8.status, 400)
  assert.equal((await invalidUtf8.json()).code, 'invalid_argument')
  assert.equal(writes, 1)
  const duplicate = await new Promise<number | undefined>((resolve, reject) => {
    const duplicated = request(
      origin + prefix + 'ListItems',
      {
        method: 'POST',
        headers: [
          'host',
          new URL(origin).host,
          'authorization',
          readHeaders.authorization,
          'authorization',
          readHeaders.authorization,
          'connect-protocol-version',
          '1',
          'content-type',
          'application/json',
          'content-length',
          '2',
        ],
      },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
    duplicated.once('error', reject)
    duplicated.end('{}')
  })
  assert.equal(duplicate, 400)
  const unsupported = await fetch(origin + prefix + 'ListItems', {
    method: 'POST',
    headers: { ...readHeaders, 'content-type': 'application/grpc-web+proto' },
  })
  assert.equal(unsupported.status, 415)
  const noH2 = await fetch(origin + prefix + 'ListItems', {
    method: 'POST',
    headers: { ...readHeaders, 'content-type': 'application/grpc' },
  })
  assert.equal(noH2.status, 415)
  const unbound = await fetch(origin + prefix + 'Unbound', { method: 'POST' })
  assert.equal(unbound.status, 404)
  assert.equal(writes, 1)
})

test('native deadline and Connect disconnect propagate to the service auth hook', async (t) => {
  const started = Promise.withResolvers<void>()
  const deadlineAborted = Promise.withResolvers<void>()
  const cancelStarted = Promise.withResolvers<void>()
  const cancelAborted = Promise.withResolvers<void>()
  const { receiver } = rpcFixture({
    serviceRpc: {
      maxTimeoutMs: 1500,
      authenticate: async (credential, signal) => {
        const isDeadline = credential === 'wait-deadline'
        const onset = isDeadline ? started : cancelStarted
        const completion = isDeadline ? deadlineAborted : cancelAborted
        onset.resolve()
        await once(signal, 'abort')
        completion.resolve()
        return null
      },
    },
  })
  const running = await bootDeployment(receiver, { env, port: 0 })
  const handler = createServiceRpcConnect({ experiment: true, dispatcher: running.serviceRpc, bindings })
  const http = createServer(handler)
  const http2 = createHttp2Server(handler)
  const origin = `http://${await listen(http)}`
  const native = new grpc.Client(await listen(http2), grpc.credentials.createInsecure())
  const client = createClient(Inventory, createConnectTransport({ baseUrl: origin, httpVersion: '1.1' }))
  t.after(async () => {
    native.close()
    await Promise.all([
      new Promise<void>((done) => http.close(() => done())),
      new Promise<void>((done) => http2.close(() => done())),
      running.close(),
    ])
  })
  const { promise } = nativeCall(native, 'ListItems', {}, bearer('wait-deadline'), new Date(Date.now() + 500))
  const expected = assert.rejects(
    promise,
    (error: grpc.ServiceError) => error.code === grpc.status.DEADLINE_EXCEEDED,
  )
  await Promise.all([started.promise, deadlineAborted.promise, expected])
  const cancel = new AbortController()
  const pending = client.listItems({}, { headers: bearer('wait-cancel'), signal: cancel.signal })
  const rejected = assert.rejects(pending, connectCode(Code.Canceled))
  await cancelStarted.promise
  cancel.abort()
  await Promise.all([cancelAborted.promise, rejected])
})

test('wire deadlines interrupt partial uploads before dispatch and free the sole admission slot', async (t) => {
  const { receiver } = rpcFixture({ serviceRpc: { maxInFlight: 1, maxTimeoutMs: 2000 } })
  const running = await bootDeployment(receiver, { env, port: 0 })
  const base = running.serviceRpc!
  let dispatches = 0
  const dispatcher = {
    ...base,
    dispatch: (input: Parameters<typeof base.dispatch>[0]) => {
      dispatches++
      return base.dispatch(input)
    },
  }
  const handler = createServiceRpcConnect({ experiment: true, dispatcher, bindings })
  const http = createServer(handler)
  const http2 = createHttp2Server(handler)
  const origin = `http://${await listen(http)}`
  const session = connectHttp2(`http://${await listen(http2)}`)
  t.after(async () => {
    session.destroy()
    http.closeAllConnections()
    await Promise.all([
      new Promise<void>((done) => http.close(() => done())),
      new Promise<void>((done) => http2.close(() => done())),
      running.close(),
    ])
  })

  const headers = bearer(tokens.north)
  const [status, body] = await new Promise<[number | undefined, string]>((resolve, reject) => {
    const upload = request(
      origin + prefix + 'ListItems',
      {
        method: 'POST',
        headers: {
          ...headers,
          'connect-protocol-version': '1',
          'connect-timeout-ms': '250',
          'content-type': 'application/json',
          'content-length': '2',
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (bytes: Buffer) => chunks.push(bytes))
        response.once('error', reject)
        response.once('end', () => resolve([response.statusCode, Buffer.concat(chunks).toString('utf8')]))
      },
    )
    upload.once('error', reject)
    upload.setTimeout(1500, () => upload.destroy(new Error('Timed out waiting for the Connect response')))
    upload.write('{')
    // Leave advertising two bytes, with no more data and no upload EOF.
  })
  assert.equal(status, 504)
  assert.equal(JSON.parse(body).code, 'deadline_exceeded')
  assert.equal(dispatches, 0)

  const client = createClient(Inventory, createConnectTransport({ baseUrl: origin, httpVersion: '1.1' }))
  assert.equal((await client.listItems({}, { headers })).items.length, 0)
  const stream = session.request({
    ...headers,
    ':path': prefix + 'ListItems',
    ':method': 'POST',
    'content-type': 'application/grpc',
    'grpc-timeout': '250m',
    te: 'trailers',
  })
  const trailer = once(stream, 'trailers', { signal: AbortSignal.timeout(1500) })
  stream.resume()
  stream.write(Buffer.from([0]))
  // Leave the other envelope header bytes and stream EOF unsent.
  const [trailers] = await trailer
  assert.equal(trailers['grpc-status'], String(grpc.status.DEADLINE_EXCEEDED))
  assert.equal(dispatches, 1)
  assert.equal((await client.listItems({}, { headers })).items.length, 0)
  assert.equal(dispatches, 2)
})

test('Connect refuses an unauthenticated upload at its headers without taking the sole slot', async (t) => {
  const { receiver } = rpcFixture({ serviceRpc: { maxInFlight: 1 } })
  const running = await bootDeployment(receiver, { env, port: 0 })
  const http = createServer(
    createServiceRpcConnect({ experiment: true, dispatcher: running.serviceRpc!, bindings }),
  )
  const origin = `http://${await listen(http)}`
  t.after(async () => {
    http.closeAllConnections()
    await Promise.all([new Promise<void>((done) => http.close(() => done())), running.close()])
  })
  /** One byte of a two-byte body, and then nothing. */
  const unfinished = (credential: string) => {
    const upload = request(origin + prefix + 'ListItems', {
      method: 'POST',
      headers: {
        ...bearer(credential),
        'connect-protocol-version': '1',
        'content-type': 'application/json',
        'content-length': '2',
      },
    })
    t.after(() => upload.destroy())
    const status = new Promise<number | undefined>((resolve, reject) => {
      upload.once('response', (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      upload.once('error', reject)
      upload.setTimeout(2_000, () => upload.destroy(new Error('no answer before the body arrived')))
    })
    upload.write('{')
    return { upload, status }
  }
  assert.equal(await unfinished('not-a-credential').status, 401)

  const client = createClient(Inventory, createConnectTransport({ baseUrl: origin, httpVersion: '1.1' }))
  const held = unfinished(tokens.north)
  await new Promise((resolve) => setTimeout(resolve, 100))
  await assert.rejects(
    client.listItems({}, { headers: bearer('not-a-credential') }),
    connectCode(Code.Unauthenticated),
  )
  await assert.rejects(
    client.listItems({}, { headers: bearer(tokens.north) }),
    connectCode(Code.ResourceExhausted),
  )
  held.upload.end('}')
  assert.equal(await held.status, 200)
  assert.equal((await client.listItems({}, { headers: bearer(tokens.north) })).items.length, 0)
})

test('a partial HTTP/1.1 upload does not change the connection behavior of later 415 responses', async (t) => {
  const { receiver } = rpcFixture()
  const running = await bootDeployment(receiver, { env, port: 0 })
  const handler = createServiceRpcConnect({ experiment: true, dispatcher: running.serviceRpc!, bindings })
  const http = createServer(handler)
  const http2 = createHttp2Server(handler)
  const path = prefix + 'ListItems'
  const url = `http://${await listen(http)}${path}`
  const session = connectHttp2(`http://${await listen(http2)}`)
  const agent = new Agent({ keepAlive: true })
  t.after(async () => {
    agent.destroy()
    session.destroy()
    http.closeAllConnections()
    await Promise.all([
      new Promise<void>((done) => http.close(() => done())),
      new Promise<void>((done) => http2.close(() => done())),
      running.close(),
    ])
  })

  const contentType = 'application/grpc-web+proto'
  const rejectedUpload = (partial: boolean) =>
    new Promise<[number | undefined, string | undefined]>((resolve, reject) => {
      const upload = request(
        url,
        {
          method: 'POST',
          agent,
          headers: { 'content-type': contentType, 'content-length': partial ? '2' : '0' },
        },
        (response) => {
          response.once('error', reject)
          response.once('end', () => resolve([response.statusCode, response.headers.connection]))
          response.resume()
        },
      )
      upload.once('error', reject)
      upload.setTimeout(1500, () => upload.destroy(new Error('Timed out waiting for HTTP 415')))
      if (partial) upload.write('{')
      else upload.end()
    })
  assert.deepEqual(await rejectedUpload(true), [415, 'close'])
  assert.deepEqual(await rejectedUpload(false), [415, 'keep-alive'])

  const stream = session.request({ ':path': path, ':method': 'POST', 'content-type': contentType })
  const response = once(stream, 'response', { signal: AbortSignal.timeout(1500) })
  stream.resume()
  stream.end()
  const [headers] = await response
  assert.equal(headers[':status'], 415)
  assert.equal(headers.connection, undefined)
})

test('core and its HTTP/JSON receiver run with all Connect and Protobuf packages absent', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'ket-service-rpc-no-connect-'))
  try {
    for (const name of ['ketjs', 'ketjs-view']) {
      const target = join(fixture, 'node_modules', '@faifoapp', name)
      await mkdir(target, { recursive: true })
      await cp(resolve('packages', name, 'dist'), join(target, 'dist'), { recursive: true })
      await cp(resolve('packages', name, 'package.json'), join(target, 'package.json'))
    }
    await cp(resolve('.build/test/fixtures/service-rpc.js'), join(fixture, 'service-rpc.mjs'))
    await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
      import assert from 'node:assert/strict'
      import { bootDeployment } from '@faifoapp/ketjs'
      import { rpcFixture, tokens } from './service-rpc.mjs'
      for (const pkg of ['@bufbuild/protobuf', '@connectrpc/connect', '@connectrpc/connect-node']) {
        assert.throws(() => import.meta.resolve(pkg), { code: 'ERR_MODULE_NOT_FOUND' })
      }
      const { receiver } = rpcFixture()
      const running = await bootDeployment(receiver, { env: { KET_SQLITE: ':memory:', KET_LOG: 'null' }, port: 0 })
      try {
        const origin = 'http://127.0.0.1:' + running.port
        const response = await fetch(origin + '/_ket/service-rpc/items.list/v1', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + tokens.north, 'content-type': 'application/json' },
          body: '{}',
        })
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { ok: true, value: [] })
        assert.equal((await fetch(origin + '/inventory.v1.Inventory/ListItems', { method: 'POST' })).status, 404)
      } finally {
        await running.close()
      }
    `,
      ],
      { cwd: fixture, timeout: 15000 },
    )
  } finally {
    await rm(fixture, { force: true, recursive: true })
  }
})
