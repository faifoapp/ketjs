import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserBehavior } from '@faifoapp/ketjs'
import { attachRouter, defineRoute, defineRouter, html } from '@faifoapp/ketjs-view'
import type { RouterAdapter } from '@faifoapp/ketjs-view'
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
