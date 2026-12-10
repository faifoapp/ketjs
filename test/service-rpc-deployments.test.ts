import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { bootDeployment, createServiceRpcClient } from '@ketvietlab/ketjs'
import { postgresAdapter } from '@ketvietlab/ketjs-postgres'
import { rpcFixture, tokens } from './fixtures/service-rpc.ts'
import { adminUrl, live } from './postgres-live.ts'

const env = { KET_LOG: 'null', KET_SQLITE: ':memory:' }
const origin = (port: number) => `http://127.0.0.1:${port}`
const rpcPath = '/_ket/service-rpc'
const callerFile = fileURLToPath(new URL('./fixtures/service-rpc-caller.js', import.meta.url))

type Contract = {
  'items.list/v1': { kind: 'query'; input: Record<string, never>; output: { id: string; name: string }[] }
  'items.create/v1': {
    kind: 'command'
    input: { id: string; name: string; cost: string }
    output: { id: string }
  }
}

async function read(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200)
  return await response.json()
}

async function exerciseDeployments(fixture: ReturnType<typeof rpcFixture>) {
  const receiver = await bootDeployment(fixture.receiver, { env, port: 0 })
  let commandAttempts = 0
  let committedResponseStatus: number | undefined
  const proxy = createServer((incoming, outgoing) => {
    const pathname = incoming.url ?? '/'
    const isCommand = pathname.endsWith('/items.create/v1')
    const drop = isCommand && ++commandAttempts === 1
    const upstream = request(
      `${origin(receiver.port)}${pathname}`,
      {
        method: incoming.method,
        headers: incoming.headers,
      },
      (response) => {
        if (drop) {
          response.resume()
          response.once('end', () => {
            committedResponseStatus = response.statusCode
            outgoing.destroy()
          })
          return
        }
        outgoing.writeHead(response.statusCode ?? 502, response.headers)
        response.pipe(outgoing)
      },
    )
    upstream.on('error', () => outgoing.destroy())
    incoming.pipe(upstream)
  })
  let caller: ReturnType<typeof fork> | undefined
  try {
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const address = proxy.address()
    assert(address && typeof address !== 'string')
    caller = fork(callerFile, [origin(address.port)], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    const port = await new Promise<number>((resolve, reject) => {
      caller!.once('error', reject)
      caller!.once('exit', (code) => reject(new Error(`Caller exited before listening (${code})`)))
      caller!.once('message', (message: { port?: unknown }) => {
        if (typeof message.port !== 'number') reject(new Error('Caller did not send its listen port'))
        else resolve(message.port)
      })
    })
    const callerOrigin = origin(port)
    assert.deepEqual(await read(`${callerOrigin}/local`), [{ id: 'local-id', text: 'caller-only' }])
    const lost = (await read(`${callerOrigin}/send`)) as { ok: boolean; error: { code: string } }
    assert.equal(lost.ok, false)
    assert.equal(lost.error.code, 'unavailable')
    assert.equal(
      committedResponseStatus,
      200,
      'the receiver finished before the relay dropped its first response',
    )
    assert.equal(commandAttempts, 1, 'the client did not retry a command without an explicit second call')
    assert.deepEqual(await read(`${callerOrigin}/received`), {
      ok: true,
      value: [{ id: 'delivered-item', name: 'Tea' }],
    })
    assert.deepEqual(await read(`${callerOrigin}/send`), { ok: true, value: { id: 'delivered-item' } })
    assert.equal(commandAttempts, 2)
    const values = await receiver.tenants.with('north', ({ adapter }) =>
      adapter.all('SELECT "id", "name", "companyId" FROM "inventory_item"'),
    )
    assert.deepEqual(
      values.map((row) => ({ ...row })),
      [{ id: 'delivered-item', name: 'Tea', companyId: 'company-a' }],
    )
    const client = createServiceRpcClient<Contract>({
      otherCompany: { url: origin(receiver.port), credential: tokens.otherCompany, allowInsecureHttp: true },
      otherTenant: { url: origin(receiver.port), credential: tokens.south, allowInsecureHttp: true },
      denied: { url: origin(receiver.port), credential: tokens.denied, allowInsecureHttp: true },
    })
    assert.deepEqual(await client.call('otherCompany', 'items.list/v1', {}), { ok: true, value: [] })
    assert.deepEqual(await client.call('otherTenant', 'items.list/v1', {}), { ok: true, value: [] })
    const denied = await client.call('denied', 'items.list/v1', {})
    assert.equal(denied.ok ? 'unexpected success' : denied.error.code, 'permission_denied')
    assert.deepEqual(await read(`${callerOrigin}/local`), [{ id: 'local-id', text: 'caller-only' }])
  } finally {
    if (caller && caller.exitCode === null && caller.signalCode === null) {
      const exiting = once(caller, 'exit')
      if (caller.connected) caller.send('close')
      else caller.kill()
      const force = globalThis.setTimeout(() => caller?.kill('SIGKILL'), 3000)
      try {
        await exiting
      } finally {
        clearTimeout(force)
      }
    }
    const closed = new Promise<void>((resolve) => proxy.close(() => resolve()))
    proxy.closeAllConnections()
    await closed
    await receiver.close()
  }
}

test('Experiment Service RPC deploys independently and replays a lost response on SQLite', async () => {
  await exerciseDeployments(rpcFixture())
})

test(
  'Experiment Service RPC commits the same receipt and data on live PostgreSQL',
  process.env.KET_RPC_LIVE_REQUIRED === '1' ? {} : live,
  async () => {
    const admin = postgresAdapter(adminUrl.toString())
    const databases = new Map<string, string>()
    try {
      await admin.open()
      for (const tenant of ['north', 'south']) {
        const database = `rpc_${tenant}_${randomUUID().replaceAll('-', '')}`
        await admin.exec(`CREATE DATABASE "${database}"`)
        databases.set(tenant, database)
      }
      await exerciseDeployments(
        rpcFixture({
          open: (key) => {
            const database = databases.get(key)
            assert(database)
            const url = new URL(adminUrl)
            url.pathname = `/${database}`
            return postgresAdapter(url.toString())
          },
        }),
      )
    } finally {
      try {
        for (const name of databases.values()) await admin.exec(`DROP DATABASE "${name}" WITH (FORCE)`)
      } finally {
        await admin.close()
      }
    }
  },
)

test('Experiment HTTP returns a server deadline and honours client cancellation without undoing a command', async (t) => {
  let entered = Promise.withResolvers<void>()
  let release = Promise.withResolvers<void>()
  const fixture = rpcFixture({
    beforeWrite: () => {
      entered.resolve()
      return release.promise
    },
  })
  const receiver = await bootDeployment(fixture.receiver, { env, port: 0 })
  let closing: Promise<void> | undefined
  t.after(async () => {
    release.resolve()
    await (closing ??= receiver.close())
  })
  const at = origin(receiver.port)
  const input = { id: 'timed-item', name: 'Tea', cost: '2.50' }
  const raw = fetch(`${at}${rpcPath}/items.create/v1`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tokens.north}`,
      'content-type': 'application/json',
      'idempotency-key': 'deadline-key',
      'x-ket-rpc-deadline': String(Date.now() + 1000),
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(5000),
  })
  await Promise.race([entered.promise, raw.then(() => assert.fail('Server never entered the command'))])
  const expired = await raw
  assert.equal(expired.status, 504)
  assert.equal(((await expired.json()) as { error: { code: string } }).error.code, 'deadline_exceeded')
  release.resolve()
  const client = createServiceRpcClient<Contract>({
    inventory: { url: at, credential: tokens.north, allowInsecureHttp: true },
  })
  for (let attempt = 0; ; attempt++) {
    const replay = await client.call('inventory', 'items.create/v1', input, {
      idempotencyKey: 'deadline-key',
    })
    if (replay.ok) break
    assert.equal(replay.error.code, 'idempotency_in_flight')
    assert(attempt < 30, 'deadline command did not settle')
    await setTimeout(10)
  }
  entered = Promise.withResolvers<void>()
  release = Promise.withResolvers<void>()
  const controller = new AbortController()
  const cancelled = client.call(
    'inventory',
    'items.create/v1',
    { ...input, id: 'cancelled-item' },
    {
      idempotencyKey: 'cancel-key',
      signal: controller.signal,
    },
  )
  await Promise.race([entered.promise, cancelled.then(() => assert.fail('Server never entered the command'))])
  controller.abort()
  const outcome = await cancelled
  assert.equal(outcome.ok ? 'unexpected success' : outcome.error.code, 'cancelled')
  release.resolve()
  closing = receiver.close()
  const draining = await receiver.serviceRpc!.dispatch({
    name: 'items.list',
    version: 1,
    credential: tokens.north,
    input: {},
  })
  assert.equal(draining.ok ? 'unexpected success' : draining.error.code, 'unavailable')
  await closing
})
