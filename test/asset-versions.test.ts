import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import {
  bootDeployment,
  buildAssetRelease,
  compose,
  defineDeployment,
  defineModule,
  text,
} from '@faifoapp/ketjs'
import type { AssetDelivery } from '@faifoapp/ketjs'

const env = { KET_LOG: 'null', KET_SQLITE: ':memory:' }
const immutable = 'public, max-age=31536000, immutable'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ket-asset-versions-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const write = (name: string, source: string) => writeFile(join(dir, name), source)
  await write('shell.mjs', 'export const shell = () => 1')
  await write('logo.svg', '<svg/>')
  await write('extra.mjs', 'export const extra = 1')
  await write('notes.txt.ts', 'private source')
  const shop = () =>
    defineModule({
      name: 'shop',
      assets: dir,
      behaviors: { 'shop.shell': { client: 'shell.mjs', export: 'shell' } },
    })
  const boot = async (assetDelivery?: AssetDelivery) => {
    const server = await bootDeployment(
      defineDeployment({
        name: 'shop_app',
        modules: [shop()],
        headless: true,
        serve: {
          ...(assetDelivery ? { assetDelivery } : {}),
          routes: (ctx) => ({
            '/asset-url': async (url) => {
              try {
                return text(ctx.assetUrl(url.searchParams.get('path')!))
              } catch (error) {
                return text((error as { code?: string }).code ?? String(error), { status: 500 })
              }
            },
          }),
        },
      }),
      { env, port: 0 },
    )
    const get = (path: string) => fetch('http://127.0.0.1:' + server.port + path)
    const assetUrl = async (path: string) => (await get('/asset-url?path=' + encodeURIComponent(path))).text()
    return { server, get, assetUrl }
  }
  return { dir, write, shop, boot }
}

test('a behavior carries its file version, and changing it changes the build', async (t) => {
  const { write, boot } = await fixture(t)
  const inspect = async () => {
    const { server, get } = await boot()
    try {
      const bootstrap = await get('/_ket/islands.js')
      const src = /\/_ket\/asset\/shop\/v[0-9a-f]{8}\/shell\.mjs/u.exec(await bootstrap.text())?.[0]
      assert.ok(src, 'the browser runtime names the versioned behavior')
      const file = await get(src)
      assert.equal(file.status, 200)
      assert.equal(file.headers.get('cache-control'), immutable)
      return { src, build: bootstrap.headers.get('x-ket-build') }
    } finally {
      await server.close()
    }
  }
  const first = await inspect()
  assert.ok(first.build)
  assert.deepEqual(await inspect(), first, 'an unchanged file keeps its URL and build')
  await write('shell.mjs', 'export const shell = () => 2')
  const second = await inspect()
  assert.notEqual(second.src, first.src)
  assert.notEqual(second.build, first.build)
})

test('a missing chunk or asset is a 404 that nothing may store', async (t) => {
  const { boot, shop, dir } = await fixture(t)
  const directory = join(dir, 'dist')
  const { version } = await buildAssetRelease(compose([shop()], { headless: true }), { directory })
  for (const delivery of [undefined, { directory, version, base: '/static' }]) {
    const { server, get } = await boot(delivery)
    try {
      for (const path of [
        '/_ket/chunk/ket-chunk-MISSING1.mjs',
        '/_ket/chunk/other.mjs',
        '/_ket/asset/shop/gone.mjs',
        '/_ket/asset/shop/notes.txt.ts',
      ]) {
        const response = await get(path)
        assert.equal(response.status, 404, path)
        assert.equal(response.headers.get('cache-control'), 'no-store', path)
      }
    } finally {
      await server.close()
    }
  }
})

test('ctx.assetUrl names the versioned file without a release', async (t) => {
  const { boot } = await fixture(t)
  const { server, get, assetUrl } = await boot()
  t.after(() => server.close())
  const logo = await assetUrl('shop/logo.svg')
  assert.match(logo, /^\/_ket\/asset\/shop\/v[0-9a-f]{8}\/logo\.svg$/u)
  const served = await get(logo)
  assert.equal(served.headers.get('cache-control'), immutable)
  assert.equal(await served.text(), '<svg/>')
  for (const bad of [
    'shop/gone.svg',
    'other/logo.svg',
    'shop/../logo.svg',
    'shop/notes.txt.ts',
    'logo.svg',
    '',
  ])
    assert.equal(await assetUrl(bad), 'E_UNKNOWN_ASSET', bad)
})

test('ctx.assetUrl names the file inside the active release, on any base', async (t) => {
  const { boot, shop, dir } = await fixture(t)
  const directory = join(dir, 'dist')
  const { version } = await buildAssetRelease(compose([shop()], { headless: true }), {
    directory,
    entries: ['/_ket/asset/shop/logo.svg'],
  })
  for (const base of ['/static', 'https://static.example.com/shop']) {
    const { server, get, assetUrl } = await boot({ directory, version, base })
    try {
      const logo = await assetUrl('shop/logo.svg')
      assert.equal(logo, base + '/' + version + '/asset/shop/logo.svg')
      assert.equal(await assetUrl('shop/shell.mjs'), base + '/' + version + '/asset/shop/shell.mjs')
      if (base === '/static') assert.equal((await get(logo)).headers.get('cache-control'), immutable)
      // On disk but not published: a URL outside the release would break its guarantee.
      assert.equal(await assetUrl('shop/extra.mjs'), 'E_UNKNOWN_ASSET')
    } finally {
      await server.close()
    }
  }
})
