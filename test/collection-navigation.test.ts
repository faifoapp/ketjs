import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compose, createKetServer, sqliteAdapter } from '@faifoapp/ketjs'
import type { BrowserNavigation } from '@faifoapp/ketjs'
import type { RouterAdapter } from '@faifoapp/ketjs-view'

type Options = NonNullable<Parameters<BrowserNavigation['navigate']>[1]> & { context?: unknown }
type Navigate = (href: string, mode?: string, scroll?: number[] | null, options?: Options) => Promise<void>

// Execute the published bootstrap's navigation functions, with deterministic IO.
// This catches request/history ordering and cancellation without a second router.
const runtime = (source: string) => {
  const calls: string[] = []
  const location = Object.assign(new URL('http://example.test/orders?q=old'), {
    reload: () => calls.push('reload ' + location.href),
  })
  const events: string[] = []
  const completions: Array<{ url: string; mode: string }> = []
  const attributes = new Set<string>()
  const outlet = {
    replaceChildren: () => events.push('clear'),
    matches: () => true,
    hasAttribute: () => true,
    focus: () => events.push('focus'),
  } as unknown as Element
  const viewport = { id: 'table', scrollLeft: 140, scrollTop: 60 }
  let click!: (event: Event) => void
  const document = {
    body: {},
    addEventListener(name: string, listener: typeof click) {
      assert.equal(name, 'click')
      click = listener
    },
    dispatchEvent: (_event: Event) => true,
    activeElement: null as unknown,
    documentElement: {
      setAttribute: (name: string) => attributes.add(name),
      removeAttribute: (name: string) => attributes.delete(name),
    },
    querySelectorAll: () => [viewport],
    querySelector: (path: string) =>
      path === '[data-ket-slot]' ? outlet : path === '#sort' ? sort : path === '#table' ? viewport : null,
    getElementById: (id: string) => (id === 'row=service-1' ? row : null),
  }
  const row = {
    focused: false,
    scrolled: false,
    focus: () => {
      row.focused = true
      document.activeElement = row
    },
    scrollIntoView: () => {
      row.scrolled = true
    },
  }
  const sort = {
    id: 'sort',
    localName: 'a',
    rel: 'next',
    directionAttribute: 'rel',
    getAttribute: (name: string): string | null => (name === sort.directionAttribute ? sort.rel : null),
    getClientRects: () => [1],
    focus: () => {
      document.activeElement = sort
    },
  }
  document.activeElement = sort
  const window = {
    navigation: undefined as { currentEntry: { index: number } } | undefined,
    scrollX: 0,
    scrollY: 200,
    scrollTo: (x: number, y: number) => {
      window.scrollX = x
      window.scrollY = y
    },
  }
  const states: Array<{ url: string; state: unknown }> = []
  const traversals: number[] = []
  const history = {
    state: {} as Record<string, unknown>,
    go: (delta: number) => traversals.push(delta),
    replaceState: (state: Record<string, unknown>, _title: string, url: string) => {
      history.state = state
      location.href = new URL(url, location).href
    },
    pushState: (state: Record<string, unknown>, _title: string, url: string) => {
      states.push({ state, url })
      history.state = state
      location.href = url
    },
  }
  let fetcher = async (_url: URL, _init: RequestInit): Promise<Response> => new Response('rows')
  let applications = 0
  let applied: Response | undefined
  const requireActive = (signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException('Navigation aborted', 'AbortError')
  }
  let syncBehaviors = async () => {}
  const applyResponse = async (response: Response, signal: AbortSignal, onApplied?: () => void) => {
    requireActive(signal)
    applications++
    applied = response
    document.activeElement = document.body
    viewport.scrollLeft = viewport.scrollTop = 0
    onApplied?.()
    await syncBehaviors()
    requireActive(signal)
    return []
  }
  const code =
    source.slice(source.indexOf('const routers = []'), source.indexOf('const requireActive = ')) +
    source.slice(source.indexOf('let active = null'), source.indexOf("document.addEventListener('submit'"))
  assert.ok(code.includes('const navigate = '))
  const runtime = new Function(
    'document',
    'window',
    'location',
    'history',
    'fetch',
    'applyResponse',
    'requireActive',
    'event',
    'hardNavigate',
    'fragmentsType',
    'buildId',
    'CSS',
    'islands',
    'loadPlaced',
    'syncBehaviors',
    `${code}\nreturn { navigate, registerRouter, popPage }`,
  )(
    document,
    window,
    location,
    history,
    (url: URL, init: RequestInit) => fetcher(url, init),
    applyResponse,
    requireActive,
    (name: string, detail: { url: string; mode: string }) => {
      events.push(name)
      if (name === 'ket:navigation-complete') completions.push(detail)
    },
    (url: string) => calls.push(url),
    'text/vnd.ket.fragments+html',
    'test-build',
    { escape: (value: string) => value },
    { dispose: () => events.push('dispose SSR islands'), mount: () => events.push('mount placed islands') },
    async () => {},
    () => syncBehaviors(),
  ) as {
    navigate: Navigate
    registerRouter(router: RouterAdapter): () => void
    popPage(pop: { state: unknown }): void
  }
  return {
    ...runtime,
    traversals,
    async click(href: string) {
      const anchor = { href: new URL(href, location).href, closest: () => null, hasAttribute: () => false }
      const event = Object.assign(new Event('click', { cancelable: true }), { button: 0 })
      Object.defineProperty(event, 'target', { value: { closest: () => anchor } })
      click(event)
      await new Promise<void>((resolve) => setImmediate(resolve))
      return event.defaultPrevented
    },
    pop(url: string, state: Record<string, unknown>) {
      history.state = state
      location.href = url
      runtime.popPage({ state })
    },
    outlet,
    location,
    history,
    states,
    calls,
    events,
    completions,
    row,
    attributes,
    document,
    sort,
    window,
    viewport,
    applications: () => applications,
    applied: () => applied,
    behaviors: (fn: typeof syncBehaviors) => {
      syncBehaviors = fn
    },
    fetch: (fn: typeof fetcher) => {
      fetcher = fn
    },
  }
}

// Give the shell and an independent list owner one shared stack. A push after Back
// drops the forward branch, so a stale history.go distance becomes observable.
function session(source: string, native: boolean) {
  const app = runtime(source)
  const { history, location } = app
  const api = Object.assign(new EventTarget(), { currentEntry: { index: 0 } })
  if (native) app.window.navigation = api
  const entries = [{ url: location.href, state: history.state }]
  const changed = (navigationType: string) =>
    api.dispatchEvent(Object.assign(new Event('currententrychange'), { navigationType }))
  const write = (push: boolean) => (state: Record<string, unknown>, _title: string, url: string) => {
    location.href = new URL(url, location).href
    history.state = state
    if (push) {
      api.currentEntry.index++
      entries.length = api.currentEntry.index
    }
    entries[api.currentEntry.index] = { url: location.href, state }
    changed(push ? 'push' : 'replace')
  }
  history.pushState = write(true)
  history.replaceState = write(false)
  const nativeHash = async (hash: string, replace = false) => {
    // A browser fragment navigation fires currententrychange before popstate.
    // Bypass any history method observers, as a real location.hash write would.
    write(!replace)({}, '', hash)
    app.pop(location.href, history.state)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const back = async (distance = 1) => {
    app.traversals.push(-distance)
    let moves = 0
    while (app.traversals.length) {
      assert.ok(++moves <= 3, 'one Back can restore and replay at most once')
      api.currentEntry.index += app.traversals.shift()!
      const entry = entries[api.currentEntry.index]
      assert.ok(entry, 'history.go must stay inside the surviving branch')
      location.href = entry.url
      history.state = entry.state
      changed('traverse')
      app.pop(entry.url, entry.state)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  return { ...app, entries, back, nativeHash }
}

test('collection navigation uses the shared bootstrap for every route', async (t) => {
  const adapter = sqliteAdapter()
  await adapter.open()
  const server = await createKetServer({ manifest: compose([]), adapter })
  const port = await server.listen(0)
  try {
    const source = await fetch(`http://127.0.0.1:${port}/_ket/islands.js`).then((response) => response.text())
    await t.test(
      'a refused Back keeps the editor and an accepted traversal restores the destination once',
      async () => {
        const app = runtime(source)
        const rendered: string[] = []
        let keepDraft = true
        app.registerRouter({
          beforeLeave: ({ mode }) => mode !== 'pop' || !keepDraft,
          resolve: (url) => ({
            outlet: app.outlet,
            async render() {
              rendered.push(url.pathname)
            },
          }),
        })
        const listUrl = app.location.href
        const listState = app.history.state
        await app.navigate('/orders/one')
        const editUrl = app.location.href
        const editState = app.history.state
        const back = async () => {
          app.pop(listUrl, listState)
          assert.equal(app.traversals.shift(), 1)
          app.pop(editUrl, editState)
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        await back()
        assert.equal(app.location.href, editUrl)
        assert.deepEqual(app.traversals, [])
        assert.deepEqual(rendered, ['/orders/one'])
        keepDraft = false
        await back()
        assert.equal(app.traversals.shift(), -1)
        app.pop(listUrl, listState)
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(app.location.href, listUrl)
        assert.deepEqual(rendered, ['/orders/one', '/orders'])
        assert.equal(app.states.length, 1)
        await app.navigate(listUrl + '#row=service-1')
        assert.equal(app.row.scrolled, true)
        assert.equal(app.row.focused, true)
        assert.equal(rendered.length, 2)
        assert.equal(app.states.length, 2)
        app.document.dispatchEvent = () => false
        app.pop(listUrl, listState)
        assert.equal(rendered.length, 2)
        assert.deepEqual(app.traversals, [])
      },
    )
    await t.test('a new shell after reload can refuse Back and replay it on confirmation', async () => {
      const first = runtime(source)
      first.registerRouter({ resolve: () => ({ outlet: first.outlet, async render() {} }) })
      const listUrl = first.location.href
      const listState = first.history.state
      await first.navigate('/orders/one')
      const app = runtime(source)
      const editUrl = first.location.href
      app.history.replaceState(first.history.state, '', editUrl)
      let allow = false
      const guards: string[] = []
      app.registerRouter({
        beforeLeave: ({ from, to, mode }) => {
          guards.push(`${mode} ${from.href} -> ${to.href}`)
          return allow
        },
        resolve: () => ({ outlet: app.outlet, async render() {} }),
      })
      const editState = app.history.state
      for (allow of [false, true]) {
        app.pop(listUrl, listState)
        assert.equal(app.traversals.shift(), 1)
        app.pop(editUrl, editState)
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(guards.shift(), `pop ${editUrl} -> ${listUrl}`)
        assert.equal(app.location.href, editUrl)
        assert.deepEqual(app.events, [])
        assert.deepEqual(app.traversals, allow ? [-1] : [])
      }
      app.pop(listUrl, listState)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(app.completions.length, 1)
      assert.deepEqual(guards, [])
      assert.deepEqual(app.states, [])
    })
    await t.test('unmarked history entries consult the guard on Back and Forward', async () => {
      for (const delta of [-1, 1]) {
        const app = runtime(source)
        const native = { index: 3 }
        app.window.navigation = { currentEntry: native }
        const editor = app.location.href
        const other = 'http://example.test/legacy'
        const legacy = { dialog: 'list' }
        let allow = false
        let guards = 0
        app.registerRouter({
          beforeLeave: () => {
            guards++
            return allow
          },
          resolve: () => undefined,
        })
        const editorState = app.history.state
        for (allow of [false, true]) {
          native.index += delta
          app.pop(other, legacy)
          assert.equal(app.traversals.shift(), -delta)
          native.index -= delta
          app.pop(editor, editorState)
          await new Promise<void>((resolve) => setImmediate(resolve))
          assert.equal(app.location.href, editor)
          assert.equal(app.applications(), 0)
          assert.deepEqual(app.traversals, allow ? [delta] : [])
        }
        native.index += delta
        app.pop(other, legacy)
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(guards, 2)
        assert.equal(app.applications(), 1)
        assert.equal(app.history.state.dialog, 'list')
        assert.deepEqual(app.states, [])
      }
    })
    await t.test('without a router, empty hash links still push fragments and save scroll', async () => {
      for (const [from, to] of [
        ['/a', '#'],
        ['/a#', '/a'],
      ]) {
        const app = session(source, true)
        app.history.replaceState({}, '', from)
        app.window.scrollY = 500
        assert.equal(await app.click(to), true)
        assert.equal(app.applications(), 1)
        assert.equal(app.completions[0].mode, 'push')
        assert.equal(app.entries.length, 2)
        assert.equal(app.window.scrollY, 0)
        await app.back()
        assert.equal(app.location.href, 'http://example.test' + from)
        assert.equal(app.window.scrollY, 500)
      }
    })
    await t.test(
      'a second Back to an anchor or Forward to the mounted editor supersedes a pending fragment',
      async () => {
        for (const native of [true, false]) {
          for (const local of [true, false]) {
            for (const forward of [true, false]) {
              const app = session(source, native)
              app.history.replaceState({}, '', '/b')
              const guards: string[] = []
              const renders: AbortSignal[] = []
              app.registerRouter({
                beforeLeave: forward
                  ? ({ mode, from, to }) => {
                      if (mode !== 'pop') return true
                      guards.push(from.pathname + ' -> ' + to.pathname)
                      return to.pathname === '/a'
                    }
                  : undefined,
                resolve: (url) =>
                  local && url.pathname === '/b'
                    ? {
                        outlet: app.outlet,
                        async render(_outlet, signal) {
                          renders.push(signal)
                        },
                      }
                    : undefined,
              })
              await app.navigate('/a')
              await app.navigate(forward ? '/b' : '/b#x')
              const applied = app.applications()
              const pending = Promise.withResolvers<Response>()
              const requests: AbortSignal[] = []
              app.fetch(async (_url, init) => {
                requests.push(init.signal!)
                return pending.promise
              })
              await app.back()
              assert.equal(app.location.pathname, '/a')
              assert.equal(requests.length, 1)
              assert.equal(requests[0].aborted, false)
              await app.back(forward ? -1 : 1)
              pending.resolve(new Response('stale /a'))
              await new Promise<void>((resolve) => setImmediate(resolve))
              assert.equal(requests[0].aborted, true)
              assert.equal(requests.length, 1)
              assert.equal(app.applications(), applied)
              assert.equal(app.location.href, 'http://example.test/b')
              assert.equal(app.entries.length, 3)
              assert.deepEqual(guards, forward ? ['/b -> /a'] : [])
              assert.deepEqual(
                renders.map((signal) => signal.aborted),
                local ? [false] : [],
              )
              assert.equal(app.completions.length, 2)
              assert.equal(app.attributes.size, 0)
              assert.deepEqual(app.calls, [])
            }
          }
        }
      },
    )
    await t.test('returning to an interrupted local page restarts its loader exactly once', async () => {
      for (const action of ['Forward', 'Back to anchor', 'native hash', 'link', 'menu']) {
        const app = session(source, true)
        const guards: string[] = []
        const loads: AbortSignal[] = []
        const first = Promise.withResolvers<string>()
        const fragment = Promise.withResolvers<Response>()
        const requests: AbortSignal[] = []
        let screen = ''
        app.history.replaceState({}, '', action === 'Back to anchor' ? '/b#lines' : '/a')
        app.registerRouter({
          beforeLeave: ({ from, to }) => {
            guards.push(from.pathname + ' -> ' + to.pathname)
            return true
          },
          resolve: (url) =>
            url.pathname === '/b'
              ? {
                  outlet: app.outlet,
                  async render(_outlet, signal) {
                    loads.push(signal)
                    screen = 'loading'
                    const result = loads.length === 1 ? await first.promise : 'order data'
                    if (!signal.aborted) screen = result
                  },
                }
              : undefined,
        })
        if (action === 'Back to anchor') await app.navigate('/a')
        const loading = app.navigate('/b')
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(screen, 'loading')
        const applied = app.applications()
        app.fetch(async (_url, init) => {
          requests.push(init.signal!)
          return fragment.promise
        })
        guards.length = 0
        const traverse = action === 'Forward' || action === 'Back to anchor'
        const leaving = traverse ? app.back() : app.navigate('/a')
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (traverse) await leaving
        assert.equal(loads[0].aborted, true)
        assert.equal(requests.length, 1)
        if (action === 'Forward') await app.back(-1)
        else if (action === 'Back to anchor') await app.back()
        else if (action === 'native hash') await app.nativeHash('#lines')
        else if (action === 'link') assert.equal(await app.click('#lines'), true)
        else await app.navigate('#lines')
        assert.equal(screen, 'order data', action)
        assert.equal(requests[0].aborted, true)
        first.resolve('stale order')
        fragment.resolve(new Response('stale fragment'))
        await Promise.all([loading, leaving])
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(screen, 'order data')
        assert.equal(app.applications(), applied)
        assert.deepEqual(guards, ['/b -> /a'])
        assert.deepEqual(
          loads.map((signal) => signal.aborted),
          [true, false],
        )
        assert.equal(app.location.href, 'http://example.test/b' + (action === 'Forward' ? '' : '#lines'))
        assert.equal(app.entries.length, action === 'Forward' ? 2 : 3)
        assert.equal(app.completions.at(-1)?.url, app.location.href)
        assert.equal(app.attributes.size, 0)
      }
    })
    await t.test('Back and hash changes see the applied fragment while behaviors are loading', async () => {
      for (const mode of ['push', 'replace']) {
        for (const back of [true, false]) {
          const app = session(source, true)
          app.history.replaceState({}, '', '/b')
          app.registerRouter({ resolve: () => undefined })
          await app.nativeHash('#lines')
          app.fetch(async (url) => new Response(url.pathname))
          const pending = Promise.withResolvers<void>()
          const applied = Promise.withResolvers<void>()
          app.behaviors(() => {
            applied.resolve()
            return pending.promise
          })
          const visit = app.navigate('/c', mode)
          await applied.promise
          assert.equal(await app.applied()?.clone().text(), '/c')
          assert.equal(app.location.pathname, '/c')
          app.behaviors(async () => {})
          if (back) await app.back()
          else await app.nativeHash('#details')
          pending.resolve()
          await visit
          const destination = back ? (mode === 'push' ? '/b#lines' : '/b') : '/c#details'
          assert.equal(app.location.href, 'http://example.test' + destination)
          assert.equal(await app.applied()?.text(), app.location.pathname)
          assert.equal(app.applications(), back ? 2 : 1)
          assert.equal(app.entries.length, (mode === 'push' ? 3 : 2) + (back ? 0 : 1))
          assert.equal(app.attributes.size, 0)
          assert.deepEqual(app.calls, [])
        }
      }
    })
    await t.test('Forward during behavior loading leaves from the newly applied fragment', async () => {
      const app = session(source, true)
      const guards: string[] = []
      app.registerRouter({
        beforeLeave: ({ mode, from, to }) => {
          if (mode === 'pop') guards.push(from.pathname + ' -> ' + to.pathname)
          return true
        },
        resolve: () => undefined,
      })
      await app.navigate('/editor')
      const pending = Promise.withResolvers<void>()
      app.behaviors(() => pending.promise)
      await app.back()
      assert.equal(app.applications(), 2)
      app.behaviors(async () => {})
      await app.back(-1)
      pending.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(guards, ['/editor -> /orders', '/orders -> /editor'])
      assert.equal(app.location.pathname, '/editor')
      assert.equal(app.applications(), 3)
      assert.equal(app.completions.length, 2)
      assert.equal(app.entries.length, 2)
    })
    await t.test(
      'native hash navigation and Back keep the mounted page without invoking a guard',
      async () => {
        for (const permit of [undefined, true, false]) {
          const app = session(source, true)
          const guards: string[] = []
          const lifetimes: AbortSignal[] = []
          app.registerRouter({
            beforeLeave:
              permit === undefined
                ? undefined
                : ({ mode }) => {
                    if (mode !== 'pop') return true
                    guards.push(mode)
                    return permit
                  },
            resolve: () => ({
              outlet: app.outlet,
              async render(_outlet, signal) {
                lifetimes.push(signal)
              },
            }),
          })
          await app.navigate('/orders/1')
          const events = [...app.events]
          await app.nativeHash('#row=service-1')
          assert.equal(app.location.hash, '#row=service-1')
          assert.equal(app.row.focused, true)
          assert.equal(app.row.scrolled, true)
          await app.nativeHash('#details', true)
          assert.equal(app.location.hash, '#details')
          assert.equal(app.entries.length, 3)
          await app.back()
          assert.equal(app.location.href, 'http://example.test/orders/1')
          await app.nativeHash('#')
          assert.equal(app.location.href, 'http://example.test/orders/1#')
          assert.equal(app.entries.length, 3)
          await app.back()
          assert.deepEqual(guards, [])
          assert.equal(lifetimes.length, 1)
          assert.equal(lifetimes[0].aborted, false)
          assert.deepEqual(app.events, events)
        }
      },
    )
    await t.test(
      'native hashes on a declined page stay local while external hash writes update the guard origin',
      async () => {
        for (const native of [true, false]) {
          const app = session(source, native)
          const guards: string[] = []
          app.registerRouter({
            beforeLeave({ from }) {
              guards.push(from.href)
              return false
            },
            resolve: () => undefined,
          })
          await app.nativeHash('#row=service-1')
          assert.equal(app.row.scrolled, true)
          assert.deepEqual(guards, [])
          assert.equal(app.applications(), 0)
          app.history.pushState({}, '', '/legacy')
          app.history.pushState({ tab: 'items' }, '', '#items')
          await app.back(2)
          app.history.replaceState({ tab: 'notes' }, '', '#notes')
          await app.back(native ? 2 : 1)
          assert.deepEqual(guards, ['http://example.test/legacy#items', 'http://example.test/legacy#notes'])
          assert.equal(app.entries.length, native ? 4 : 3)
        }
      },
    )
    await t.test(
      'Back leaves a list after its owner traverses filters and replaces the forward branch',
      async () => {
        const app = session(source, true)
        app.history.replaceState({}, '', '/home')
        const guards: string[] = []
        const rendered: string[] = []
        app.registerRouter({
          beforeLeave: ({ from, to, mode }) => {
            if (mode === 'pop') guards.push(from.pathname + from.search + ' -> ' + to.pathname + to.search)
            return true
          },
          resolve: (url) => ({
            outlet: app.outlet,
            async render() {
              rendered.push(url.pathname)
            },
          }),
        })
        app.document.dispatchEvent = () => !(rendered.at(-1) === '/list' && app.location.pathname === '/list')
        await app.navigate('/list')
        app.history.pushState({}, '', '/list?q=1')
        app.history.pushState({}, '', '/list?q=2')
        await app.navigate('/orders/one')
        await app.back()
        await app.back()
        await app.back()
        assert.equal(app.location.search, '')
        app.history.pushState({}, '', '/list?q=3')
        await app.back()
        await app.back()
        assert.equal(app.location.pathname, '/home')
        assert.deepEqual(guards, ['/orders/one -> /list?q=2', '/list -> /home'])
        assert.deepEqual(rendered, ['/list', '/orders/one', '/list', '/home'])
        assert.equal(app.entries.length, 3)
      },
    )
    await t.test(
      'a legacy editor remains the departure page on refused Back, with or without Navigation API',
      async () => {
        for (const native of [true, false]) {
          const app = session(source, native)
          const { pushState, replaceState } = app.history
          const guards: string[] = []
          const dispose = app.registerRouter({
            beforeLeave: ({ mode, from, to }) => {
              if (mode !== 'pop') return true
              guards.push(from.pathname + from.search + ' -> ' + to.pathname)
              return false
            },
            resolve: () => ({ outlet: app.outlet, async render() {} }),
          })
          await app.navigate('/orders/1')
          app.history.pushState({ editor: 'draft' }, '', '/legacy')
          for (const path of ['/legacy', '/legacy?tab=edit']) {
            if (path.includes('?')) app.history.replaceState({ editor: 'draft' }, '', path)
            await app.back()
            assert.deepEqual(guards.splice(0), [path + ' -> /orders/1'])
            assert.equal(app.location.pathname + app.location.search, path)
            assert.deepEqual(app.history.state, { editor: 'draft' })
            assert.equal(app.entries.length, 3)
            assert.equal(app.completions.length, 1)
          }
          dispose()
          assert.equal(app.history.pushState, pushState)
          assert.equal(app.history.replaceState, replaceState)
          app.history.pushState({}, '', '/other')
        }
      },
    )
    await t.test('an unknown traversal distance never bypasses the draft guard', async () => {
      const app = runtime(source)
      const editor = app.location.href
      app.history.replaceState({ editor: 'draft' }, '', editor)
      const other = 'http://example.test/legacy'
      let allow = false
      const guards: string[] = []
      app.registerRouter({
        beforeLeave: ({ from }) => {
          guards.push(from.href)
          return allow
        },
        resolve: () => ({ outlet: app.outlet, async render() {} }),
      })
      app.pop(other, {})
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(app.location.href, editor)
      assert.equal(app.history.state.editor, 'draft')
      assert.deepEqual(app.events, [])
      allow = true
      app.pop(other, {})
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(guards, [editor, editor])
      assert.equal(app.location.href, other)
      assert.equal(app.completions.length, 1)
      assert.deepEqual(app.traversals, [])
    })
    await t.test('caller and replacement cancellation reject local navigation in error mode', async () => {
      for (const stage of ['guard', 'render']) {
        for (const cancel of ['caller', 'replacement']) {
          const app = runtime(source)
          const caller = new AbortController()
          const waiting = Promise.withResolvers<void>()
          const started = Promise.withResolvers<void>()
          const pause = () => {
            started.resolve()
            return waiting.promise
          }
          app.registerRouter({
            async beforeLeave({ to }) {
              if (stage === 'guard' && to.pathname === '/slow') await pause()
              return true
            },
            resolve: (url) => ({
              outlet: app.outlet,
              async render() {
                if (stage === 'render' && url.pathname === '/slow') await pause()
              },
            }),
          })
          const slow = app.navigate('/slow', 'push', null, { fallback: 'error', signal: caller.signal })
          const rejected = assert.rejects(slow, { name: 'AbortError' })
          await started.promise
          if (cancel === 'caller') caller.abort()
          else await app.navigate('/ready')
          waiting.resolve()
          await rejected
          assert.deepEqual(app.calls, [])
          assert.equal(app.completions.length, cancel === 'caller' ? 0 : 1)
          assert.equal(app.attributes.size, 0)
        }
      }
    })
    await t.test('a broken local view reloads the committed document even at a hash URL', async () => {
      const app = runtime(source)
      app.registerRouter({
        resolve: () => ({
          outlet: app.outlet,
          async render() {
            throw new Error('broken view')
          },
        }),
      })
      const target = 'http://example.test/orders/one#items'
      await app.navigate(target)
      assert.equal(app.location.href, target)
      assert.deepEqual(app.calls, ['reload ' + target])
      assert.equal(app.states.length, 1)
      assert.equal(app.completions.length, 0)
      await assert.rejects(
        app.navigate('/orders/two#items', 'push', null, { fallback: 'error' }),
        /broken view/,
      )
      assert.equal(app.calls.length, 1)
    })
    await t.test(
      'an opted-in page commits its URL before loading and shares history with the fragment fallback',
      async () => {
        const app = runtime(source)
        const finished = Promise.withResolvers<void>()
        let firstPageSignal: AbortSignal | undefined
        let permit = false
        let fragmentRequests = 0
        app.fetch(async () => {
          fragmentRequests++
          return new Response('rows')
        })
        const unregister = app.registerRouter({
          beforeLeave: async () => permit,
          resolve: (url) =>
            url.pathname.startsWith('/purchase/')
              ? {
                  outlet: app.outlet,
                  title: 'Purchase',
                  async render(_outlet, signal) {
                    assert.equal(app.location.href, url.href)
                    if (url.pathname.endsWith('/late')) {
                      firstPageSignal = signal
                      await finished.promise
                    }
                  },
                }
              : undefined,
        })
        await app.navigate('/purchase/denied')
        assert.equal(app.states.length, 0)
        permit = true
        const late = app.navigate('/purchase/late')
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(app.location.pathname, '/purchase/late')
        assert.equal(app.states.length, 1)
        await app.navigate('/purchase/ready')
        assert.equal(firstPageSignal?.aborted, true)
        finished.resolve()
        await late
        assert.equal(app.completions.length, 1)
        assert.equal(app.completions[0]?.url, 'http://example.test/purchase/ready')
        assert.equal(fragmentRequests, 0)
        assert.equal(app.states.length, 2)
        await app.navigate('/fallback')
        assert.equal(fragmentRequests, 1)
        assert.equal(app.states.length, 3)
        unregister()
      },
    )
    await t.test(
      'an interrupted response body is retryable and build changes keep the reload fallback',
      async () => {
        const reloads: string[] = []
        const code = source.slice(
          source.indexOf('const applyResponse = '),
          source.indexOf('let active = null'),
        )
        const apply = new Function(
          'requireActive',
          'buildId',
          'hardNavigate',
          'location',
          'fragmentsType',
          'applyFragments',
          'history',
          `${code}\nreturn applyResponse`,
        )(
          () => {},
          'test-build',
          (href: string) => reloads.push(href),
          { href: '/orders' },
          'text/vnd.ket.fragments+html',
          () => assert.fail('a broken response must not change content'),
          {},
        ) as (response: unknown) => Promise<void>
        await assert.rejects(
          apply({
            headers: new Headers({
              'x-ket-build': 'test-build',
              'content-type': 'text/vnd.ket.fragments+html',
            }),
            text: () => Promise.reject(new TypeError('body interrupted')),
          }),
          (error: unknown) => (error as { retryable: boolean }).retryable === true,
        )
        await assert.rejects(
          apply({ headers: new Headers({ 'x-ket-build': 'next-build' }) }),
          /builds differ/,
        )
        assert.deepEqual(reloads, ['/orders'])
      },
    )
    await t.test('success applies content before history and restores focus and nested scroll', async () => {
      for (const route of [
        '/admin/product/templates',
        '/admin/sales/orders',
        '/admin/partners',
        '/admin/crm/followups',
      ]) {
        const app = runtime(source)
        app.fetch(async (_url, init) => {
          assert.equal(app.states.length, 0)
          assert.equal((init.headers as Record<string, string>)['x-ket-navigation'], 'fragment-v1')
          assert.equal(init.credentials, 'same-origin')
          return new Response('rows')
        })
        const target = `${route}?q=shirt&group=state&assignee=u1&includeUnassigned=1&page=2`
        await app.navigate(target, 'push', null, { preserveContext: true, fallback: 'error' })
        assert.equal(app.location.pathname + app.location.search, target)
        assert.equal(app.applications(), 1)
        assert.equal(app.states.length, 1)
        assert.deepEqual(app.calls, [])
        assert.equal(app.document.activeElement, app.sort)
        assert.equal(app.viewport.scrollLeft, 140)
        assert.equal(app.viewport.scrollTop, 60)
        assert.equal(app.window.scrollY, 200)
        assert.equal(app.attributes.size, 0)
      }
    })
    await t.test(
      'Hospitality return anchors survive a fragmentless Fetch response in history, focus and completion',
      async () => {
        for (const mode of ['push', 'replace', 'pop']) {
          const app = runtime(source)
          const target = 'http://example.test/admin/hospitality/services?state=charged#row=service-1'
          app.fetch(async () =>
            Object.defineProperties(new Response('rows'), {
              url: { value: target.split('#')[0] },
            }),
          )
          await app.navigate(target, mode, null, { fallback: 'error' })
          if (mode !== 'pop') assert.equal(app.location.href, target)
          assert.deepEqual(app.completions, [{ url: target, mode }])
          assert.equal(app.document.activeElement, app.row)
          assert.equal(app.row.scrolled, true)
          assert.equal(app.states.length, mode === 'push' ? 1 : 0)
        }
      },
    )
    await t.test('redirects and changed destinations never inherit a requested record anchor', async () => {
      for (const [destination, redirected] of [
        ['http://example.test/login', true],
        ['http://example.test/orders?q=canonical', false],
        ['http://example.test/orders?q=new', true],
        ['http://example.test/orders?q=new#explicit', true],
      ] as const) {
        const app = runtime(source)
        app.fetch(async () =>
          Object.defineProperties(new Response('rows'), {
            url: { value: destination },
            redirected: { value: redirected },
          }),
        )
        await app.navigate('/orders?q=new#row=service-1', 'push', null, { fallback: 'error' })
        assert.equal(app.location.href, destination)
        assert.equal(app.completions[0]?.url, destination)
        assert.equal(app.row.focused, false)
      }
    })
    await t.test('a native fallback retains the anchor only for the same requested destination', async () => {
      const app = runtime(source)
      app.fetch(async () =>
        Object.defineProperties(new Response('', { status: 503 }), {
          url: { value: 'http://example.test/orders?q=new' },
        }),
      )
      await app.navigate('/orders?q=new#row=service-1')
      assert.deepEqual(app.calls, ['http://example.test/orders?q=new#row=service-1'])
      assert.equal(app.applications(), 0)
    })
    await t.test(
      'network and 5xx failures are retryable; 403 is not; old content and URL survive',
      async () => {
        for (const failure of ['network', 503, 403]) {
          const app = runtime(source)
          app.fetch(async () => {
            if (failure === 'network') throw new TypeError('offline')
            return new Response('', { status: failure as number })
          })
          await assert.rejects(
            app.navigate('?q=new', 'push', null, { fallback: 'error' }),
            (error: unknown) => {
              assert.equal((error as { retryable: boolean }).retryable, failure !== 403)
              return true
            },
          )
          assert.equal(app.applications(), 0)
          assert.equal(app.location.search, '?q=old')
          assert.deepEqual(app.calls, [])
          assert.equal(app.attributes.size, 0)
        }
      },
    )
    await t.test(
      'new navigation and caller abort both reject stale results without history entries',
      async () => {
        const app = runtime(source)
        let resolve!: (response: Response) => void
        app.fetch(
          () =>
            new Promise((done) => {
              resolve = done
            }),
        )
        const first = app.navigate('?q=slow', 'push', null, { fallback: 'error' })
        const firstRejected = assert.rejects(first, { name: 'AbortError' })
        app.fetch(async () => new Response('latest'))
        await app.navigate('?q=latest', 'push', null, { fallback: 'error' })
        resolve(new Response('stale'))
        await firstRejected
        assert.equal(app.location.search, '?q=latest')
        assert.equal(app.applications(), 1)
        assert.equal(app.states.length, 1)

        const controller = new AbortController()
        app.fetch(
          () =>
            new Promise((done) => {
              resolve = done
            }),
        )
        const pending = app.navigate('?q=cancelled', 'push', null, {
          signal: controller.signal,
          fallback: 'error',
        })
        const cancelled = assert.rejects(pending, { name: 'AbortError' })
        controller.abort()
        resolve(new Response('cancelled'))
        await cancelled
        assert.equal(app.applications(), 1)
        assert.equal(app.location.search, '?q=latest')
      },
    )
    await t.test('a missing next-page control cannot restore focus to the previous-page action', async () => {
      // The three pager adapters name direction differently.
      for (const attribute of ['rel', 'data-direction', 'data-dir']) {
        const app = runtime(source)
        app.sort.directionAttribute = attribute
        app.fetch(async () => {
          app.sort.rel = 'prev'
          return new Response('last page')
        })
        await app.navigate('?page=last', 'push', null, { preserveContext: true })
        assert.equal(app.document.activeElement, app.document.body, attribute)
      }
    })
    await t.test(
      'pop restores the entry without creating another entry; native fallback remains available',
      async () => {
        const app = runtime(source)
        await app.navigate('?page=2', 'pop', [0, 320], { context: { scrolls: [['#table', 90, 30]] } })
        assert.equal(app.states.length, 0)
        assert.equal(app.window.scrollY, 320)
        assert.equal(app.viewport.scrollLeft, 90)
        app.fetch(async () => {
          throw new TypeError('offline')
        })
        await app.navigate('?page=3')
        assert.deepEqual(app.calls, ['http://example.test/orders?page=3'])
      },
    )
  } finally {
    await server.close()
    await adapter.close()
  }
})
