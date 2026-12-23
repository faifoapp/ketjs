import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserBehavior } from '@faifoapp/ketjs'
import { attachRouter, defineRoute, defineRouter, html, openDocument, redirect } from '@faifoapp/ketjs-view'
import type {
  NavigationMode,
  RouteContext,
  RouteOptions,
  RouteOutcome,
  RouterAdapter,
  RouterVisit,
} from '@faifoapp/ketjs-view'
import { document } from './helpers/dom.ts'

const order = (path: string) =>
  defineRoute({
    path,
    title: () => 'Order',
    load: () => ({ id: 'one' }),
    loading: () => html`<p>Loading</p>`,
    error: () => html`<p>Failed</p>`,
    view: (data) => () => html`<p>${data.id}</p>`,
  })

test('nested routes include parent params, respect order and pass repeated query values', () => {
  const route = defineRoute({
    path: '/companies/{company}',
    children: (company) => [
      company({
        path: '/purchase',
        children: (purchase) => [
          purchase({
            path: '/orders/new',
            accept: ({ query }) => query.get('mode') === 'create',
            load: () => 'new',
            title: () => 'New order',
            loading: () => html`<p>Loading</p>`,
            error: () => html`<p>Failed</p>`,
            view: (data) => () => html`<p>${data.toUpperCase()}</p>`,
          }),
          purchase({
            path: '/orders/{id}',
            title: ({ params, query }) =>
              `${params.company.toUpperCase()}:${params.id}:${query.getAll('tag')}`,
            load: ({ params }) => params.id,
            loading: () => html`<p>Loading</p>`,
            error: () => html`<p>Failed</p>`,
            view: (data) => () => html`<p>${data.toUpperCase()}</p>`,
          }),
        ],
      }),
    ],
  })
  const base = new URL('https://example.test/companies/acme/purchase/')
  assert.equal(route.match(new URL('orders/new?mode=create', base))?.title, 'New order')
  assert.equal(route.match(new URL('orders/new?tag=one&tag=two', base))?.title, 'ACME:new:one,two')
  assert.equal(route.match(new URL('orders/%C3%A9', base))?.title, 'ACME:é:')
  for (const path of ['orders', 'orders/', 'orders/%ff', 'orders/a%2Fb', 'orders/a/'])
    assert.equal(route.match(new URL(path, base)), undefined)
  assert.equal(order('/café/{id}').match(new URL('/caf%C3%A9/1', base))?.title, 'Order')
  for (const path of [
    'orders/{id}',
    '/orders/{id}/{id}',
    '/orders/*',
    '/orders?filter=new',
    '/orders/{id',
    '/orders/:id',
  ])
    assert.throws(() => order(path), /Invalid route pattern/)
})

test('a group index route matches the group path and registration follows the behavior lifetime', () => {
  const route = defineRoute({
    path: '/purchase',
    children: (purchase) => [
      purchase({
        path: '/',
        load: () => null,
        loading: () => html`<p>Loading</p>`,
        error: () => html`<p>Failed</p>`,
        view: () => () => html`<p>Purchase</p>`,
      }),
    ],
  })
  const lifetime = new AbortController()
  let adapter: RouterAdapter | undefined
  let detached = 0
  let connected = false
  const outlet = {
    get isConnected() {
      return connected
    },
  } as Element
  const dispose = attachRouter(
    {
      registerRouter(router) {
        adapter = router
        return () => {
          detached++
        }
      },
    },
    { lifetime: lifetime.signal, outlet: () => outlet, routes: [route] },
  )
  const url = new URL('https://example.test/purchase')
  assert.equal(adapter?.resolve(url), undefined)
  connected = true
  assert.equal(adapter?.resolve(url)?.outlet, outlet)
  assert.equal(adapter?.resolve(new URL('/purchase/', url)), undefined)
  lifetime.abort()
  dispose()
  assert.equal(detached, 1)
})

test('a router behavior resolves its named slot after replacement and forwards the draft guard', () => {
  const beforeLeave = () => false
  const behavior = defineRouter({
    outlet: 'backend.content',
    beforeLeave,
    routes: [order('/orders/{id}')],
  }) satisfies BrowserBehavior
  const slot = (name: string) => ({ isConnected: true, getAttribute: () => name })
  const slots = [slot('backend.header')]
  const lifetime = new AbortController()
  let adapter: RouterAdapter | undefined
  behavior({
    document: { querySelectorAll: () => slots } as unknown as Document,
    lifetime: lifetime.signal,
    navigation: {
      registerRouter(router) {
        adapter = router
        return () => {
          adapter = undefined
        }
      },
    },
  })
  const target = new URL('https://example.test/orders/one')
  assert.equal(adapter?.beforeLeave, beforeLeave)
  assert.equal(adapter?.resolve(target), undefined)
  slots.push(slot('backend.content'))
  assert.equal(adapter?.resolve(target)?.outlet, slots[1])
  slots[1] = slot('backend.content')
  assert.equal(adapter?.resolve(target)?.outlet, slots[1])
  lifetime.abort()
  assert.equal(adapter, undefined)
})

test('a page loads immediately, mounts once, disposes on abort and ignores stale results', async () => {
  const node = document.createElement('main')
  const outlet = Object.assign(node, {
    ownerDocument: document,
    replaceChildren: () => {
      for (const child of [...node.childNodes]) child.remove()
    },
  }) as unknown as Element
  const events: string[] = []
  const pending = Promise.withResolvers<string>()
  const route = defineRoute({
    path: '/orders/{id}',
    load({ params, signal }) {
      events.push('load ' + params.id)
      assert.equal(signal.aborted, false)
      if (params.id === 'late') return pending.promise
      if (params.id === 'denied') throw new Error('Forbidden')
      return params.id
    },
    loading: () => html`<p>Loading</p>`,
    error: (error) => html`<p>${String(error)}</p>`,
    view: (id) => ({
      view: () => html`<p>${id}</p>`,
      mount: ({ lifetime }) => {
        events.push('mount ' + id)
        lifetime.addEventListener('abort', () => events.push('abort'))
      },
      dispose: () => events.push('dispose ' + id),
    }),
  })
  const open = (id: string, lifetime: AbortController) => {
    outlet.replaceChildren()
    return route.match(new URL('/orders/' + id, 'https://example.test'))!.render(outlet, lifetime.signal)
  }
  const late = new AbortController()
  const first = open('late', late)
  assert.deepEqual(events, ['load late'])
  assert.equal(node.innerHTML, '<p>Loading</p>')
  late.abort()
  const ready = new AbortController()
  await open('ready', ready)
  pending.resolve('stale')
  await first
  assert.match(node.innerHTML, /ready/)
  ready.abort()
  assert.deepEqual(events, ['load late', 'load ready', 'mount ready', 'dispose ready', 'abort'])
  const denied = new AbortController()
  await open('denied', denied)
  assert.match(node.innerHTML, /Forbidden/)
  denied.abort()
})

test('a loader answers with a redirect or a document in place of data and learns how it was reached', async () => {
  const node = document.createElement('main')
  const outlet = Object.assign(node, {
    ownerDocument: document,
    replaceChildren: () => {
      for (const child of [...node.childNodes]) child.remove()
    },
  }) as unknown as Element
  const modes: string[] = []
  const route = defineRoute({
    path: '/orders/{id}',
    async load({ params, mode }) {
      modes.push(mode)
      if (params.id === 'old') return redirect(new URL('https://example.test/orders/new'))
      if (params.id === 'denied') return openDocument()
      if (params.id === 'login') return openDocument('/login')
      return { total: 3 }
    },
    loading: () => html`<p>Loading</p>`,
    error: () => html`<p>Failed</p>`,
    // The outcomes are not part of the data a view receives.
    view: (data) => () => html`<p>${data.total.toFixed(1)}</p>`,
  })
  const open = async (id: string, mode?: NavigationMode) => {
    outlet.replaceChildren()
    const lifetime = new AbortController()
    const match = route.match(new URL('/orders/' + id, 'https://example.test'))!
    let outcome: RouteOutcome | undefined
    await match.render(outlet, lifetime.signal, mode && { mode, answer: (value) => (outcome = value) })
    const shown = node.innerHTML
    lifetime.abort()
    return [outcome?.kind, outcome?.url, shown]
  }
  const loading = '<p>Loading</p>'
  assert.deepEqual(await open('old', 'pop'), ['redirect', 'https://example.test/orders/new', loading])
  assert.deepEqual(await open('denied', 'replace'), ['document', undefined, loading])
  assert.deepEqual(await open('login', 'push'), ['document', '/login', loading])
  const [kind, , shown] = await open('1')
  assert.equal(kind, undefined)
  assert.match(String(shown), /3\.0/)
  assert.deepEqual(modes, ['pop', 'replace', 'push', 'push'])
})

test('application data is never taken for a redirect, whatever its fields are called', async () => {
  const node = document.createElement('main')
  const outlet = Object.assign(node, {
    ownerDocument: document,
    replaceChildren: () => {
      for (const child of [...node.childNodes]) child.remove()
    },
  }) as unknown as Element
  // What a redirect looks like once it has been through JSON is still data.
  const copy = JSON.parse(JSON.stringify(redirect('/other'))) as object
  for (const fields of [
    copy,
    { ketRouteOutcome: 'redirect', url: '/other' },
    { kind: 'redirect', url: '/other' },
  ]) {
    const route = defineRoute({
      path: '/orders',
      load: () => ({ ...fields, name: 'Orders' }),
      loading: () => html`<p>Loading</p>`,
      error: () => html`<p>Failed</p>`,
      view: (data) => () => html`<p>${data.name}</p>`,
    })
    const lifetime = new AbortController()
    outlet.replaceChildren()
    await route
      .match(new URL('https://example.test/orders'))!
      .render(outlet, lifetime.signal, { mode: 'push', answer: () => assert.fail('taken for a redirect') })
    assert.match(node.innerHTML, /Orders/)
    lifetime.abort()
  }
})

// Written against 1.2.0-rc.0. It has to keep compiling: every line is a use its types allowed.
test('code written against the first router types keeps compiling and working', async () => {
  type Data = { id: string }
  const url = new URL('https://example.test/orders/1')
  const context: RouteContext<'/orders/{id}'> = {
    url,
    params: { id: '1' },
    query: url.searchParams,
    signal: new AbortController().signal,
  }
  const options: RouteOptions<'/orders/{id}', Data> = {
    path: '/orders/{id}',
    load: ({ params }) => ({ id: params.id }),
    loading: () => html`<p>Loading</p>`,
    error: () => html`<p>Failed</p>`,
    view: (data) => () => html`<p>${data.id}</p>`,
  }
  const data: Data = await options.load(context)
  assert.equal(data.id, '1')
  assert.ok(defineRoute(options).match(url))
  assert.ok(defineRoute<'/orders/{id}', Data>(options).match(url))
  const wrap = <const Path extends string, Value>(page: RouteOptions<Path, Value>) => page.load
  assert.equal(wrap(options), options.load)
  const visit: RouterVisit = { outlet: {} as Element, render: async () => {} }
  const rendered: Promise<void> = visit.render(visit.outlet, context.signal)
  await rendered
  const adapter: RouterAdapter = { resolve: () => visit }
  assert.equal(adapter.resolve(url), visit)
})

test('a download route is matched in order and never rendered', () => {
  const lifetime = new AbortController()
  let adapter: RouterAdapter | undefined
  attachRouter(
    {
      registerRouter(router) {
        adapter = router
        return () => {}
      },
    },
    {
      lifetime: lifetime.signal,
      outlet: () => ({ isConnected: true }) as Element,
      routes: [
        defineRoute({
          path: '/orders/{id}',
          accept: ({ query }) => query.get('format') === 'csv',
          download: true,
        }),
        defineRoute({
          path: '/exports',
          children: (route) => [route({ path: '/{name}', download: true })],
        }),
        order('/orders/{id}'),
      ],
    },
  )
  const at = (path: string) => {
    const url = new URL(path, 'https://example.test')
    return [adapter?.download?.(url), adapter?.resolve(url)?.title]
  }
  assert.deepEqual(at('/orders/1?format=csv'), [true, undefined])
  assert.deepEqual(at('/exports/orders.csv'), [true, undefined])
  assert.deepEqual(at('/orders/1'), [false, 'Order'])
  assert.deepEqual(at('/elsewhere'), [false, undefined])
  lifetime.abort()
})
