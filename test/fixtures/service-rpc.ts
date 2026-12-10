import { defineDeployment, defineModule, sqliteAdapter } from '@ketvietlab/ketjs'
import type { Adapter, DeploymentSpec, ServiceRpcGrant, ServiceRpcSpec } from '@ketvietlab/ketjs'

export const tokens = {
  north: 'fixture-north',
  south: 'fixture-south',
  otherCompany: 'fixture-other-company',
  denied: 'fixture-denied',
  unknownTenant: 'fixture-unknown-tenant',
} as const

export function rpcFixture(
  o: {
    open?: (key: string) => Adapter | Promise<Adapter>
    beforeWrite?: () => Promise<void>
    serviceRpc?: Partial<ServiceRpcSpec>
  } = {},
) {
  const leases: string[] = []
  const allowed = ['inventory.list', 'inventory.create']
  const claims = new Map<string, ServiceRpcGrant>([
    [tokens.north, { tenant: 'north', company: 'company-a', allow: allowed }],
    [tokens.south, { tenant: 'south', company: 'company-a', allow: allowed }],
    [tokens.otherCompany, { tenant: 'north', company: 'company-b', allow: allowed }],
    [tokens.denied, { tenant: 'north', company: 'company-a', allow: [] }],
    [tokens.unknownTenant, { tenant: 'unknown', company: 'company-a', allow: allowed }],
  ])
  const inventory = defineModule({
    name: 'inventory',
    models: { Item: { scope: 'company', fields: { id: 'id', name: 'text', cost: 'decimal' } } },
    functions: {
      list: {
        exposure: 'internal',
        input: { limit: 'int?' },
        output: { id: 'id', name: 'text' },
        returns: 'many',
        effects: ['read:inventory.Item'],
        handler: async (ctx, input) =>
          (await ctx.db.select('inventory.Item')).slice(0, (input['limit'] as number | null) ?? 50),
      },
      create: {
        exposure: 'internal',
        input: { id: 'id', name: 'text', cost: 'decimal' },
        output: { id: 'id' },
        returns: 'one',
        effects: ['write:inventory.Item'],
        transactional: true,
        idempotent: true,
        handler: async (ctx, input) => {
          await o.beforeWrite?.()
          await ctx.db.insert('inventory.Item', input)
          return { id: input['id'], ignored: 'not public' }
        },
      },
      unprojected: { input: {}, returns: 'one', handler: () => ({ unsafe: 'not public' }) },
      notPublished: {
        exposure: 'internal',
        input: {},
        returns: 'none',
        handler: () => {
          throw new Error('This function must never reach the dispatcher')
        },
      },
    },
  })
  const receiver: DeploymentSpec = defineDeployment({
    name: 'rpc_inventory_receiver',
    headless: true,
    companies: true,
    modules: [inventory],
    serviceRpc: {
      experiment: true,
      operations: [
        { name: 'items.list', version: 1, fn: 'inventory.list', kind: 'query' },
        { name: 'items.create', version: 1, fn: 'inventory.create', kind: 'command' },
      ],
      authenticate: (credential) =>
        claims.has(credential) ? { id: credential.replace('fixture-', 'service-') } : null,
      authorize: (identity) => claims.get(identity.id.replace('service-', 'fixture-')) ?? null,
      ...o.serviceRpc,
    },
    serve: {
      tenants: {
        resolve: () => null,
        list: async () => ['north', 'south'],
        open: (key) => {
          leases.push(key)
          return o.open?.(key) ?? sqliteAdapter(':memory:')
        },
      },
    },
  })
  return { receiver, leases }
}
