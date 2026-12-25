// An application that imports one small part of ketjs-view must not carry the renderer: a
// module-level call a bundler cannot prove pure keeps everything it reaches.
import { build } from 'esbuild'
import { test } from 'node:test'
import assert from 'node:assert/strict'

/** The minified bundle of `contents`: its size and the ketjs-view modules that put bytes into it. */
async function bundled(contents: string): Promise<{ bytes: number; modules: string[] }> {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd() },
    bundle: true,
    format: 'esm',
    minify: true,
    metafile: true,
    write: false,
    // Resolve the published `dist` files as an application would, not this repository's `paths`.
    tsconfigRaw: {},
    logLevel: 'silent',
  })
  const [output] = Object.values(result.metafile.outputs)
  const modules = Object.entries(output!.inputs)
    .filter(([path, input]) => path.includes('ketjs-view/dist/') && input.bytesInOutput > 0)
    .map(([path]) => path.slice(path.lastIndexOf('/') + 1))
  return { bytes: output!.bytes, modules }
}

test('ketjs-view: importing a signal does not bundle the router or renderer', async () => {
  const { bytes, modules } = await bundled(
    "import { signal } from '@faifoapp/ketjs-view'; console.log(signal(1))",
  )
  assert.ok(modules.includes('signal.js'))
  assert.deepEqual(
    modules.filter((name) => ['router.js', 'mount.js', 'render.js'].includes(name)),
    [],
  )
  assert.ok(bytes < 4_000, `a signal-only bundle is ${bytes} bytes`)
})
