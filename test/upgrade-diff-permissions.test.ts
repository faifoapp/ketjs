import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compose, defineModule, diffManifests, text } from '@faifoapp/ketjs'
import type { FnSpec, ModuleSpec } from '@faifoapp/ketjs'

/**
 * An upgrade can widen who may call a function, or what a call may do, without a
 * single grant changing. The diff reported none of it: a function becoming
 * anonymous, moving from internal to HTTP, being offered to agents, gaining a
 * write effect, or a bundle granting more all produced findings = [].
 */
const models = { Order: { scope: 'company' as const, fields: { id: 'id', note: 'text?' } } }
const shop = (fn: Partial<FnSpec>, extra: Partial<ModuleSpec> = {}) =>
  compose(
    [
      defineModule({
        name: 'shop',
        models,
        functions: { place: { input: {}, effects: ['read:shop.Order'], handler: () => null, ...fn } },
        ...extra,
      }),
    ],
    { headless: true, companies: true },
  )
const codes = (before: ReturnType<typeof shop>, after: ReturnType<typeof shop>) =>
  diffManifests(before, after).map((item) => `${item.severity}:${item.code}`)

test('upgrade diff: widening who may call a function is reported', () => {
  const base = shop({ exposure: 'internal' })
  assert.deepEqual(codes(base, shop({ exposure: 'internal', anonymous: true })), ['risky:ANONYMOUS_GAINED'])
  assert.deepEqual(codes(base, shop({ exposure: 'http' })), ['risky:FUNCTION_HTTP_EXPOSED'])
  assert.deepEqual(codes(base, shop({ exposure: 'internal', agent: true })), ['risky:AGENT_GAINED'])
  assert.deepEqual(
    codes(base, shop({ exposure: 'internal', effects: ['read:shop.Order', 'write:shop.Order'] })),
    ['risky:EFFECTS_WIDENED'],
  )
  assert.deepEqual(codes(base, shop({ exposure: 'internal' })), [], 'an unchanged function has no findings')
})

test('upgrade diff: a new anonymous function and a widened bundle are reported', () => {
  const handler = () => null
  const permissions = (grants: string[]) => ({
    posture: 'permission-bearing' as const,
    owner: 'shop',
    bundles: { 'shop.view': { labels: { en: 'View shop' } } },
    functions: Object.fromEntries(
      grants.map((fn) => [fn, { risk: 'read' as const, bundles: ['shop.view'], owner: 'shop' }]),
    ),
    exemptions: {},
  })
  const before = compose(
    [
      defineModule({
        name: 'shop',
        functions: { list: { handler } },
        permissions: permissions(['shop.list']),
      }),
    ],
    { headless: true, companies: true },
  )
  const after = compose(
    [
      defineModule({
        name: 'shop',
        functions: { list: { handler }, export: { handler }, hook: { anonymous: true, handler } },
        permissions: {
          ...permissions(['shop.list', 'shop.export']),
          exemptions: { 'shop.hook': { reason: 'anonymous', authority: 'signed webhook' } },
        },
      }),
    ],
    { headless: true, companies: true },
  )
  assert.deepEqual(codes(before, after).sort(), ['risky:BUNDLE_WIDENED', 'risky:FUNCTION_ADDED_ANONYMOUS'])
  assert.match(
    diffManifests(before, after).find((item) => item.code === 'BUNDLE_WIDENED')?.message ?? '',
    /shop\.view.*shop\.export/,
  )
})

test('upgrade diff: a retyped or newly required input and a removed or retyped output are breaking', () => {
  const was = { input: { qty: 'int', note: 'text?' }, output: { id: 'id', total: 'decimal' } }
  const base = shop(was)
  const changed = (fn: Partial<FnSpec>) => codes(base, shop({ ...was, ...fn }))
  assert.deepEqual(changed({ input: { qty: 'text', note: 'text?' } }), ['breaking:INPUT_TYPE_CHANGED'])
  assert.deepEqual(changed({ input: { qty: 'int', note: 'text' } }), ['breaking:INPUT_NOW_REQUIRED'])
  assert.deepEqual(changed({ input: { qty: 'int?', note: 'text?' } }), [], 'accepting less input is safe')
  assert.deepEqual(changed({ output: { id: 'id' } }), ['breaking:OUTPUT_REMOVED'])
  assert.deepEqual(changed({ output: { id: 'id', total: 'float' } }), ['breaking:OUTPUT_TYPE_CHANGED'])
  assert.deepEqual(changed({ output: { id: 'id', total: 'decimal?' } }), ['breaking:OUTPUT_TYPE_CHANGED'])
  assert.deepEqual(changed({ output: { id: 'id', total: 'decimal', extra: 'text' } }), [])
  assert.deepEqual(
    codes(shop({ ...was, output: { id: 'id?' } }), shop({ ...was, output: { id: 'id' } })),
    [],
    'an output that is always present satisfies a reader that allowed for null',
  )
})

test('upgrade diff: a retyped or newly required job input is breaking', () => {
  const job = (input: Record<string, string>) =>
    shop({}, { jobs: { send: { idempotent: true, input, effects: [], handler: async () => {} } } })
  const base = job({ order: 'id', copies: 'int?' })
  assert.deepEqual(codes(base, job({ order: 'int', copies: 'int?' })), ['breaking:JOB_INPUT_TYPE_CHANGED'])
  assert.deepEqual(codes(base, job({ order: 'id', copies: 'int' })), ['breaking:JOB_INPUT_NOW_REQUIRED'])
  assert.deepEqual(codes(base, job({ order: 'id?', copies: 'int?' })), [])
})

test('upgrade diff: removed routes and routes open to anonymous callers are reported', () => {
  const handler = () => async () => text('ok')
  const site = (routes: ModuleSpec['routes']) => shop({}, { routes })
  const base = site({ '/': handler, '/orders/{id}': handler })
  assert.deepEqual(codes(base, site({ '/': handler })), ['breaking:ROUTE_REMOVED'])
  assert.deepEqual(
    codes(base, site({ '/': handler, '/orders/{order}': handler })),
    [],
    'a renamed parameter still answers the same URLs',
  )
  assert.deepEqual(codes(base, site({ '/': handler, '/orders/{order}': { anonymous: true, handler } })), [
    'risky:ROUTE_ANONYMOUS_GAINED',
  ])
  assert.deepEqual(
    codes(base, site({ '/': handler, '/orders/{id}': handler, '/help': { anonymous: true, handler } })),
    ['risky:ROUTE_ADDED_ANONYMOUS'],
  )
  assert.deepEqual(codes(base, site({ '/': handler, '/orders/{id}': handler, '/new': handler })), [])
  const { routes: _routes, ...older } = base
  assert.deepEqual(
    diffManifests(older as typeof base, site({ '/help': { anonymous: true, handler } })).map((i) => i.code),
    ['ROUTE_ADDED_ANONYMOUS'],
    'a snapshot without routes still compares',
  )
})
