import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { scaffoldView } from '@faifoapp/create-view'
import { buildProject, checkProject } from '@faifoapp/ketjs-view-tools'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const project = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-view-test-'))
  scaffoldView('static-site', dir)
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir')
  return dir
}

test('create-view scaffolds a complete static project without overwriting files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-view-test-'))
  try {
    const output = scaffoldView('example-site', dir)
    assert.ok(output.some((line) => line.includes('npm run dev')))
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'example-site')
    // The scaffold carries the security floor of the packages it installs (tools/node-security.mjs).
    assert.equal(manifest.engines.node, '^24.24.0 || >=26.15.0')
    assert.ok(existsSync(join(dir, 'src/pages/index.tsx')))
    assert.throws(() => scaffoldView('example-site', dir), /refusing to overwrite/)
    assert.throws(() => scaffoldView('Not Valid', join(dir, 'invalid')), /invalid project name/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('view tools fail on a hydration mismatch in development and recover in a built site', async () => {
  const dir = project()
  try {
    const client = async (reload: boolean) => {
      await buildProject(dir, { reload })
      const assets = readdirSync(join(dir, 'dist/assets')).filter((file) => file.endsWith('.js'))
      return assets.map((file) => readFileSync(join(dir, 'dist/assets', file), 'utf8')).join('\n')
    }
    // The runtime itself reads the option, so look for the object the entry passes to hydrateIslands.
    const option = /\{\s*hydrationMismatch:\s*"throw"\s*\}/
    assert.doesNotMatch(await client(false), option)
    assert.match(await client(true), option)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('view tools emit static pages and preserve markers only inside islands', async () => {
  const dir = project()
  try {
    const checked = await checkProject(dir)
    assert.deepEqual(
      checked.pages.map((page) => page.route),
      ['/about/', '/'],
    )

    const result = await buildProject(dir)
    assert.equal(result.pages.length, 2)
    assert.ok(result.assets.some((asset) => asset.endsWith('.css')))
    assert.ok(result.assets.some((asset) => asset.endsWith('.js')))

    const home = readFileSync(join(dir, 'dist/index.html'), 'utf8')
    assert.match(home, /<div data-ket-island="" data-island="counter"/)
    const counter = /<div data-ket-island="" data-island="counter"[^>]*>([\s\S]*?)<\/div>/.exec(home)
    assert.ok(counter)
    assert.ok(counter[1].includes('<!--k'))
    assert.ok(!home.replace(counter[0], '').includes('<!--k'))
    assert.match(home, /<script type="module" src="\.\/assets\/app-[A-Z0-9]+\.js"><\/script>/)

    const about = readFileSync(join(dir, 'dist/about/index.html'), 'utf8')
    assert.ok(!about.includes('<!--k'))
    assert.ok(!about.includes('<script type="module"'))
    assert.match(about, /href="\.\.\/assets\/app-[A-Z0-9]+\.css"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('view tools reject an island that is absent from the client registry', async () => {
  const dir = project()
  try {
    await buildProject(dir)
    const previous = readFileSync(join(dir, 'dist/index.html'), 'utf8')
    writeFileSync(
      join(dir, 'ket-view.config.ts'),
      `import { defineConfig } from '@faifoapp/ketjs-view-tools'\nexport default defineConfig({ styles: ['src/styles/main.css'] })\n`,
    )
    await assert.rejects(() => checkProject(dir), /does not register it/)
    await assert.rejects(() => buildProject(dir), /does not register it/)
    assert.equal(readFileSync(join(dir, 'dist/index.html'), 'utf8'), previous)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a site without islands emits CSS and no JavaScript', async () => {
  const dir = project()
  try {
    writeFileSync(
      join(dir, 'src/pages/index.tsx'),
      `import { definePage } from '@faifoapp/ketjs-view-tools'\nexport default definePage({ head: { title: 'Static' }, view: () => <h1>Static</h1> })\n`,
    )
    writeFileSync(
      join(dir, 'ket-view.config.ts'),
      `import { defineConfig } from '@faifoapp/ketjs-view-tools'\nexport default defineConfig({ styles: ['src/styles/main.css'] })\n`,
    )
    const result = await buildProject(dir)
    assert.ok(result.assets.some((asset) => asset.endsWith('.css')))
    assert.ok(!result.assets.some((asset) => asset.endsWith('.js')))
    assert.ok(!readFileSync(join(dir, 'dist/index.html'), 'utf8').includes('<script'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pages load the bundle that was built, not files the site publishes beside it', async () => {
  const dir = project()
  try {
    mkdirSync(join(dir, 'public/assets'), { recursive: true })
    // Both sort before and after app-[hash], so neither order may decide.
    for (const name of ['analytics', 'app-', 'zoom']) {
      writeFileSync(join(dir, `public/assets/${name}.js`), 'window.other = true')
      writeFileSync(join(dir, `public/assets/${name}.css`), '@page { margin: 0 }')
    }
    await buildProject(dir)
    const home = readFileSync(join(dir, 'dist/index.html'), 'utf8')
    const loaded = [...home.matchAll(/(?:src|href)="([^"]*assets\/[^"]*)"/g)].map(
      (match) => match[1] as string,
    )
    assert.equal(loaded.length, 2, loaded.join(' '))
    for (const path of loaded) assert.match(path, /assets\/app-[A-Z0-9]{8}\.(?:js|css)$/)
    const script = loaded.find((path) => path.endsWith('.js')) as string
    assert.match(readFileSync(join(dir, 'dist', script), 'utf8'), /data-island/)
    assert.ok(existsSync(join(dir, 'dist/assets/analytics.js')), 'published files are still copied')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const freePort = async (): Promise<number> => {
  const server = createServer()
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  await new Promise((done) => server.close(done))
  return port
}

test('the preview server answers any request target', async () => {
  const dir = project()
  const port = await freePort()
  // A raw socket: an HTTP client would tidy the target first.
  const ask = (target: string) =>
    new Promise<string>((done, fail) => {
      let answer = ''
      const socket = connect(port, '127.0.0.1', () =>
        socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`),
      )
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => (answer += chunk))
      socket.on('end', () => done(answer.slice(0, answer.indexOf('\r\n'))))
      socket.on('error', fail)
    })
  try {
    await buildProject(dir)
    const preview = spawn(
      process.execPath,
      [
        join(ROOT, 'packages/ketjs-view-tools/dist/cli.js'),
        'preview',
        '--host',
        '127.0.0.1',
        '--port',
        `${port}`,
      ],
      { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const exited = once(preview, 'exit')
    await Promise.race([once(preview.stdout, 'data'), exited])
    try {
      for (const target of ['/', '//', '/?a=//', '/about/?b', '//about/'])
        assert.match(await ask(target), / 200 /, target)
      for (const target of ['//[', '/%', '/../package.json', '/%2e%2e/package.json', '//x:y/', '/%00'])
        assert.match(await ask(target), / 404 /, target)
    } finally {
      preview.kill()
      await exited
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the view commands report the version of their own package', () => {
  for (const name of ['ketjs-view-tools', 'create-view']) {
    const run = (argument: string) =>
      execFileSync(process.execPath, [join(ROOT, 'packages', name, 'dist/cli.js'), argument], {
        encoding: 'utf8',
      })
    const { version } = JSON.parse(readFileSync(join(ROOT, 'packages', name, 'package.json'), 'utf8'))
    assert.equal(run('--version').trim(), version)
    assert.match(run('--help'), new RegExp(`^.* ${version.replaceAll('.', '\\.')}$`, 'm'))
    if (name === 'create-view') assert.match(run('--help'), /@faifoapp\/view@latest /)
  }
})
