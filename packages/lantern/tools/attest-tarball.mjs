import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [npmRoot, archive, ...extra] = process.argv.slice(2)
assert.ok(npmRoot && archive && extra.length === 0, 'usage: attest-tarball.mjs <npm root -g> <tarball>')

const { env } = process
const root = fileURLToPath(new URL('../', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const repository = 'https://github.com/faifoapp/ketjs'
const workflow = '.github/workflows/lantern-provenance.yml'
assert.equal(env.GITHUB_ACTIONS, 'true')
assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.ok(['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME))
assert.equal(`${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}`, repository)
assert.equal(git('config', '--get', 'remote.origin.url').replace(/\.git$/, ''), repository)
assert.equal(git('rev-parse', 'HEAD'), env.GITHUB_SHA)
assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA)
assert.equal(env.GITHUB_WORKFLOW_REF, `${env.GITHUB_REPOSITORY}/${workflow}@${env.GITHUB_REF}`)

const tarball = resolve(archive)
const sha512 = createHash('sha512')
  .update(await readFile(tarball))
  .digest('hex')
assert.equal(sha512, env.LANTERN_EXPECTED_SHA512, 'tarball does not match the checked build artifact')

// Use the signer and verifier from the Node distribution's npm CLI. The internal
// module is not a public API, so module or payload changes fail this job closed.
const npm = createRequire(join(npmRoot, 'npm', 'package.json'))
const { generateProvenance, verifyProvenance } = npm(
  join(dirname(npm.resolve('libnpmpublish')), 'lib', 'provenance.js'),
)
const npa = npm('npm-package-arg')
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const packed = await npm('pacote').manifest(tarball)
assert.equal(packed.name, '@faifoapp/lantern')
assert.equal(packed.name, manifest.name)
assert.equal(packed.version, manifest.version)
assert.equal(packed.publishConfig.provenance, true)
assert.equal(basename(tarball), `faifoapp-lantern-${packed.version}.tgz`)

const subject = { name: npa.toPurl(`${packed.name}@${packed.version}`), digest: { sha512 } }
const bundlePath = join(dirname(tarball), 'npm-provenance.json')
const bundle = await generateProvenance([subject], {})
assert.equal(bundle.dsseEnvelope.payloadType, 'application/vnd.in-toto+json')
const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8'))
assert.equal(statement._type, 'https://in-toto.io/Statement/v1')
assert.equal(statement.predicateType, 'https://slsa.dev/provenance/v1')
assert.deepEqual(statement.predicate.buildDefinition.resolvedDependencies, [
  { uri: `git+${repository}@${env.GITHUB_REF}`, digest: { gitCommit: env.GITHUB_SHA } },
])
const run = `${repository}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`
assert.equal(statement.predicate.runDetails.metadata.invocationId, run)
const [logEntry] = bundle.verificationMaterial.tlogEntries
assert.ok(logEntry?.logIndex, 'expected a public transparency log entry')
await writeFile(bundlePath, JSON.stringify(bundle), { flag: 'wx' })
await verifyProvenance(subject, bundlePath)

const receipt = {
  tarball: basename(tarball),
  subject: subject.name,
  sha512,
  source: { repository, ref: env.GITHUB_REF, commit: env.GITHUB_SHA },
  run,
  transparencyLogIndex: logEntry.logIndex,
}
await writeFile(join(dirname(tarball), 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, {
  flag: 'wx',
})
console.log(`Verified npm provenance for ${receipt.subject} at ${receipt.source.commit}.`)
