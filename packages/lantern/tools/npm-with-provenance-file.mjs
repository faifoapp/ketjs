import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const [npmRoot, command, tarball, ...flags] = process.argv.slice(2)
assert.ok(
  npmRoot && command === 'publish' && tarball?.endsWith('.tgz') && flags.includes('--provenance-file'),
  'usage: npm-with-provenance-file.mjs <npm root -g> publish <tarball> --provenance-file <bundle> [options]',
)
const npmCli = join(npmRoot, 'npm', 'bin', 'npm-cli.js')
const npm = createRequire(npmCli)
const publisher = npm('libnpmpublish')
const publish = publisher.publish
assert.equal(typeof publish, 'function')

// npm 11 rejects --no-provenance with --provenance-file during config parsing,
// but publishConfig.provenance then takes effect when it reads the tarball.
// Keep npm's CLI, authentication and bundle verification. Only give the supplied
// bundle preference over automatic signing at the library boundary.
publisher.publish = (manifest, tarballData, options) => {
  assert.equal(manifest.name, '@faifoapp/lantern')
  assert.equal(manifest.publishConfig?.provenance, true)
  assert.ok(options.provenanceFile, 'npm did not resolve a provenance bundle')
  return publish(manifest, tarballData, { ...options, provenance: false })
}

process.argv.splice(1, 2, npmCli)
npm(npmCli)
