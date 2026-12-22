import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Page } from 'playwright-core'
import { compose, createKetServer, navigablePage, sqliteAdapter, text, withHeaders } from '@faifoapp/ketjs'
import type { BrowserNavigation, HttpRouteEntry } from '@faifoapp/ketjs'
import { each, html } from '@faifoapp/ketjs-view'
import { eachBrowser } from './helpers/browser.ts'

// /local/* has a client route, /server/* only the shell's fragment. Both answer a document as well,
// and every representation names the address it was made for.
const PAGES = `
import { defineRoute, defineRouter, html, openDocument, redirect } from '/_ket/view/index.js'
const page = (path) => defineRoute({
  path,
  load: async ({ url, signal, mode, params }) => {
    ;(window.modes ??= []).push(mode + ' ' + url.pathname)
    if (params.id === 'island') return url.search
    if (params.id === 'later') await fetch('/data' + url.pathname, { signal })
    if (url.searchParams.has('document')) return openDocument(url.searchParams.get('to'))
    if (params.id === 'moved' || params.id === 'later') return redirect(url.searchParams.get('to'))
    if (params.id === 'fresh') return openDocument()
    if (params.id === 'login') return openDocument('/server/b')
    if (params.id === 'loop') return redirect(url)
    if (params.id === 'file') return openDocument('/local/orders.csv')
    const response = await fetch('/data' + url.pathname + url.search, { signal })
    return response.text()
  },
  loading: () => html\`<p id="shown">loading</p>\`,
  error: () => html\`<p id="shown">failed</p>\`,
  view: (data, { params }) => () => params.id === 'island'
    ? html\`<ket-island data-island="app.slow" data-key="page" data-props="{}">\${data ? html\`<i>ready</i>\` : ''}</ket-island>\`
    : html\`<p id="shown">client \${data}</p>\`,
})
export default defineRouter({
  outlet: 'app.content',
  // Leaving is asked about in the page, and answered by the test.
  beforeLeave: (change) => window.leave?.(change) ?? true,
  routes: [
    defineRoute({ path: '/local/orders.csv', download: true }),
    page('/local/{id}'),
  ],
})
`
// A second bundle of the same deployment. It also claims a path of the first one, declared before it.
const MORE = `
import { defineRoute, defineRouter, html } from '/_ket/view/index.js'
const page = (path) => defineRoute({
  path,
  load: ({ url }) => url.pathname + url.search,
  loading: () => html\`<p id="shown">loading</p>\`,
  error: () => html\`<p id="shown">failed</p>\`,
  view: (data) => () => html\`<p id="shown">more \${data}</p>\`,
})
export default defineRouter({
  outlet: 'app.content',
  beforeLeave: (change) => window.leaveMore?.(change) ?? true,
  routes: [page('/more/{id}'), page('/local/{id}')],
})
`
const ISLAND = `import { html } from '/_ket/view/index.js'
export default () => ({ view: () => html\`<i>ready</i>\` })`

async function shell(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'ket-router-browser-'))
  await writeFile(join(directory, 'pages.mjs'), PAGES)
  await writeFile(join(directory, 'more.mjs'), MORE)
  const adapter = sqliteAdapter()
  await adapter.open()
  // A held path answers when its test says so.
  const held = new Map<string, PromiseWithResolvers<void>>()
  const requests: string[] = []
  const seen = async (url: URL) => {
    requests.push(url.pathname + url.search)
    await held.get(url.pathname)?.promise
  }
  const answer: HttpRouteEntry = async (url, req) => {
    const kind = req.headers['x-ket-navigation'] ? 'fragment' : 'document'
    requests.push(`${kind} ${url.pathname}${url.search}`)
    await held.get(url.pathname)?.promise
    const content = () => html`<p id="shown">server ${url.pathname + url.search}</p>`
    return navigablePage(req, {
      title: url.pathname,
      document: () => html`<html lang="en"><body>
        <nav>${each(
          ['/local/a', '/local/b', '/local/c', '/server/a', '/server/b', '/more/a', '/local/orders.csv'],
          (path) => path,
          (path) => html`<a href=${path}>${path}</a> `,
        )}</nav>
        <form id="search" action="/server/search"><input name="q" value="one"><input name="method" value="post"><input name="action" value="/server/wrong"><input name="target" value="_blank"><button>Search</button></form>
        <form id="find" action="/local/search"><input name="q" value="one"><button>Find</button></form>
        <form id="export" action="/local/orders.csv"><input name="q" value="one"><button>Export</button></form>
        <ket-island data-island="app.slow" data-props="{}"></ket-island>
        <main data-ket-slot="app.content">${content()}</main>
      </body></html>`,
      slots: { 'app.content': content },
    })
  }
  const paths = ['local', 'server', 'more'].flatMap((kind) =>
    ['a', 'b', 'c', 'search', 'moved', 'fresh', 'login', 'loop', 'file', 'later'].map(
      (id) => `/${kind}/${id}`,
    ),
  )
  const server = await createKetServer({
    manifest: compose([]),
    adapter,
    islandClients: { 'app.slow': { src: '/slow/island.mjs', export: 'default' } },
    islandNames: ['app.slow'],
    browserBehaviors: {
      'app.pages': { src: '/assets/pages.mjs', export: 'default' },
      'app.more': { src: '/assets/more.mjs', export: 'default' },
    },
    assets: { prefix: '/assets/', dir: directory },
    routes: {
      ...Object.fromEntries(paths.map((path) => [path, answer])),
      ...Object.fromEntries(
        paths.map((path) => [
          '/data' + path,
          async (url: URL) => {
            await seen(url)
            return text(url.pathname.slice('/data'.length) + url.search)
          },
        ]),
      ),
      '/local/orders.csv': async (url: URL) => {
        requests.push('file ' + url.pathname + url.search)
        return withHeaders(text('id\n1', { type: 'text/csv' }), {
          'content-disposition': 'attachment; filename="orders.csv"',
        })
      },
      '/server/down': async (url: URL) => {
        requests.push('down ' + url.pathname)
        return text('down', { status: 503 })
      },
      '/slow/island.mjs': async () => text(ISLAND, { type: 'text/javascript' }),
    },
  })
  const origin = `http://127.0.0.1:${await server.listen(0)}`
  t.after(async () => {
    for (const { resolve } of held.values()) resolve()
    await server.close()
    await adapter.close()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    origin,
    requests,
    hold(path: string) {
      const gate = Promise.withResolvers<void>()
      held.set(path, gate)
      return () => {
        held.delete(path)
        gate.resolve()
      }
    },
  }
}

const ready = (page: Page) => page.waitForFunction(() => '__ketNavigation' in globalThis)
const open = async (page: Page, address: string) => {
  await page.goto(address)
  await ready(page)
}
/** The address and the page on screen name the same place. Reports both when they do not. */
const shows = async (page: Page, path: string, by = '(client|server)') => {
  await page
    .waitForFunction(
      ([path, by]) =>
        location.pathname + location.search === path &&
        new RegExp(`^${by} `).test(document.querySelector('#shown')?.textContent ?? '') &&
        document.querySelector('#shown')?.textContent?.replace(/^\w+ /, '') === path,
      [path, by] as const,
      { timeout: 5000 },
    )
    .catch((error: Error) => assert.equal(error.name, 'TimeoutError', error.message))
  const both = await page.evaluate(
    () => `${location.pathname}${location.search} | ${document.querySelector('#shown')?.textContent}`,
  )
  assert.match(both.replace(`${path} | `, ''), new RegExp(`^${by} `), both)
  assert.equal(both.replace(/\| \w+ /, '| '), `${path} | ${path}`)
}
const click = (page: Page, path: string) => page.click(`nav a[href="${path}"]`)
const back = async (page: Page, path: string, delta = -1) => {
  await page.evaluate((delta) => history.go(delta), delta)
  await page.waitForFunction((path) => location.pathname === path, path)
}
/** Press Forward on a page that should have nothing else ahead. Answers how far Back then leaves it. */
const forward = async (page: Page) => {
  await page.evaluate(() => {
    history.replaceState({ ...history.state, marked: true }, '')
    history.forward()
  })
  await page.waitForTimeout(300)
  await ready(page)
  return (await page.evaluate(() => history.state?.marked)) ? -1 : -2
}

test('the shell and the page router keep address and content together in real browsers', {
  timeout: 300_000,
}, async (t) => {
  await eachBrowser(t, async (t, browser) => {
    // Held while it loads: the shell script itself, or an island it waits for before it takes over.
    for (const script of ['/_ket/islands.js', '/slow/island.mjs'])
      for (const kind of ['local', 'server'])
        void t.test(`two Backs while ${script} loads open the ${kind} page they name`, async (t) => {
          const app = await shell(t)
          const page = await browser.open()
          await open(page, `${app.origin}/${kind}/a`)
          for (const path of [`/${kind}/b`, '/local/c']) {
            await click(page, path)
            await shows(page, path)
          }
          const gate = Promise.withResolvers<void>()
          await page.route('**' + script, async (route) => {
            await gate.promise
            await route.continue()
          })
          const asked = page.waitForRequest('**' + script)
          await page.reload({ waitUntil: 'commit' })
          await asked
          await page.waitForSelector('#shown')
          await back(page, `/${kind}/b`)
          await back(page, `/${kind}/a`)
          gate.resolve()
          await ready(page)
          await shows(page, `/${kind}/a`)
          await page.context().close()
        })
    void t.test('two Backs while the shell loads open an entry the application wrote', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/server/c`)
      // None of these entries carries the shell's own state.
      await page.evaluate(() => {
        history.pushState({ tab: 'orders' }, '', '/local/a')
        history.pushState({ tab: 'lines' }, '', '/local/b')
        history.pushState(null, '', '/server/c')
      })
      const gate = Promise.withResolvers<void>()
      await page.route('**/_ket/islands.js', async (route) => {
        await gate.promise
        await route.continue()
      })
      const asked = page.waitForRequest('**/_ket/islands.js')
      await page.reload({ waitUntil: 'commit' })
      await asked
      await page.waitForSelector('#shown')
      await back(page, '/local/b')
      await back(page, '/local/a')
      gate.resolve()
      await ready(page)
      await shows(page, '/local/a')
      assert.equal(await page.evaluate(() => history.state.tab), 'orders')
      await page.context().close()
    })
    void t.test('an address the page rewrites while it starts is not requested again', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await page.addInitScript(() => {
        if (location.search) history.replaceState({ own: true }, '', location.pathname)
      })
      app.requests.length = 0
      await open(page, `${app.origin}/server/a?token=1`)
      await page.waitForTimeout(200)
      assert.deepEqual(app.requests, ['document /server/a?token=1'])
      assert.equal(await page.textContent('#shown'), 'server /server/a?token=1')
      await page.reload()
      await ready(page)
      await page.waitForTimeout(200)
      assert.deepEqual(app.requests, ['document /server/a?token=1', 'document /server/a'])
      await page.context().close()
    })
    void t.test('two Backs in a row settle on one page while a guard is consulted', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/local/a`)
      for (const id of ['b', 'c', 'a', 'b']) {
        await click(page, `/local/${id}`)
        await shows(page, `/local/${id}`)
      }
      // From the fourth of five entries, so a relative move that overshoots has somewhere to land.
      await back(page, '/local/a')
      await shows(page, '/local/a')
      await page.evaluate(async () => {
        const popped = () => new Promise((resolve) => addEventListener('popstate', resolve, { once: true }))
        for (let count = 0; count < 2; count++) {
          const arrived = popped()
          history.back()
          await arrived
        }
      })
      await page.waitForTimeout(500)
      const settled = await page.evaluate(() => location.pathname)
      // How many entries two overlapping Backs cross is the browser's to decide; Chromium merges them.
      assert.notEqual(await page.evaluate(() => history.state.__ketPage.index), 3)
      await shows(page, settled)
      await page.context().close()
    })
    void t.test('staying on a page whose loader was interrupted loads it again', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/local/a`)
      const first = app.hold('/data/local/b')
      await click(page, '/local/b')
      await page.waitForFunction(() => document.querySelector('#shown')?.textContent === 'loading')
      const fragment = app.hold('/server/a')
      await click(page, '/server/a')
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-ket-navigating'))
      await page.evaluate(() => Object.assign(window, { leave: () => false }))
      await page.evaluate(() => history.back())
      first()
      await shows(page, '/local/b')
      fragment()
      await page.waitForTimeout(200)
      await shows(page, '/local/b')
      await page.context().close()
    })
    void t.test(
      'a page interrupted by a request that fails loads again when the caller keeps it',
      async (t) => {
        const app = await shell(t)
        const page = await browser.open()
        await open(page, `${app.origin}/local/a`)
        const first = app.hold('/data/local/b')
        await click(page, '/local/b')
        await page.waitForFunction(() => document.querySelector('#shown')?.textContent === 'loading')
        const failed = page.evaluate(() =>
          (globalThis as unknown as { __ketNavigation: BrowserNavigation }).__ketNavigation
            .navigate('/server/missing', { fallback: 'error' })
            .then(
              () => 'opened',
              (error: Error) => error.message,
            ),
        )
        assert.equal(await failed, 'server refused the navigation request')
        first()
        await shows(page, '/local/b', 'client')
        await page.context().close()
      },
    )
    void t.test('an island host in a client page must be empty', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/server/a`)
      for (const [query, text] of [
        ['', 'ready'],
        ['?filled=1', 'readyready'],
      ]) {
        await page.evaluate(
          (path) =>
            (globalThis as unknown as { __ketNavigation: BrowserNavigation }).__ketNavigation.navigate(path),
          '/local/island' + query,
        )
        assert.equal(await page.textContent('main ket-island'), text)
      }
      await page.context().close()
    })
    void t.test('a GET form with fields named method, action and target stays in the shell', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/server/a`)
      await page.evaluate(() => Object.assign(window, { sameDocument: true }))
      await page.click('#search button')
      await shows(page, '/server/search?q=one&method=post&action=%2Fserver%2Fwrong&target=_blank')
      assert.equal(await page.evaluate(() => 'sameDocument' in window), true)
      await page.context().close()
    })
    void t.test(
      'a loader sends the reader to another page or document without showing an error',
      async (t) => {
        const app = await shell(t)
        const page = await browser.open()
        await open(page, `${app.origin}/server/a`)
        const watch = () =>
          page.evaluate(() => {
            const seen: string[] = []
            Object.assign(window, { seen, modes: [], sameDocument: true })
            new MutationObserver(() =>
              seen.push(document.querySelector('#shown')?.textContent ?? 'empty'),
            ).observe(document.querySelector('main')!, {
              childList: true,
              subtree: true,
              characterData: true,
            })
          })
        const go = (path: string, options = {}) =>
          page.evaluate(
            ([path, options]) =>
              (globalThis as unknown as { __ketNavigation: BrowserNavigation }).__ketNavigation.navigate(
                path,
                options,
              ),
            [path, options] as const,
          )
        await watch()
        for (const [to, by] of [
          ['/local/b', 'client'],
          ['/server/b', 'server'],
          ['/more/b', 'more'],
        ] as const) {
          await go('/local/moved?to=' + to, { fallback: 'error' })
          await shows(page, to, by)
          // One Back is enough: the page that redirected left no entry of its own.
          await back(page, '/server/a')
          await shows(page, '/server/a', 'server')
        }
        assert.deepEqual(await page.evaluate(() => (window as unknown as { modes: string[] }).modes), [
          'push /local/moved',
          'replace /local/b',
          'push /local/moved',
          'push /local/moved',
        ])
        await assert.rejects(go('/local/loop', { fallback: 'error' }), /redirected too many times/)
        await back(page, '/server/a')
        await shows(page, '/server/a', 'server')
        const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen)
        assert.ok(
          seen.includes('loading') && !seen.includes('failed') && !seen.includes('empty'),
          seen.join(),
        )

        app.requests.length = 0
        await go('/local/fresh')
        await shows(page, '/local/fresh', 'server')
        assert.equal(await page.evaluate(() => 'sameDocument' in window), false)
        assert.deepEqual(app.requests, ['document /local/fresh'])
        await ready(page)
        await go('/local/login')
        await shows(page, '/server/b', 'server')
        await page.goBack()
        await shows(page, '/local/fresh', 'server')
        await page.context().close()
      },
    )
    void t.test('a caller that handles errors gets the refusal of a redirect target once', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/server/a`)
      await page.evaluate(() => Object.assign(window, { sameDocument: true, modes: [] }))
      app.requests.length = 0
      const failed = await page.evaluate(() =>
        (globalThis as unknown as { __ketNavigation: BrowserNavigation }).__ketNavigation
          .navigate('/local/moved?to=/server/down', { fallback: 'error' })
          .then(
            () => 'opened',
            (error: Error) => error.message,
          ),
      )
      assert.equal(failed, 'server refused the navigation request')
      await page.waitForTimeout(500)
      assert.deepEqual(app.requests, ['down /server/down'])
      assert.deepEqual(
        await page.evaluate(() => {
          const { sameDocument, modes } = window as unknown as { sameDocument?: boolean; modes: string[] }
          return [sameDocument, modes, document.documentElement.hasAttribute('data-ket-navigating')]
        }),
        [true, ['push /local/moved'], false],
      )
      await back(page, '/server/a')
      await shows(page, '/server/a', 'server')
      await page.context().close()
    })
    void t.test('a loader that leads to a file returns the reader to the page they were on', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/server/a`)
      await click(page, '/local/b')
      await shows(page, '/local/b')
      const go = (path: string, options = {}) =>
        page.evaluate(
          ([path, options]) =>
            (globalThis as unknown as { __ketNavigation: BrowserNavigation }).__ketNavigation.navigate(
              path,
              options,
            ),
          [path, options] as const,
        )
      const file = () => app.requests.filter((request) => request.startsWith('file '))
      const once = async (ask: () => Promise<unknown>, path: string, by = 'client') => {
        app.requests.length = 0
        const [download] = await Promise.all([page.waitForEvent('download'), ask()])
        assert.equal(download.suggestedFilename(), 'orders.csv')
        await shows(page, path, by)
        await page.waitForTimeout(200)
        assert.deepEqual(file(), ['file /local/orders.csv'])
        await shows(page, path, by)
      }
      await page.evaluate(() => Object.assign(window, { sameDocument: true }))
      const chain = '/local/moved?to=' + encodeURIComponent('/local/moved?to=/local/orders.csv')
      for (const path of ['/local/moved?to=/local/orders.csv', '/local/file', chain])
        await once(() => go(path, { fallback: 'error' }), '/local/b')
      await once(() => go('/local/file', { replace: true }), '/local/b')
      // The visit left no entry behind the page, and Forward to it asks for the file again.
      await back(page, '/server/a')
      await shows(page, '/server/a', 'server')
      await back(page, '/local/b', 1)
      await shows(page, '/local/b')
      await go('/server/b')
      await shows(page, '/server/b', 'server')
      await page.evaluate(() => {
        history.pushState({}, '', '/local/file')
        history.pushState({}, '', '/server/b')
      })
      await once(() => page.evaluate(() => history.back()), '/server/b', 'server')
      // The entry that asked for the file now holds the page; the one before it was there already.
      await back(page, '/local/b', -2)
      await shows(page, '/local/b')
      assert.equal(await page.evaluate(() => 'sameDocument' in window), true)
      await page.context().close()
    })
    void t.test('a file is fetched once when the anchor changes while its loader runs', async (t) => {
      const app = await shell(t)
      const file = '/local/orders.csv'
      const later = (to: string) => '/local/later?to=' + encodeURIComponent(to)
      const cases = [
        { path: later(file) },
        { path: later(file), shell: true },
        { path: later(later(file)) },
        { path: later(file), replace: true },
        { path: later(file) + '#lines', replace: true },
        // Nothing of this document comes before the page.
        { path: later(file), replace: true, initial: true },
        { path: later(later(file)), replace: true, initial: true },
      ]
      await Promise.all(
        cases.map(async ({ path, shell = false, replace = false, initial = false }, index) => {
          const page = await browser.open()
          const label = `case ${index}`
          await open(page, `${app.origin}/server/a`)
          const [from, by] = initial ? ['/server/b', 'server'] : ['/local/b', 'client']
          if (initial) await open(page, `${app.origin}${from}`)
          else await click(page, from)
          await shows(page, from, by)
          await page.evaluate(() => Object.assign(window, { modes: [], sameDocument: true }))
          const files: string[] = []
          page.on('download', (download) => files.push(download.url()))
          // Hold this page's own loader request, so the cases do not wait for each other.
          const gate = Promise.withResolvers<void>()
          await page.route('**/data/local/later', async (route) => {
            await gate.promise
            await route.continue()
          })
          const go = (to: string, options = {}) =>
            page.evaluate(
              ([to, options]) =>
                void (
                  globalThis as unknown as { __ketNavigation: BrowserNavigation }
                ).__ketNavigation.navigate(to, options),
              [to, options] as const,
            )
          const loading = page.waitForRequest('**/data/local/later')
          await go(path, { replace })
          await loading
          for (const anchor of ['#details', '#lines'])
            if (shell) await go(anchor)
            else
              await page.evaluate((anchor) => {
                location.hash = anchor
              }, anchor)
          await page.waitForFunction(() => location.hash === '#lines')
          const downloaded = page.waitForEvent('download')
          gate.resolve()
          await downloaded
          await shows(page, from, by)
          await page.waitForTimeout(300)
          await shows(page, from, by)
          let distance = -1
          if (replace) {
            // No anchor of the address that led to the file is left ahead, to fetch it once more.
            distance = await forward(page)
            await shows(page, from, by)
          }
          assert.equal(files.length, 1, label)
          const visits = await page.evaluate(() => (window as unknown as { modes: string[] }).modes)
          assert.equal(
            visits.filter((visit) => visit.endsWith('/local/later')).length,
            path.split('later').length - 1,
            `${label}: ${visits.join()}`,
          )
          await back(page, '/server/a', distance)
          await shows(page, '/server/a', 'server')
          // The page before belongs to another document when this one was opened directly.
          assert.equal(await page.evaluate(() => 'sameDocument' in window), !initial, label)
          await page.context().close()
        }),
      )
    })
    void t.test('Back passes a page that redirected while the reader followed its anchors', async (t) => {
      const app = await shell(t)
      const later = (to: string) => '/local/later?to=' + encodeURIComponent(to)
      const cases: {
        to: string
        by?: string
        path?: string
        shell?: boolean
        replace?: boolean
        pop?: boolean
        initial?: boolean
        returned?: boolean
      }[] = [
        { to: '/local/c' },
        { to: '/local/c', shell: true },
        { to: '/server/c', by: 'server' },
        { to: '/local/c', path: later(later('/local/c')) },
        { to: '/local/c', replace: true },
        { to: '/local/c', pop: true },
        { to: '/server/c', by: 'server', path: '/local/later?document=1&to=%2Fserver%2Fc' },
        // The last anchor is the address the page was opened with, in another entry.
        ...[{}, { shell: true }, { replace: true }, { pop: true }, { initial: true }].map((how) => ({
          to: '/local/c',
          path: later('/local/c') + '#lines',
          ...how,
        })),
        // The reader is on the page's own entry again, with its anchors ahead.
        ...[{}, { replace: true }, { pop: true }, { initial: true }].map((how) => ({
          to: '/local/c',
          returned: true,
          ...how,
        })),
        // Nothing of this document comes before the page.
        { to: '/local/c', initial: true },
        {
          to: '/server/c',
          by: 'server',
          path: '/local/later?document=1&to=%2Fserver%2Fc',
          initial: true,
        },
        // Each page that redirects in its turn renews the entry left ahead.
        ...[{}, { shell: true }, { returned: true }].map((how) => ({
          to: '/local/c',
          path: later(later('/local/c')),
          initial: true,
          ...how,
        })),
        { to: '/local/c', path: later(later(later('/local/c'))), initial: true },
        {
          to: '/server/c',
          by: 'server',
          path: later('/local/later?document=1&to=%2Fserver%2Fc'),
          initial: true,
        },
      ]
      const run = (group: typeof cases, start: number) =>
        Promise.all(
          group.map(
            async (
              {
                to,
                by = 'client',
                path = later(to),
                shell = false,
                replace = false,
                pop = false,
                initial = false,
                returned = false,
              },
              index,
            ) => {
              const page = await browser.open()
              const label = `case ${start + index}`
              await open(page, `${app.origin}/server/a`)
              if (initial) await open(page, `${app.origin}/server/b`)
              else {
                await click(page, '/local/b')
                await shows(page, '/local/b')
              }
              if (pop) {
                // An entry another owner of history wrote, reached with Back.
                await page.evaluate((path) => {
                  history.pushState({}, '', path)
                  history.pushState({}, '', '/server/b')
                }, path)
              }
              await page.evaluate(() => Object.assign(window, { modes: [] }))
              const gate = Promise.withResolvers<void>()
              await page.route('**/data/local/later*', async (route) => {
                await gate.promise
                await route.continue()
              })
              const go = (to: string, options = {}) =>
                page.evaluate(
                  ([to, options]) =>
                    void (
                      globalThis as unknown as { __ketNavigation: BrowserNavigation }
                    ).__ketNavigation.navigate(to, options),
                  [to, options] as const,
                )
              const loading = page.waitForRequest('**/data/local/later*')
              if (pop) await page.evaluate(() => history.back())
              else await go(path, { replace: replace || initial })
              await loading
              for (const anchor of ['#details', '#lines'])
                if (shell) await go(anchor)
                else
                  await page.evaluate((anchor) => {
                    location.hash = anchor
                  }, anchor)
              await page.waitForFunction(() => location.hash === '#lines')
              if (returned) {
                await page.evaluate(() => history.go(-2))
                await page.waitForFunction(() => location.hash === '')
                await page.waitForTimeout(100)
              }
              gate.resolve()
              await shows(page, to, by)
              await ready(page)
              await page.waitForTimeout(300)
              // Forward from here finds none of the anchors, which would ask the page to redirect again.
              const distance = await forward(page)
              await shows(page, to, by)
              assert.equal(await page.evaluate(() => location.hash), '', label)
              const { native } = browser
              if (native && !initial)
                assert.ok(
                  !(await page.evaluate(
                    () =>
                      (window as unknown as { navigation?: { canGoForward: boolean } }).navigation
                        ?.canGoForward,
                  )),
                  label,
                )
              const before = replace || initial ? '/server/a' : '/local/b'
              await back(page, before, distance)
              await ready(page)
              await page.waitForTimeout(300)
              await shows(page, before)
              if (!pop && !initial) {
                // Forward leads to the page itself, not to an address that has to redirect again.
                await back(page, to, 1)
                await shows(page, to)
                assert.equal(await page.evaluate(() => location.hash), '', label)
              }
              const visits = await page.evaluate(
                () => (window as unknown as { modes?: string[] }).modes ?? [],
              )
              assert.ok(
                visits.filter((visit) => visit.endsWith('/local/later')).length <=
                  path.split('later').length - 1,
                `${label}: ${visits.join()}`,
              )
              await page.context().close()
            },
          ),
        )
      // A few pages at a time: a browser with all of them open is too slow to tell a wait from a failure.
      for (let start = 0; start < cases.length; start += 6) await run(cases.slice(start, start + 6), start)
    })
    void t.test('Back to a page that moved keeps the address of the page it opens', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/server/a`)
      // An entry another owner of history wrote, for an address whose loader redirects.
      await page.evaluate(() => history.pushState({}, '', '/local/moved?to=/local/c'))
      await click(page, '/local/b')
      await shows(page, '/local/b')
      await back(page, '/local/c')
      await shows(page, '/local/c', 'client')
      await back(page, '/local/b', 1)
      await shows(page, '/local/b', 'client')
      const modes = await page.evaluate(() => (window as unknown as { modes: string[] }).modes)
      assert.deepEqual(modes, ['push /local/b', 'pop /local/moved', 'replace /local/c', 'pop /local/b'])
      await page.context().close()
    })
    void t.test('two bundles share the router in declared order and both guard the page', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      const gate = Promise.withResolvers<void>()
      await page.route('**/assets/pages.mjs', async (route) => {
        await gate.promise
        await route.continue()
      })
      const second = page.waitForResponse('**/assets/more.mjs')
      await page.goto(`${app.origin}/server/a`, { waitUntil: 'commit' })
      await second
      gate.resolve()
      await ready(page)
      await click(page, '/more/a')
      await shows(page, '/more/a', 'more')
      await click(page, '/local/b')
      await shows(page, '/local/b', 'client')
      await back(page, '/more/a')
      await shows(page, '/more/a', 'more')
      for (const guard of ['leave', 'leaveMore']) {
        await page.evaluate((guard) => Object.assign(window, { [guard]: () => false }), guard)
        await click(page, '/local/c')
        await page.waitForTimeout(100)
        await shows(page, '/more/a', 'more')
        await page.evaluate((guard) => Object.assign(window, { [guard]: undefined }), guard)
      }
      await page.context().close()
    })
    void t.test(
      'a GET form opens the client page it leads to, also when only the anchor differs',
      async (t) => {
        const app = await shell(t)
        const page = await browser.open()
        await open(page, `${app.origin}/server/a`)
        app.requests.length = 0
        await page.click('#find button')
        await shows(page, '/local/search?q=one', 'client')
        assert.deepEqual(app.requests, ['/data/local/search?q=one'])
        await page.evaluate(() => {
          location.hash = 'row'
        })
        await page.click('#find button')
        await page.waitForFunction(() => location.hash === '')
        await shows(page, '/local/search?q=one', 'client')
        assert.equal(app.requests.length, 2)
        await page.context().close()
      },
    )
    void t.test('a download route is fetched once and leaves the page as it is', async (t) => {
      const app = await shell(t)
      const page = await browser.open()
      await open(page, `${app.origin}/local/a`)
      await click(page, '/local/b')
      await shows(page, '/local/b')
      const entries = await page.evaluate(() => {
        Object.assign(window, { leave: () => false, started: 0 })
        document.addEventListener(
          'ket:navigation-start',
          () => (window as unknown as { started: number }).started++,
        )
        return history.length
      })
      const files: string[] = []
      app.requests.length = 0
      for (const [ask, query] of [
        [() => click(page, '/local/orders.csv'), ''],
        [() => page.click('#export button'), '?q=one'],
        [
          () =>
            page.evaluate(() => {
              const { __ketNavigation } = globalThis as unknown as { __ketNavigation: BrowserNavigation }
              void __ketNavigation.navigate('/local/orders.csv?direct=1')
            }),
          '?direct=1',
        ],
      ] as const) {
        const [download] = await Promise.all([page.waitForEvent('download'), ask()])
        assert.equal(download.suggestedFilename(), 'orders.csv')
        files.push('file /local/orders.csv' + query)
        assert.deepEqual(app.requests, files)
        await shows(page, '/local/b', 'client')
      }
      await page.waitForTimeout(200)
      assert.deepEqual(app.requests, files)
      assert.deepEqual(
        await page.evaluate(() => [(window as unknown as { started: number }).started, history.length]),
        [0, entries],
      )
      await page.context().close()
    })
  })
})
