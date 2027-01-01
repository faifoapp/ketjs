import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  buildAssetRelease,
  bootDeployment,
  compose,
  defineDeployment,
  defineModule,
  defineTheme,
  page,
} from '@faifoapp/ketjs'
import type { AssetDelivery, AssetBuildOptions } from '@faifoapp/ketjs'
import { html } from '@faifoapp/ketjs-view'

const env = { KET_LOG: 'null', KET_SQLITE: ':memory:' }
const cache = 'public, max-age=31536000, immutable'
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ket-asset-release-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const directory = join(dir, 'dist')
  const write = (name: string, source: string) => writeFile(join(dir, name), source)
  await write(
    'list.mjs',
    `
    import { signal } from '/_ket/view/index.js'
    export { signal }
    export { revision } from '/_ket/chunk/ket-chunk-ABCDEFGH.mjs'
    export const details = () => import('./details.mjs')
    export const label = "import('/_ket/view/ignored.js')"
    ${' '.repeat(2000)}
  `,
  )
  await write('details.mjs', "export { revision } from './list.mjs'; export * from '/_ket/view/mirror.js'")
  await write('shell.mjs', "export { signal } from '/_ket/view/index.js'")
  await write('ket-chunk-ABCDEFGH.mjs', 'export const revision = 1')
  await write('package.css', '@import "palette.css" layer(ui); .img {background:url(icon.svg?v=2#mark)}')
  await write('palette.css', '@font-face {font-family: Demo; src: url(font.woff2)}')
  await write('icon.svg', '<svg/>')
  await write('font.woff2', 'font-one')
  await write('theme.css', 'body {color: red}')
  await write('private.js', 'do not publish')
  const kit = defineModule({
    name: 'store',
    assets: dir,
    styles: [pathToFileURL(join(dir, 'package.css'))],
    islands: { 'store.list': { view: () => ({ view: () => html`<div></div>` }), client: 'list.mjs' } },
    behaviors: { 'store.shell': { client: 'shell.mjs' } },
  })
  const theme = defineTheme({
    name: 'paper',
    assets: dir,
    styles: ['theme.css'],
    tokens: { accent: '#00c' },
    templates: { layout: '<html><body></body></html>' },
  })
  const build = (options: Partial<AssetBuildOptions> = {}) =>
    buildAssetRelease(compose([kit, theme]), { directory, ...options })
  const boot = (assetDelivery: AssetDelivery) =>
    bootDeployment(
      defineDeployment({
        name: 'storefront',
        modules: [kit],
        theme,
        serve: {
          assetDelivery,
          routes: (ctx) => ({
            '/orders': async (_url, req) =>
              page({
                body: ctx.document({
                  lang: 'en',
                  head: await ctx.styles(req),
                  body: html`<main>Orders</main>`,
                }),
              }),
          }),
        },
      }),
      { env, port: 0 },
    )
  return { write, directory, build, boot }
}

test('one graph covers SSR, navigation, lazy imports, shared view, theme and package CSS across releases', async (t) => {
  const { write, directory, build, boot } = await fixture(t)
  const first = await build()
  assert.deepEqual(first, JSON.parse(await readFile(join(directory, first.version, 'manifest.json'), 'utf8')))
  await write('font.woff2', 'font-two')
  const fonts = await build()
  assert.notEqual(first.version, fonts.version)
  await write('ket-chunk-ABCDEFGH.mjs', 'export const revision = 2')
  const second = await build()
  assert.notEqual(second.version, fonts.version)
  assert.deepEqual(second, await build())
  const config = { directory, base: '/static', version: second.version, retain: [first.version] }
  const server = await boot(config)
  t.after(() => server.close())
  const at = 'http://127.0.0.1:' + server.port
  const get = (path: string, headers: Record<string, string> = {}) => fetch(at + path, { headers })
  const root = '/static/' + second.version + '/'
  for (const navigation of ['', 'fragment-v1']) {
    const response = await get('/orders', { 'x-ket-navigation': navigation })
    assert.equal(response.status, 200)
    assert.notEqual(response.headers.get('cache-control'), cache)
    const doc = await response.text()
    assert.ok(doc.includes(root + 'asset/store.style-0/package.css'))
    assert.ok(doc.includes(root + 'asset/paper/theme.css'))
    assert.ok(doc.includes('src="/_ket/islands.js"'))
  }
  const bootstrap = await get('/_ket/islands.js')
  const js = await bootstrap.text()
  assert.equal(bootstrap.headers.get('cache-control'), 'no-cache')
  for (const path of ['view/index.js', 'asset/store/list.mjs', 'asset/store/shell.mjs'])
    assert.ok(js.includes(root + path), path)
  const tokens = await get('/_ket/tokens.css')
  assert.equal(tokens.headers.get('cache-control'), 'no-cache')
  assert.match(await tokens.text(), /--ket-accent/)
  for (const [release, revision, font] of [
    [first, 1, 'font-one'],
    [second, 2, 'font-two'],
  ] as const) {
    const prefix = '/static/' + release.version + '/'
    const location = join(directory, release.version)
    const load = (path: string) => import(pathToFileURL(join(location, path)).href)
    const list = await load('asset/store/list.mjs')
    assert.equal(list.revision, revision)
    assert.equal((await list.details()).revision, revision)
    assert.equal(list.signal, (await load('asset/store/shell.mjs')).signal)
    assert.equal(list.label, "import('/_ket/view/ignored.js')")
    for (const file of release.files) {
      const response = await get(prefix + file.path, { cookie: 'tenant=other', 'accept-language': 'fr' })
      assert.equal(response.status, 200, file.path)
      assert.equal(response.headers.get('cache-control'), cache)
      assert.equal(response.headers.get('access-control-allow-origin'), '*')
      assert.equal(response.headers.get('content-type'), file.contentType)
      assert.equal(hash(Buffer.from(await response.arrayBuffer())), file.sha256)
    }
    const style = prefix + 'asset/store.style-0/'
    assert.match(
      await (await get(style + 'package.css')).text(),
      /palette\.css.*layer\(ui\).*icon\.svg\?v=2#mark/su,
    )
    assert.equal(await (await get(style + 'font.woff2')).text(), font)
    assert.ok(release.files.some((file) => file.path === 'view/mirror.js'))
  }
  const path = root + 'asset/store/list.mjs'
  const original = await get(path, { 'accept-encoding': 'identity' })
  const tag = original.headers.get('etag')!
  const source = await original.text()
  await writeFile(join(directory, second.version, 'asset/store/list.mjs'), 'changed')
  for (const encoding of ['gzip', 'br']) {
    const headers = { 'accept-encoding': encoding }
    const response = await get(path, headers)
    assert.equal(response.headers.get('content-encoding'), encoding)
    assert.equal(response.headers.get('vary'), 'Accept-Encoding')
    assert.notEqual(response.headers.get('etag'), tag)
    assert.equal(await response.text(), source)
    const cached = await get(path, { ...headers, 'if-none-match': response.headers.get('etag')! })
    assert.equal(cached.status, 304)
    assert.equal(cached.headers.get('cache-control'), cache)
  }
  const head = await fetch(at + path, { method: 'HEAD', headers: { 'accept-encoding': 'identity' } })
  assert.equal(head.headers.get('etag'), tag)
  assert.equal(await head.text(), '')
  for (const bad of [
    root + 'manifest.json',
    root + 'asset/store/private.js',
    root + 'view/index.js.map',
    '/static/asset/store/list.mjs',
    '/static/' + fonts.version + '/asset/store/list.mjs',
    root + 'asset/store/%2Flist.mjs',
  ]) {
    const response = await get(bad)
    assert.equal(response.status, 404, bad)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
  assert.equal((await get('/_ket/asset/store/vdeadbeef/list.mjs')).status, 404)
  assert.equal((await get('/_ket/asset/store/list.mjs')).headers.get('cache-control'), 'no-cache')
  await assert.rejects(boot(config), /Invalid browser asset/)
  const tampered = second.files.find((file) => file.path === 'asset/store/list.mjs')!
  tampered.size = 7
  tampered.sha256 = hash(Buffer.from('changed'))
  await writeFile(join(directory, second.version, 'manifest.json'), JSON.stringify(second))
  await assert.rejects(boot(config), /Invalid asset manifest/)
})

test('origin rebasing and missing, escaped or dynamic dependencies fail closed', async (t) => {
  const { build, boot, directory, write } = await fixture(t)
  const { version } = await build()
  const server = await boot({ directory, version, base: 'https://static.example.com/store/' })
  t.after(() => server.close())
  const at = 'http://127.0.0.1:' + server.port
  const response = await fetch(at + '/orders')
  const policy = response.headers.get('content-security-policy')!
  assert.match(policy, /(?:^|; )style-src 'self' 'unsafe-inline' https:\/\/static\.example\.com(?:;|$)/u)
  assert.match(policy, /(?:^|; )font-src 'self' https:\/\/static\.example\.com(?:;|$)/u)
  assert.match(policy, /(?:^|; )img-src 'self' data: blob: https:\/\/static\.example\.com(?:;|$)/u)
  assert.ok(
    (await response.text()).includes(
      'https://static.example.com/store/' + version + '/asset/store.style-0/package.css',
    ),
  )
  const js = await (await fetch(at + '/_ket/islands.js')).text()
  assert.ok(js.includes('https://static.example.com/store/' + version + '/view/index.js'))
  for (const base of ['/', '/_ket', '/_ket/fn', '//example.com', '/a/../b', 'https://example.com?q=1'])
    await assert.rejects(boot({ directory, version, base }), /assetDelivery.base/)
  await write('list.mjs', "import './missing.js'")
  await assert.rejects(build(), /ENOENT/)
  await write('list.mjs', "import '../other/x.js'")
  await assert.rejects(build(), /escapes/)
  await write('list.mjs', 'export const next = path => import(path)')
  await assert.rejects(build(), /computed imports/)
  await write(
    'list.mjs',
    "const target=new URL('./details.mjs?v=4',import.meta.url).href; export const next=()=>import(target); export const revision=3",
  )
  const linked = await build({ dynamicImports: { '/_ket/asset/store/list.mjs': ['./details.mjs'] } })
  const entry = await import(pathToFileURL(join(directory, linked.version, 'asset/store/list.mjs')).href)
  assert.equal((await entry.next()).revision, 3)
})

test('optional S3 and R2 publishing signs only manifest files and rejects conflicting keys', async (t) => {
  const { build } = await fixture(t)
  const bucket = new Map<string, { bytes: Buffer; headers: Headers }>()
  const s3 = {
    endpoint: 'https://storage.example.com',
    bucket: 'public',
    region: 'auto',
    accessKeyId: 'test',
    secretAccessKey: 'dummy-secret',
    pathStyle: true,
    prefix: 'store',
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      assert.equal(url.host, 'storage.example.com')
      const headers = new Headers(init?.headers)
      assert.ok(headers.get('authorization')?.includes('/auto/s3/aws4_request'))
      const existing = bucket.get(url.pathname)
      if (init?.method === 'GET')
        return new Response(existing!.bytes.toString(), { headers: existing!.headers })
      assert.equal(init?.method, 'PUT')
      assert.equal(headers.get('if-none-match'), '*')
      assert.equal(headers.get('cache-control'), cache)
      const bytes = Buffer.from(await new Response(init?.body).arrayBuffer())
      assert.equal(headers.get('x-amz-content-sha256'), hash(bytes))
      if (existing) return new Response(null, { status: 412 })
      bucket.set(url.pathname, { bytes, headers })
      return new Response(null, { status: 200 })
    }) as typeof fetch,
  }
  const release = await build({ s3 })
  assert.equal(bucket.size, release.files.length)
  assert.ok(!JSON.stringify(release).includes(s3.secretAccessKey))
  for (const file of release.files) {
    const asset = bucket.get('/public/store/' + release.version + '/' + file.path)!
    assert.equal(hash(asset.bytes), file.sha256)
    assert.equal(asset.headers.get('content-type'), file.contentType)
  }
  assert.deepEqual(await build({ s3 }), release)
  bucket.values().next().value!.bytes = Buffer.from('wrong')
  await assert.rejects(build({ s3 }), /conflicts/)
})
