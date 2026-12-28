import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import type { Adapter } from '@faifoapp/ketjs'
import { postgresAdapter } from '@faifoapp/ketjs-postgres'
import { notificationHub } from '../packages/ketjs/src/server/notify.ts'
import { adminUrl, live } from './postgres-live.ts'

/**
 * A socket's close hook starts its unsubscribe and nobody waits for it, as the
 * documented route does. Closing the database takes the listener's connection away
 * first, so the driver refuses the UNLISTEN, and the refusal used to end the
 * process with code 1 before the last records were flushed.
 */

const ket = import.meta.resolve('@faifoapp/ketjs')
const ketPostgres = import.meta.resolve('@faifoapp/ketjs-postgres')

const program = `
import { defineDeployment, defineModule, serveDeployment, sqliteAdapter, text, websocket } from ${JSON.stringify(ket)}
import { postgresAdapter } from ${JSON.stringify(ketPostgres)}

const open = () => {
  if (process.env.TEST_PG) return postgresAdapter(process.env.TEST_PG)
  const adapter = sqliteAdapter(':memory:')
  let closed = false
  // What the postgres driver does: a listener that outlives its connection is refused.
  adapter.notifications = {
    publish: async () => {},
    subscribe: async (_channel, _onMessage, onReady) => {
      onReady?.()
      return async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        if (closed) throw new Error('write CONNECTION_ENDED')
      }
    },
  }
  const close = adapter.close
  adapter.close = async () => {
    closed = true
    await close.call(adapter)
  }
  return adapter
}
const live = defineModule({
  name: 'live',
  routes: {
    '/live': {
      anonymous: true,
      handler: (ctx) => async (_url, request) => {
        if (!request.headers.upgrade) return text('ok')
        let stop = async () => {}
        return websocket({
          async open(peer) {
            stop = await ctx.subscribe('order_changed', () => {}, undefined, request)
            peer.send('listening')
          },
          close: () => void stop(),
        })
      },
    },
  },
})
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const booted = await serveDeployment(
  defineDeployment({
    name: 'live_app',
    headless: true,
    modules: [live],
    serve: {
      ...(process.env.TEST_TENANTS
        ? { tenants: { resolve: () => 'acme', list: async () => ['acme'], open } }
        : { openStore: async () => { const adapter = open(); await adapter.open(); return adapter } }),
      openLog: () => ({
        name: 'test',
        write: (records) => { if (records.some((record) => record.event === 'shutdown')) say({ event: 'shutdown' }) },
        // Slow enough that a process ended by the refused UNLISTEN never gets here.
        flush: async () => {
          await new Promise((resolve) => setTimeout(resolve, 100))
          say({ event: 'flushed' })
        },
      }),
    },
  }),
  { env: { KET_HOST: '127.0.0.1' }, port: 0 },
)
say({ event: 'port', port: booted.port })
`

const stopWithOpenSockets = async (t: TestContext, env: Record<string, string>): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), 'ket-notify-shutdown-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'server.mjs')
  writeFileSync(file, program)
  const child = spawn(process.execPath, [file], { env: { ...process.env, ...env }, stdio: 'pipe' })
  t.after(() => child.kill('SIGKILL'))
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const exited = once(child, 'close')
  const events: string[] = []
  const port = await new Promise<number>((resolve, reject) => {
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.startsWith('{')) return
      const message = JSON.parse(line) as { event: string; port?: number }
      events.push(message.event)
      if (message.port) resolve(message.port)
    })
    child.once('exit', () => reject(new Error(`the server did not start: ${stderr}`)))
  })
  const sockets = await Promise.all(
    Array.from({ length: 3 }, async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/live`)
      const left = new Promise<number>((resolve) => {
        socket.addEventListener('close', (event) => resolve(event.code))
      })
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener('message', () => resolve())
        socket.addEventListener('error', () => reject(new Error('the socket did not open')))
      })
      return { left }
    }),
  )
  child.kill('SIGTERM')
  const [code, signal] = await exited
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, stderr)
  assert.deepEqual(await Promise.all(sockets.map((each) => each.left)), [1001, 1001, 1001])
  assert.deepEqual(events, ['port', 'shutdown', 'flushed'])
}

test('SIGTERM with subscribed sockets open exits 0 after the last log flush', (t) =>
  stopWithOpenSockets(t, {}))

test('SIGTERM with sockets subscribed to a tenant database exits 0 after the last log flush', (t) =>
  stopWithOpenSockets(t, { TEST_TENANTS: '1' }))

test(
  'SIGTERM with sockets subscribed through PostgreSQL exits 0 after the last log flush',
  live,
  async (t) => {
    const name = `notify_shutdown_${randomUUID().replaceAll('-', '')}`
    const admin = postgresAdapter(adminUrl.toString())
    await admin.open()
    try {
      await admin.exec(`CREATE DATABASE "${name}"`)
      const url = new URL(adminUrl)
      url.pathname = `/${name}`
      await stopWithOpenSockets(t, { TEST_PG: url.toString() })
      await stopWithOpenSockets(t, { TEST_PG: url.toString(), TEST_TENANTS: '1' })
    } finally {
      await admin.exec(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      await admin.close()
    }
  },
)

test('a listener has left the hub even when the database refuses to stop listening', async () => {
  let started = 0
  const deliver: Array<(payload: string) => void> = []
  const adapter = {
    notifications: {
      publish: async () => {},
      subscribe: async (_channel: string, onMessage: (payload: string) => void) => {
        started += 1
        deliver.push(onMessage)
        return async () => {
          throw new Error('connection lost')
        }
      },
    },
  } as unknown as Adapter
  const heard: string[] = []
  const hub = notificationHub(adapter)
  const stop = await hub.subscribe('order_changed', (payload) => heard.push(`first ${payload}`))
  await stop()
  deliver[0]?.('o1')
  await hub.subscribe('order_changed', (payload) => heard.push(`second ${payload}`))
  deliver[1]?.('o2')
  assert.equal(started, 2, 'the channel was listened to again')
  assert.deepEqual(heard, ['second o2'])
})
