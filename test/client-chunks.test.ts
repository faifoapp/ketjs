import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from 'node:zlib'
import { compose, createKetServer, defineModule, sqliteAdapter } from '@faifoapp/ketjs'
import { CHUNK_FILE, createIslandCompiler } from '../packages/ketjs-view-tools/src/island-build.ts'
import { chunkFiles } from '../packages/ketjs/src/server/assets.ts'
import { devIslandClient } from '../packages/ketjs/src/server/dev-islands.ts'
import { negotiateEncoding } from '../packages/ketjs/src/server/static-files.ts'

/** A dependency several entries share, like `marked` in a dialog bundle. */
const LIBRARY_MARKER = 'fixture-markdown-library-v1'
const library = [
  `export const marker = '${LIBRARY_MARKER}'`,
  // Enough distinct code that a bundler would never inline it by accident.
  ...Array.from(
    { length: 60 },
    (_, index) => `export const rule${index} = (text) => text.replace(/${index}/g, '<${index}>')`,
  ),
  `export const render = (text) => [${Array.from({ length: 60 }, (_, index) => `rule${index}`).join(', ')}].reduce((value, rule) => rule(value), marker + text)`,
].join('\n')

const fixtureApp = async () => {
  const root = await mkdtemp(join(tmpdir(), 'ket-client-chunks-'))
  await mkdir(join(root, 'node_modules/fixture-markdown'), { recursive: true })
  await writeFile(
    join(root, 'node_modules/fixture-markdown/package.json'),
    '{"name":"fixture-markdown","type":"module","main":"index.js"}',
  )
  await writeFile(join(root, 'node_modules/fixture-markdown/index.js'), library)
  await mkdir(join(root, 'src'))
  for (const name of ['shell', 'combo-dialog', 'order-dialog'])
    await writeFile(
      join(root, `src/${name}.ts`),
      `import { render } from 'fixture-markdown'\nimport { signal } from '@faifoapp/ketjs-view'\nimport { createStore } from '@faifoapp/ketjs-view/store'\nexport const ${name.replace('-', '_')} = () => [render('${name}'), signal, createStore]\n`,
    )
  return root
}

test('three client entries that share a library load it from one hashed chunk', async (t) => {
  const root = await fixtureApp()
  t.after(() => rm(root, { force: true, recursive: true }))
  const config = {
    islands: { 'backend.shell': { entry: 'src/shell.ts', output: 'modules/backend/assets/shell.mjs' } },
    clients: {
      'combo-dialog': { entry: 'src/combo-dialog.ts', output: 'modules/product/assets/combo-dialog.mjs' },
      'order-dialog': { entry: 'src/order-dialog.ts', output: 'modules/sale/assets/order-dialog.mjs' },
    },
    chunks: 'modules/backend/assets/chunks',
  }
  const compiler = await createIslandCompiler(root, config, { production: true })
  try {
    const built = await compiler.build(new Set())
    assert.deepEqual([...built.keys()], ['backend.shell', 'combo-dialog', 'order-dialog'])
    const chunks = [...compiler.chunks()]
    assert.ok(chunks.length >= 1)
    for (const [file] of chunks) assert.match(file, CHUNK_FILE)

    // The library is in exactly one output, and that output is a chunk.
    const holding = chunks.filter(([, bytes]) => Buffer.from(bytes).toString().includes(LIBRARY_MARKER))
    assert.equal(holding.length, 1)
    const [libraryChunk] = holding[0] as [string, Uint8Array]
    for (const [name, bytes] of built) {
      const code = Buffer.from(bytes).toString()
      assert.ok(!code.includes(LIBRARY_MARKER), `${name} must not copy the library`)
      assert.ok(code.includes(`"/_ket/chunk/${libraryChunk}"`), `${name} imports the shared chunk by URL`)
      assert.ok(!code.includes('"./'), `${name} has no relative import`)
      // The view runtime stays one copy, served by the framework.
      assert.match(code, /"\/_ket\/view\/index\.js"/u)
      assert.match(code, /"\/_ket\/view\/store\.js"/u)
    }

    // Outputs keep their declared paths; chunks land in the chunk directory with compressed copies.
    for (const output of Object.values({ ...config.islands, ...config.clients }).map((entry) => entry.output))
      assert.ok((await readFile(join(root, output))).byteLength > 0)
    const chunkDir = join(root, config.chunks)
    const written = await readdir(chunkDir)
    assert.ok(written.includes(libraryChunk))
    assert.ok(written.includes(`${libraryChunk}.br`))
    assert.ok(written.includes(`${libraryChunk}.gz`))
    const raw = await readFile(join(chunkDir, libraryChunk))
    assert.deepEqual(brotliDecompressSync(await readFile(join(chunkDir, `${libraryChunk}.br`))), raw)
    assert.deepEqual(gunzipSync(await readFile(join(chunkDir, `${libraryChunk}.gz`))), raw)

    // A change to the library renames its chunk but open pages can still fetch the previous build.
    await writeFile(
      join(root, 'node_modules/fixture-markdown/index.js'),
      `${library}\nexport const extra = 1`,
    )
    const rebuilt = await compiler.build(new Set([join(root, 'node_modules/fixture-markdown/index.js')]))
    assert.equal(rebuilt.size, 3)
    const after = await readdir(chunkDir)
    assert.ok(!compiler.chunks().has(libraryChunk))
    for (const suffix of ['', '.gz', '.br']) assert.ok(after.includes(libraryChunk + suffix))
    assert.ok(after.some((file) => file !== libraryChunk && CHUNK_FILE.test(file)))

    const untracked = 'ket-chunk-UNOWNED1.mjs'
    await writeFile(join(chunkDir, untracked), 'not from this build')
    const input = join(root, 'node_modules/fixture-markdown/index.js')
    await writeFile(input, library.replace(LIBRARY_MARKER, 'third generation'))
    await compiler.build(new Set([input]))
    const remaining = await readdir(chunkDir)
    for (const suffix of ['', '.gz', '.br']) assert.ok(!remaining.includes(libraryChunk + suffix))
    assert.ok(remaining.includes(untracked))

    // A file no entry reads rebuilds nothing.
    assert.equal((await compiler.build(new Set([join(root, 'README.md')]))).size, 0)
  } finally {
    await compiler.close()
  }
})

test('production checks every destination against all inputs before writing anything', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ket-output-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const original = 'export const value = 42'
  await writeFile(join(root, 'shared.mjs'), original)
  await writeFile(join(root, 'one.mjs'), 'export { value } from "./shared.mjs"')
  await writeFile(join(root, 'two.mjs'), original)
  for (const output of ['two.mjs', 'shared.mjs', 'out.mjs.gz']) {
    const compiler = await createIslandCompiler(
      root,
      {
        clients: { two: { entry: 'two.mjs', output: 'out.mjs' }, one: { entry: 'one.mjs', output } },
      },
      { production: true },
    )
    try {
      await assert.rejects(compiler.build(new Set()), /overwrite input|More than one client output/)
      assert.equal(await readFile(join(root, 'two.mjs'), 'utf8'), original)
      assert.equal(await readFile(join(root, 'shared.mjs'), 'utf8'), original)
      await assert.rejects(readFile(join(root, 'out.mjs')), { code: 'ENOENT' })
    } finally {
      await compiler.close()
    }
  }
})

test('client builds distinguish module imports from strings and preserve lazy chunks across builds', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ket-lazy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const main = join(root, 'main.ts')
  const lazy = join(root, 'lazy.ts')
  await writeFile(
    main,
    'export const examples = ["./entry-2.mjs","./ket-chunk-ABCDEFGH.mjs"]; export const load = () => import("./lazy.ts")',
  )
  await writeFile(lazy, 'export default 1')
  const config = { clients: { main: { entry: 'main.ts', output: 'assets/main.mjs' } } }
  const build = async () => {
    const compiler = await createIslandCompiler(root, config, { production: true })
    try {
      await compiler.build(new Set())
      const [chunk] = compiler.chunks().keys()
      assert.ok(chunk)
      const code = await readFile(join(root, 'assets/main.mjs'), 'utf8')
      assert.ok(code.includes('./entry-2.mjs'))
      assert.ok(code.includes('./ket-chunk-ABCDEFGH.mjs'))
      assert.ok(code.includes('/_ket/chunk/' + chunk))
      return chunk
    } finally {
      await compiler.close()
    }
  }
  const first = await build()
  const bytes = await readFile(join(root, 'assets', first))
  await writeFile(lazy, 'export default 2')
  const second = await build()
  assert.notEqual(second, first)
  assert.equal(await build(), second)
  assert.deepEqual(await readFile(join(root, 'assets', first)), bytes)
  await writeFile(lazy, 'export default 3')
  const third = await build()
  assert.notEqual(third, second)
  const retained = (await readdir(join(root, 'assets'))).filter((file) => CHUNK_FILE.test(file))
  assert.deepEqual(retained.sort(), [second, third].sort())
  const compiler = await createIslandCompiler(
    root,
    { clients: { ...config.clients, lazy: { entry: 'lazy.ts', output: 'assets/lazy.mjs' } } },
    { production: true },
  )
  try {
    await assert.rejects(compiler.build(new Set()), /imports another entry/)
  } finally {
    await compiler.close()
  }
})

test('a failed chunk write leaves the live entry and chunk history alone', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ket-publish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'main.ts'), 'export const load = () => import("./lazy.ts")')
  await writeFile(join(root, 'lazy.ts'), 'export default 1')
  const entry = join(root, 'main.mjs')
  const compiler = await createIslandCompiler(
    root,
    {
      clients: { main: { entry: 'main.ts', output: 'main.mjs' } },
      chunks: 'chunks',
    },
    { production: true },
  )
  try {
    await compiler.build(new Set())
    const history = join(root, 'chunks/.ket-chunks')
    const saved = await readFile(history, 'utf8')
    const [name] = compiler.chunks().keys()
    assert.ok(name)
    const chunk = join(root, 'chunks', name)
    await rm(chunk)
    await mkdir(chunk)
    const original = await readFile(entry, 'utf8')
    const changed = join(root, 'main.ts')
    await writeFile(changed, 'export const load = () => import("./lazy.ts"); export const version = 2')
    await assert.rejects(compiler.build(new Set([changed])), { code: 'EISDIR' })
    assert.equal(await readFile(entry, 'utf8'), original)
    assert.equal(await readFile(history, 'utf8'), saved)
    await writeFile(history, JSON.stringify({ current: [name], previous: ['../main.mjs'] }))
    await assert.rejects(compiler.build(new Set([changed])), /Invalid chunk history/)
    assert.equal(await readFile(entry, 'utf8'), original)
  } finally {
    await compiler.close()
  }
})

test('new chunks in a nested directory are immediately available after a scan and a miss', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 })
  const root = await mkdtemp(join(tmpdir(), 'ket-chunk-lookup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'nested')
  await mkdir(dir)
  const old = 'ket-chunk-ABCDEFGH.mjs'
  const next = 'ket-chunk-IJKLMNOP.mjs'
  await writeFile(join(dir, old), 'old')
  const lookup = chunkFiles({ assets: { app: root } } as never)
  assert.equal(await lookup(old), join(dir, old))
  assert.equal(await lookup(next), null)
  await writeFile(join(dir, next), 'new')
  assert.equal(await lookup(next), join(dir, next))
  assert.equal(await lookup('../' + next), null)
})

test('dev behavior edits only reload tabs that mounted or are loading the behavior', async () => {
  const definitions = { shell: { src: '/island.mjs' } }
  const behaviors = { shell: { src: '/behavior.mjs' } }
  const mounted = new Map<string, unknown>()
  const loading = new Map<string, unknown>()
  let revision = 'first'
  let reloads = 0
  const run = new Function(
    'definitions',
    'behaviorDefinitions',
    'fetch',
    'location',
    'mountedBehaviors',
    'loadingBehaviors',
    devIslandClient + '\nreturn refreshDevIslands',
  )
  const refresh = run(
    definitions,
    behaviors,
    async () => ({
      ok: true,
      json: async () => ({ runtime: 'same', islands: { shell: revision }, clients: ['shell'] }),
    }),
    { reload: () => reloads++ },
    mounted,
    loading,
  )
  await refresh()
  assert.equal(behaviors.shell.src, '/_ket/dev/islands/first.mjs')
  assert.equal(definitions.shell.src, '/island.mjs')
  await refresh({})
  assert.equal(reloads, 0)
  revision = 'second'
  mounted.set('other', {})
  await refresh({})
  assert.equal(reloads, 0)
  assert.equal(behaviors.shell.src, '/_ket/dev/islands/second.mjs')
  mounted.set('shell', {})
  await refresh({})
  assert.equal(reloads, 0)
  revision = 'third'
  await refresh({})
  assert.equal(reloads, 1)
  mounted.clear()
  loading.set('shell', {})
  await refresh({})
  assert.equal(reloads, 2)
})

test('a development build imports its chunks from the developer island URL', async (t) => {
  const root = await fixtureApp()
  t.after(() => rm(root, { force: true, recursive: true }))
  const compiler = await createIslandCompiler(
    root,
    { islands: { shell: { entry: 'src/shell.ts' }, combo: { entry: 'src/combo-dialog.ts' } } },
    { chunkUrl: '/_ket/dev/islands/' },
  )
  try {
    const built = await compiler.build(new Set())
    const [chunk] = [...compiler.chunks().keys()]
    assert.ok(chunk)
    for (const bytes of built.values())
      assert.ok(Buffer.from(bytes).toString().includes(`"/_ket/dev/islands/${chunk}"`))
  } finally {
    await compiler.close()
  }
})

test('Accept-Encoding chooses brotli, then gzip, and honours q=0', () => {
  assert.equal(negotiateEncoding('gzip, deflate, br, zstd'), 'br')
  assert.equal(negotiateEncoding('gzip'), 'gzip')
  assert.equal(negotiateEncoding('br;q=0, gzip;q=0.5'), 'gzip')
  assert.equal(negotiateEncoding('*'), 'br')
  assert.equal(negotiateEncoding('*;q=0, identity'), null)
  assert.equal(negotiateEncoding(undefined), null)
  assert.equal(negotiateEncoding('identity'), null)
})

const serve = async (assets: Parameters<typeof createKetServer>[0]['assets']) => {
  const adapter = sqliteAdapter()
  await adapter.open()
  const server = await createKetServer({ manifest: compose([]), adapter, assets })
  const port = await server.listen(0)
  return {
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      await server.close()
      await adapter.close()
    },
  }
}

test('assets, the view runtime and chunks are sent compressed with one ETag per encoding', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ket-compressed-assets-'))
  const chunkDir = await mkdtemp(join(tmpdir(), 'ket-chunk-dir-'))
  t.after(() =>
    Promise.all([rm(dir, { force: true, recursive: true }), rm(chunkDir, { force: true, recursive: true })]),
  )
  const script = Buffer.from(library)
  await writeFile(join(dir, 'dialog.mjs'), script)
  // A font is already compressed; compressing it again wastes time.
  await writeFile(join(dir, 'icons.woff2'), Buffer.alloc(4096, 7))
  await writeFile(join(chunkDir, 'ket-chunk-ABCDEFGH.mjs'), script)
  const findChunk = chunkFiles({ assets: { backend: chunkDir } } as never)
  const app = await serve([
    { prefix: '/_ket/asset/app/', dir },
    { prefix: '/_ket/chunk/', immutable: true, resolve: (rest) => findChunk(rest) },
  ])
  t.after(app.close)

  const request = (path: string, headers: Record<string, string> = {}) =>
    fetch(app.base + path, { headers: { 'accept-encoding': 'identity', ...headers } })
  const body = async (response: Response): Promise<Buffer> => {
    const bytes = Buffer.from(await response.arrayBuffer())
    const encoding = response.headers.get('content-encoding')
    return encoding === 'br' ? brotliDecompressSync(bytes) : encoding === 'gzip' ? gunzipSync(bytes) : bytes
  }
  // fetch decodes on its own; read the raw bytes through undici's encoded body instead.
  const raw = (path: string, encoding: string) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; bytes: Buffer }>(
      (resolve, reject) => {
        import('node:http').then(({ get }) =>
          get(app.base + path, { headers: { 'accept-encoding': encoding } }, (response) => {
            const parts: Buffer[] = []
            response.on('data', (part: Buffer) => parts.push(part))
            response.on('end', () =>
              resolve({
                status: response.statusCode ?? 0,
                headers: response.headers,
                bytes: Buffer.concat(parts),
              }),
            )
          }).on('error', reject),
        )
      },
    )

  const tags = new Set<string>()
  for (const [path, expected] of [
    ['/_ket/asset/app/dialog.mjs', script],
    ['/_ket/chunk/ket-chunk-ABCDEFGH.mjs', script],
  ] as const) {
    const br = await raw(path, 'gzip, deflate, br')
    assert.equal(br.headers['content-encoding'], 'br')
    assert.equal(br.headers.vary, 'Accept-Encoding')
    assert.deepEqual(brotliDecompressSync(br.bytes), expected)
    assert.ok(br.bytes.byteLength < expected.byteLength)
    const gz = await raw(path, 'gzip')
    assert.equal(gz.headers['content-encoding'], 'gzip')
    assert.deepEqual(gunzipSync(gz.bytes), expected)
    const plain = await raw(path, 'identity')
    assert.equal(plain.headers['content-encoding'], undefined)
    assert.equal(plain.headers.vary, 'Accept-Encoding')
    assert.deepEqual(plain.bytes, expected)
    const etags = [br, gz, plain].map((response) => String(response.headers.etag))
    assert.equal(new Set(etags).size, 3, 'each encoding has its own ETag')
    for (const tag of etags) tags.add(tag)
    // Revalidation answers 304 only for the tag of the encoding asked for.
    const fresh = await request(path, { 'accept-encoding': 'br', 'if-none-match': String(br.headers.etag) })
    assert.equal(fresh.status, 304)
    const other = await request(path, { 'accept-encoding': 'gzip', 'if-none-match': String(br.headers.etag) })
    assert.equal(other.status, 200)
    await other.arrayBuffer()
  }
  const chunk = await raw('/_ket/chunk/ket-chunk-ABCDEFGH.mjs', 'br')
  assert.equal(chunk.headers['cache-control'], 'public, max-age=31536000, immutable')
  assert.equal((await request('/_ket/chunk/ket-chunk-MISSING1.mjs')).status, 404)
  assert.equal((await request('/_ket/chunk/other.mjs')).status, 404)
  await writeFile(join(chunkDir, 'ket-chunk-MISSING1.mjs'), 'newly published')
  const published = await request('/_ket/chunk/ket-chunk-MISSING1.mjs')
  assert.equal(published.status, 200)
  assert.equal(await published.text(), 'newly published')

  const font = await raw('/_ket/asset/app/icons.woff2', 'br, gzip')
  assert.equal(font.headers['content-encoding'], undefined)
  assert.equal(font.headers.vary, undefined)
  assert.equal(font.bytes.byteLength, 4096)

  const view = await raw('/_ket/view/index.js', 'br')
  assert.equal(view.headers['content-encoding'], 'br')
  assert.equal(view.headers.vary, 'Accept-Encoding')

  // A compressed copy the build wrote is sent as it is, not compressed again per request.
  const prepared = Buffer.from(`${library}\n// prepared`)
  await writeFile(join(dir, 'prepared.mjs'), script)
  await writeFile(join(dir, 'prepared.mjs.br'), brotliCompressSync(prepared))
  const sent = await raw('/_ket/asset/app/prepared.mjs', 'br')
  assert.deepEqual(brotliDecompressSync(sent.bytes), prepared)
  // An edited file is never answered from a stale cache entry.
  const edited = Buffer.from(`${library}\n// edited`)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await writeFile(join(dir, 'dialog.mjs'), edited)
  assert.deepEqual(await body(await request('/_ket/asset/app/dialog.mjs')), edited)
  assert.deepEqual(brotliDecompressSync((await raw('/_ket/asset/app/dialog.mjs', 'br')).bytes), edited)
})

test('an idle island declares itself in the manifest and is checked', () => {
  const module = (load: unknown) =>
    defineModule({
      name: 'product',
      assets: tmpdir(),
      islands: {
        'product.combo-modal': {
          view: () => ({ view: () => null as never }),
          client: 'combo-modal.mjs',
          export: 'comboModal',
          load: load as 'idle',
        },
        'product.list': { view: () => ({ view: () => null as never }), client: 'list.mjs' },
      },
    })
  const manifest = compose([module('idle')])
  assert.deepEqual(manifest.islands['product.combo-modal']?.client, {
    src: '/_ket/asset/product/combo-modal.mjs',
    export: 'comboModal',
    load: 'idle',
  })
  assert.equal(manifest.islands['product.list']?.client?.load, undefined)
  assert.throws(() => compose([module('later')]), /E_ISLAND_LOAD|load must be "eager" or "idle"/u)
})

/** Runs the served bootstrap against a recording page, with module loading under the test's control. */
const bootstrap = async (source: string) => {
  const imports: string[] = []
  const hydrations: string[][] = []
  const events: string[] = []
  const windowListeners = new Map<string, () => void>()
  let paint: (() => void) | undefined
  const registryOf: { current?: Record<string, unknown> } = {}
  const placed = ['backend.shell', 'product.combo-modal', 'sale.order-modal'].map((name) => ({
    getAttribute: () => name,
  }))
  const document = {
    documentElement: { dataset: {}, setAttribute() {}, removeAttribute() {} },
    querySelector: (selector: string) => (selector === '[data-app-shell]' ? {} : null),
    querySelectorAll: (selector: string) => (selector === 'ISLAND' ? placed : []),
    addEventListener() {},
    dispatchEvent: (event: Event) => {
      events.push(event.type)
      return true
    },
  }
  const window = {
    addEventListener: (type: string, listener: () => void) => windowListeners.set(type, listener),
  }
  const createIslandManager = (_host: unknown, registry: Record<string, unknown>) => {
    registryOf.current = registry
    return {
      hydrate: () => hydrations.push(Object.keys(registry).sort()),
      mount() {},
      reconcile() {},
      dispose() {},
    }
  }
  const code = source
    .replace(/^import \{[^}]*\} from "\/_ket\/view\/index\.js"\n/u, '')
    .replaceAll('import(', '__import(')
  const AsyncFunction = (async () => {}).constructor as new (
    ...args: string[]
  ) => (...values: unknown[]) => Promise<void>
  const run = new AsyncFunction(
    'createIslandManager',
    'domHost',
    'ISLAND_SELECTOR',
    'document',
    'window',
    'location',
    'history',
    'requestAnimationFrame',
    'requestIdleCallback',
    '__import',
    'globalThis',
    code,
  )
  const global: Record<string, unknown> = {}
  const done = run(
    createIslandManager,
    () => ({}),
    'ISLAND',
    document,
    window,
    new URL('http://example.test/'),
    { state: null },
    (callback: () => void) => {
      paint = callback
    },
    (callback: () => void) => setTimeout(callback, 0),
    async (src: string) => {
      imports.push(src)
      const name = src.slice(src.lastIndexOf('/') + 1, -'.mjs'.length)
      return { [name]: () => () => {} }
    },
    global,
  )
  await done
  return {
    imports,
    hydrations,
    events,
    global,
    paint: () => paint?.(),
    interact: (type: string) => windowListeners.get(type)?.(),
    settle: () => new Promise((resolve) => setTimeout(resolve, 30)),
  }
}

test('dialog islands load after the shell has run and the page has painted', async (t) => {
  const adapter = sqliteAdapter()
  await adapter.open()
  const server = await createKetServer({
    manifest: compose([]),
    adapter,
    islandClients: {
      'backend.shell': { src: '/a/shell.mjs', export: 'shell' },
      'product.combo-modal': { src: '/a/comboModal.mjs', export: 'comboModal', load: 'idle' },
      'sale.order-modal': { src: '/a/orderModal.mjs', export: 'orderModal', load: 'idle' },
    },
    browserBehaviors: {
      'backend.shell': { src: '/a/backendShell.mjs', export: 'backendShell', when: '[data-app-shell]' },
    },
  })
  const port = await server.listen(0)
  t.after(async () => {
    await server.close()
    await adapter.close()
  })
  const source = await fetch(`http://127.0.0.1:${port}/_ket/islands.js`).then((response) => response.text())

  await t.test('the shell behavior and eager islands first, dialogs after paint', async () => {
    const page = await bootstrap(source)
    // The behavior is requested before any island, and no dialog before the page runs.
    assert.equal(page.imports[0], '/a/backendShell.mjs')
    assert.ok(page.imports.includes('/a/shell.mjs'))
    assert.ok(!page.imports.some((src) => src.includes('Modal')))
    assert.deepEqual(page.hydrations, [['backend.shell']])
    page.paint()
    await page.settle()
    assert.ok(page.imports.includes('/a/comboModal.mjs'))
    assert.ok(page.imports.includes('/a/orderModal.mjs'))
    assert.deepEqual(page.hydrations.at(-1), ['backend.shell', 'product.combo-modal', 'sale.order-modal'])
    assert.ok(page.events.includes('ket:islands-idle'))
  })

  await t.test('the first interaction loads dialogs without waiting for idle time', async () => {
    const page = await bootstrap(source)
    assert.ok(!page.imports.some((src) => src.includes('Modal')))
    page.interact('pointerdown')
    await page.settle()
    assert.ok(page.imports.includes('/a/comboModal.mjs'))
    assert.deepEqual(page.hydrations.at(-1), ['backend.shell', 'product.combo-modal', 'sale.order-modal'])
    // Asking again reuses the same load.
    const navigation = page.global.__ketNavigation as { loadIdleIslands(): Promise<void> }
    const before = page.imports.length
    await navigation.loadIdleIslands()
    assert.equal(page.imports.length, before)
  })
})
