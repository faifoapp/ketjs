import { defineDeployment, defineModule, sqliteAdapter } from '@faifoapp/ketjs'
import { postgresAdapter } from '@faifoapp/ketjs-postgres'
import { Benchmark } from './benchmark_pb.mjs'

export const protocols = ['http-json', 'connect-json', 'grpc-protobuf']
export const workloads = {
  'echo-small': { method: 'echo', payloadBytes: 32 },
  'echo-representative': { method: 'echo', payloadBytes: 2048 },
  'pg-read': { method: 'read', payloadBytes: 2048, postgres: true },
  'pg-command': { method: 'write', payloadBytes: 2048, postgres: true },
}
export const seedCount = 1024
export const postgresPool = 8
export const maxInFlight = 128
export const receiverTimeoutMs = 2000
export const tenant = 'benchmark-tenant'
export const credential = 'local-benchmark-fixture'
const caller = { id: 'benchmark-caller' }
const company = 'benchmark-company'
const fields = { id: 'id', payload: 'text' }
const operation = (method) => `catalogue.${method}`
const mapping = { id: { number: 1 }, payload: { number: 2 } }

export const bindings = ['echo', 'read', 'write'].map((method) => ({
  method: Benchmark.method[method],
  name: operation(method),
  version: 1,
  input: method === 'read' ? { id: mapping.id } : mapping,
  output: { kind: 'one', fields: mapping },
}))
export const signature = (method) => `${operation(method)}/v1`

const readId = (index) => `seed-${String(index % seedCount).padStart(4, '0')}`
const synth = (bytes, index) => String.fromCharCode(65 + (index % 26)).repeat(bytes)
export function fixture(workload, index, phase) {
  const { method, payloadBytes } = workloads[workload]
  const id = method === 'read' ? readId(index) : `${phase}-${String(index).padStart(9, '0')}`
  const payload = synth(payloadBytes, method === 'read' ? index % seedCount : index)
  return {
    method,
    input: method === 'read' ? { id } : { id, payload },
    expected: { id, payload },
    correlationId: `${phase}-${index}`,
    idempotencyKey: method === 'write' ? id : undefined,
    traceparent: `00-${(index + 1).toString(16).padStart(32, '0')}-0000000000000001-00`,
  }
}

export function receiver(database, recordDb) {
  const timedDb = async (fn) => {
    const before = performance.now()
    try {
      return await fn()
    } finally {
      recordDb(performance.now() - before)
    }
  }
  const catalogue = defineModule({
    name: 'catalogue',
    ...(database ? { models: { Item: { scope: 'company', fields } } } : {}),
    functions: {
      echo: {
        exposure: 'internal',
        input: fields,
        output: fields,
        returns: 'one',
        handler: (_ctx, input) => input,
      },
      ...(database
        ? {
            read: {
              exposure: 'internal',
              input: { id: 'id' },
              output: fields,
              returns: 'one',
              effects: ['read:catalogue.Item'],
              handler: (ctx, { id }) =>
                timedDb(async () => (await ctx.db.select('catalogue.Item', { id }))[0]),
            },
            write: {
              exposure: 'internal',
              input: fields,
              output: fields,
              returns: 'one',
              effects: ['write:catalogue.Item'],
              transactional: true,
              idempotent: true,
              handler: async (ctx, input) => {
                await timedDb(() => ctx.db.insert('catalogue.Item', input))
                return input
              },
            },
          }
        : {}),
    },
  })
  const selected = database ? bindings : bindings.slice(0, 1)
  return {
    selected,
    deployment: defineDeployment({
      name: 'service_rpc_benchmark_receiver',
      headless: true,
      companies: true,
      modules: [catalogue],
      serve: {
        tenants: {
          resolve: () => null,
          list: async () => [tenant],
          open: () =>
            database ? postgresAdapter(database, { max: postgresPool }) : sqliteAdapter(':memory:'),
          idleMs: 60_000,
        },
      },
      serviceRpc: {
        experiment: true,
        maxInFlight,
        maxTimeoutMs: receiverTimeoutMs,
        operations: selected.map(({ method, name, version }) => ({
          name,
          version,
          fn: operation(method.localName),
          kind: method.localName === 'write' ? 'command' : 'query',
        })),
        authenticate: (value) => (value === credential ? caller : null),
        authorize: () => ({ tenant, company, allow: selected.map(({ name }) => name) }),
      },
    }),
  }
}

export async function seed(app) {
  await app.tenants.with(tenant, ({ adapter }) =>
    adapter.exec(`
      INSERT INTO catalogue_item (id, "companyId", payload)
      SELECT 'seed-' || lpad(i::text, 4, '0'), '${company}', repeat(chr(65 + i % 26), 2048)
      FROM generate_series(0, ${seedCount - 1}) AS i
      UNION ALL SELECT 'shadow-item', 'other-company', 'must not leak';
      ANALYZE catalogue_item;
    `),
  )
}
