import {
  bootDeployment,
  createServiceRpcClient,
  defineDeployment,
  defineModule,
  json,
} from '@ketvietlab/ketjs'
import type { BootedDeployment } from '@ketvietlab/ketjs'
import { tokens } from './service-rpc.ts'

type Inventory = {
  'items.list/v1': { kind: 'query'; input: Record<string, never>; output: { id: string; name: string }[] }
  'items.create/v1': {
    kind: 'command'
    input: { id: string; name: string; cost: string }
    output: { id: string }
  }
}

const remote = process.argv[2]
if (!remote || !process.send) throw new Error('Run this fixture from the Service RPC integration test')
const client = createServiceRpcClient<Inventory>({
  inventory: {
    url: remote,
    credential: tokens.north,
    allowInsecureHttp: true,
  },
})
const app: BootedDeployment = await bootDeployment(
  defineDeployment({
    name: 'rpc_inventory_caller',
    headless: true,
    modules: [
      defineModule({
        name: 'caller',
        models: { Note: { scope: 'shared', fields: { id: 'id', text: 'text' } } },
      }),
    ],
    serve: {
      routes: () => ({
        '/send': async () =>
          json(
            await client.call(
              'inventory',
              'items.create/v1',
              { id: 'delivered-item', name: 'Tea', cost: '2.50' },
              { idempotencyKey: 'send-one-item' },
            ),
          ),
        '/received': async () => json(await client.call('inventory', 'items.list/v1', {})),
        '/local': async () => json(await app.adapter!.all('SELECT "id", "text" FROM "caller_note"')),
      }),
    },
  }),
  { port: 0, env: { KET_LOG: 'null', KET_SQLITE: ':memory:' } },
)
await app.adapter!.run('INSERT INTO "caller_note" ("id", "text") VALUES (?, ?)', ['local-id', 'caller-only'])
process.send({ port: app.port })

let closing: Promise<void> | undefined
const close = () => {
  closing ??= app.close().finally(() => {
    if (process.connected) process.disconnect?.()
  })
  return closing
}
process.once('message', () => void close())
process.once('disconnect', () => void close())
