import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { test } from 'node:test'
import { bootDeployment, defineDeployment, defineModule } from '@faifoapp/ketjs'
import { renderSpecPage, specLocale } from '@faifoapp/lantern'
import { lanternRoutes } from '@faifoapp/lantern/ketjs'

const fixture = JSON.parse(readFileSync(new URL('./reference.openapi.json', import.meta.url), 'utf8'))
const freeze = (value) => {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}
const document = freeze(structuredClone(fixture))
// This fixture host owns header negotiation and passes one supported locale to the adapter.
const localeForRequest = (request) =>
  (request.headers['accept-language'] ?? '')
    .split(',')
    .map((choice) => {
      const [tag, weight] = choice
        .trim()
        .toLowerCase()
        .split(/\s*;\s*q=/)
      return { locale: tag, weight: weight === undefined ? 1 : Number(weight) }
    })
    .filter(({ locale, weight }) => /^(en|vi|ja|zh|es)(-|$)/.test(locale) && weight > 0 && weight <= 1)
    .sort((a, b) => b.weight - a.weight)[0]?.locale

const assetTypes = {
  'ketspec.mjs': 'text/javascript',
  'design-system.css': 'text/css',
  'ketspec.css': 'text/css',
  'logo-light.svg': 'image/svg+xml',
  'logo-dark.svg': 'image/svg+xml',
  'mark.svg': 'image/svg+xml',
}

const embedded = (html) => {
  const json = html.match(/<script type="application\/json" id="spec-document"[^>]*>(.*?)<\/script>/s)?.[1]
  assert.ok(json, 'the page embeds an OpenAPI document')
  return JSON.parse(json)
}

test('Lantern routes use the public KetJS RC4 HTTP, auth and CSP contracts', async (t) => {
  const reference = defineModule({
    name: 'reference',
    routes: {
      ...lanternRoutes({ path: '/spec', document }),
      ...lanternRoutes({ path: '/enabled', document, enabled: true }),
      ...lanternRoutes({ path: '/disabled', document, enabled: false, anonymous: true }),
      ...lanternRoutes({
        path: '/mounted/disabled',
        document,
        enabled: false,
        anonymous: true,
        basePath: () => '/gateway',
      }),
      ...lanternRoutes({
        path: '/tune/spec',
        document,
        anonymous: true,
        tryIt: 'same-origin',
        locale: (request) => specLocale(localeForRequest(request)),
        theme: 'dark',
        timeoutSeconds: 12,
        renderPage: async (options, req) => {
          assert.match(req.url, /^\/tune\/spec/)
          return `${renderSpecPage(options)}<!-- synthetic host renderer -->`
        },
      }),
      ...lanternRoutes({ path: '/same-origin', document, anonymous: true, tryIt: 'same-origin' }),
      ...lanternRoutes({
        path: '/mounted/spec',
        document,
        anonymous: true,
        tryIt: 'same-origin',
        basePath: () => '/gateway',
      }),
    },
  })
  const app = await bootDeployment(
    defineDeployment({
      name: 'lantern_reference',
      modules: [reference],
      headless: true,
      serve: {
        permissions: async () => [],
        resolveIdentity: ({ req }) =>
          req.headers.authorization === 'Bearer fixture'
            ? { userId: 'fixture', company: null, companies: [] }
            : null,
      },
    }),
    {
      env: { KET_SQLITE: ':memory:' },
      port: 0,
      log: () => {},
      openLog: () => ({ name: 'fixture', write() {} }),
    },
  )
  t.after(() => app.close())
  const get = (path, init) => fetch(`http://127.0.0.1:${app.port}${path}`, init)

  await t.test('default auth protects the root page and every asset', async () => {
    const redirect = await get('/spec?operation=getNote', {
      redirect: 'manual',
      headers: { accept: 'text/html' },
    })
    assert.equal(redirect.status, 303)
    assert.equal(redirect.headers.get('location'), '/login?next=%2Fspec%3Foperation%3DgetNote')
    await redirect.text()
    for (const mount of ['/spec', '/enabled'])
      for (const path of [mount, ...Object.keys(assetTypes).map((name) => `${mount}/${name}`)]) {
        const response = await get(path)
        assert.equal(response.status, 401, path)
        await response.text()
        const authenticated = await get(path, { headers: { authorization: 'Bearer fixture' } })
        assert.equal(authenticated.status, 200, path)
        const body = await authenticated.text()
        if (path === mount) {
          assert.deepEqual(embedded(body), fixture)
          assert.ok(body.includes(`src="${mount}/ketspec.mjs"`))
        }
      }
  })

  await t.test(
    'disabled routes omit the page and all six assets even with affirmative request input',
    async () => {
      for (const mount of ['/disabled', '/mounted/disabled']) {
        for (const path of [mount, ...Object.keys(assetTypes).map((name) => `${mount}/${name}`)]) {
          for (const method of ['GET', 'HEAD']) {
            const result = await get(`${path}?enabled=true`, {
              method,
              headers: { authorization: 'Bearer fixture', 'x-lantern-enabled': 'true' },
            })
            assert.equal(result.status, 404, `${method} ${path}`)
            assert.doesNotMatch(await result.text(), /spec-document|class="spec-payload-editor"/)
          }
        }
      }
      assert.deepEqual(lanternRoutes({ path: '/disabled', document, enabled: false }), {})
    },
  )

  await t.test('anonymous opt-in serves the prefixed page and its six fixed assets', async () => {
    const response = await get('/tune/spec?operation=getNote&group=Notes&q=note&keep=yes', {
      headers: { 'accept-language': 'vi,en;q=0.8' },
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const html = await response.text()
    assert.match(html, /<html lang="vi" data-theme="dark">/)
    assert.match(html, /<title>Read a note · Notebook API · Lantern<\/title>/)
    assert.ok(html.includes('href="/tune/spec?keep=yes&amp;operation=createNote#spec-operation-createNote"'))
    assert.ok(html.includes('data-spec-timeout="12"'))
    assert.ok(html.endsWith('<!-- synthetic host renderer -->'))
    for (const name of Object.keys(assetTypes)) assert.ok(html.includes(`"/tune/spec/${name}"`), name)
    const nonce = response.headers.get('content-security-policy')?.match(/'nonce-([^']+)'/)?.[1]
    assert.ok(nonce, 'KetJS supplies a CSP nonce')
    assert.ok(html.includes(`<script type="application/json" id="spec-document" nonce="${nonce}">`))
    assert.ok(html.includes(`<script type="module" src="/tune/spec/ketspec.mjs" nonce="${nonce}">`))
    assert.deepEqual(embedded(html), { ...fixture, servers: [{ url: '/tune' }] })
    const root = await get('/same-origin')
    assert.deepEqual(embedded(await root.text()), { ...fixture, servers: [{ url: '/' }] })
    assert.deepEqual(document, fixture, 'try-it settings do not mutate the input document')

    const translated = await get('/tune/spec', { headers: { 'accept-language': 'es-MX,ja;q=0.5' } })
    const translatedHtml = await translated.text()
    assert.match(translatedHtml, /<html lang="es" data-theme="dark">/)
    assert.match(translatedHtml, /URL del JSON de OpenAPI/)

    for (const [path, type] of [
      ['/tune/spec', 'text/html'],
      ...Object.entries(assetTypes).map(([name, type]) => [`/tune/spec/${name}`, type]),
    ]) {
      const full = await get(path)
      assert.equal(full.status, 200, path)
      assert.equal(full.headers.get('content-type'), `${type}; charset=utf-8`, path)
      assert.ok((await full.text()).length > 0, path)

      const head = await get(path, { method: 'HEAD' })
      assert.equal(head.status, 200, path)
      assert.equal(head.headers.get('content-type'), full.headers.get('content-type'), path)
      assert.equal(await head.text(), '', path)

      const unsupported = await get(path, { method: 'POST' })
      assert.equal(unsupported.status, 405, path)
      assert.equal(unsupported.headers.get('allow'), 'GET, HEAD', path)
      await unsupported.text()
    }
    for (const path of ['/tune/spec/unknown.svg', '/tune/spec/%2e%2e%2fpackage.json', '/tune/notes/42']) {
      const missing = await get(path)
      assert.equal(missing.status, 404, path)
      await missing.text()
    }
  })

  await t.test('a host that strips its own prefix can supply the external mount', async () => {
    const gateway = createServer((incoming, response) => {
      assert.ok(incoming.url.startsWith('/gateway/'))
      const upstream = request(
        { hostname: '127.0.0.1', port: app.port, path: incoming.url.slice('/gateway'.length) },
        (result) => {
          response.writeHead(result.statusCode, result.headers)
          result.pipe(response)
        },
      )
      upstream.on('error', (error) => response.destroy(error))
      upstream.end()
    }).listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    try {
      const origin = `http://127.0.0.1:${gateway.address().port}`
      const response = await fetch(`${origin}/gateway/mounted/spec?operation=getNote&keep=yes`)
      assert.equal(response.status, 200)
      const html = await response.text()
      assert.ok(
        html.includes(
          'href="/gateway/mounted/spec?keep=yes&amp;operation=createNote#spec-operation-createNote"',
        ),
      )
      assert.ok(html.includes('src="/gateway/mounted/spec/ketspec.mjs"'))
      assert.deepEqual(embedded(html), { ...fixture, servers: [{ url: '/gateway/mounted' }] })
      const asset = await fetch(`${origin}/gateway/mounted/spec/ketspec.mjs`)
      assert.equal(asset.status, 200)
      assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8')
      assert.ok((await asset.text()).length > 0)
      for (const path of ['disabled', ...Object.keys(assetTypes).map((name) => `disabled/${name}`)]) {
        const missing = await fetch(`${origin}/gateway/mounted/${path}`)
        assert.equal(missing.status, 404, path)
        await missing.text()
      }
    } finally {
      await new Promise((resolve, reject) => gateway.close((error) => (error ? reject(error) : resolve())))
    }
  })
})

test('Lantern route definitions accept literal paths only', () => {
  for (const path of [
    'spec',
    '//spec',
    '/spec/',
    '/spec/:param',
    '/spec/*',
    '/a/../spec',
    '/a?spec',
    '/a#spec',
  ]) {
    assert.throws(() => lanternRoutes({ path, document }), /absolute, literal paths/, path)
  }
})
