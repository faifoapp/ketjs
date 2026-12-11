import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const name = '@faifoapp/lantern'
const repo = 'faifoapp/ketjs'
const source = `https://github.com/${repo}`
const ref = 'refs/heads/master'
const workflow = '.github/workflows/lantern-publish.yml'
const registry = 'https://registry.npmjs.org/'
const packumentUrl = new URL(encodeURIComponent(name), registry)
const provenanceType = 'https://slsa.dev/provenance/v1'
const root = fileURLToPath(new URL('../', import.meta.url))

export function checkManifest(manifest, version) {
  // npm's canonical version excludes build metadata. Numeric prerelease IDs cannot start with zero.
  const prerelease = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)$/u
  const match = prerelease.exec(version)
  assert.ok(
    match && !match[1].split('.').some((part) => /^0\d+$/u.test(part)),
    'expected an exact prerelease',
  )
  assert.equal(manifest.name, name, 'unexpected package name')
  assert.equal(manifest.version, version, 'dispatch version must match the Lantern manifest')
  assert.ok(!manifest.private, 'Lantern must be public')
  assert.equal(manifest.repository?.url, `git+${source}.git`)
  // npm can prefer the manifest's top-level tag over the CLI's --tag next.
  assert.ok(manifest.tag === undefined || manifest.tag === 'next', 'manifest tag must not override npm next')
  assert.deepEqual(manifest.publishConfig, { access: 'public', provenance: true, registry })
}

export function checkDispatch(env, checkout) {
  assert.equal(env.GITHUB_ACTIONS, 'true')
  assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted')
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch')
  assert.equal(env.GITHUB_SERVER_URL, 'https://github.com')
  assert.equal(env.GITHUB_REPOSITORY, repo)
  assert.equal(env.GITHUB_REF, ref)
  assert.equal(env.GITHUB_WORKFLOW_REF, `${repo}/${workflow}@${ref}`)
  assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/u)
  assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA)
  assert.equal(checkout, env.GITHUB_SHA)
  assert.ok(['false', 'true'].includes(env.LANTERN_PUBLISH), 'expected the explicit workflow boolean')
}

export function checkAvailability(packument, version, publish) {
  assert.equal(packument.name, name, 'unexpected registry package')
  assert.ok(packument.versions && packument['dist-tags'], 'incomplete registry package metadata')
  const exists = Object.hasOwn(packument.versions, version)
  if (publish) assert.ok(!exists, `${name}@${version} already exists; no publish or tag change allowed`)
  return { exists, latest: packument['dist-tags'].latest ?? null }
}

export function checkPublished(packument, version, integrity, latest) {
  assert.equal(packument.name, name)
  const published = packument.versions?.[version]
  assert.equal(published?.name, name)
  assert.equal(published.version, version)
  assert.equal(published.dist?.integrity, integrity)
  assert.equal(packument['dist-tags']?.next, version)
  assert.equal(packument['dist-tags'].latest ?? null, latest)
  assert.equal(published.dist.attestations?.provenance?.predicateType, provenanceType)
  const url = new URL(published.dist.attestations.url)
  assert.equal(url.origin, new URL(registry).origin)
  assert.equal(decodeURIComponent(url.pathname), `/-/npm/v1/attestations/${name}@${version}`)
  assert.ok(!url.search && !url.hash && !url.username && !url.password)
  return url
}

export function checkStatement(bundle, subject, env) {
  assert.equal(bundle.dsseEnvelope?.payloadType, 'application/vnd.in-toto+json')
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8'))
  assert.equal(statement._type, 'https://in-toto.io/Statement/v1')
  assert.equal(statement.predicateType, provenanceType)
  assert.deepEqual(statement.subject, [subject])
  assert.deepEqual(statement.predicate.buildDefinition.externalParameters.workflow, {
    ref,
    repository: source,
    path: workflow,
  })
  assert.deepEqual(statement.predicate.buildDefinition.resolvedDependencies, [
    { uri: `git+${source}@${ref}`, digest: { gitCommit: env.GITHUB_SHA } },
  ])
  const run = `${source}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`
  assert.equal(statement.predicate.runDetails.metadata.invocationId, run)
}

async function getJson(url) {
  // Only unauthenticated, non-redirecting reads of the public registry are made by this helper.
  const response = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  assert.ok(response.ok, `npm registry read failed with HTTP ${response.status}`)
  return response.json()
}

export async function readPublishedBundle(version, integrity, latest, { read = getJson, wait = sleep } = {}) {
  // Allow just over five minutes for cached registry metadata to catch up.
  const delays = [0, 5_000, 10_000, 20_000, 40_000, 80_000, 160_000]
  for (const [attempt, delay] of delays.entries()) {
    if (delay) await wait(delay)
    try {
      const url = checkPublished(await read(packumentUrl), version, integrity, latest)
      const { attestations } = await read(url)
      const provenance = attestations.find(({ predicateType }) => predicateType === provenanceType)
      assert.ok(provenance?.bundle, 'no npm provenance bundle found')
      return provenance.bundle
    } catch (cause) {
      if (attempt === delays.length - 1) {
        throw new Error(`npm metadata was not verified after ${delays.length} read attempts`, { cause })
      }
      console.warn(`npm metadata not verified on read ${attempt + 1}; retrying without publishing again.`)
    }
  }
}

async function main(env, [command, npmRoot]) {
  const version = env.LANTERN_VERSION
  const checkout = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  checkDispatch(env, checkout)
  checkManifest(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')), version)
  if (command === 'validate') return

  const candidateDir = join(env.RUNNER_TEMP, 'lantern-candidate')
  const tarball = join(candidateDir, `faifoapp-lantern-${version}.tgz`)
  const packed = JSON.parse(
    execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }),
  )
  checkManifest(packed, version)
  const digest = createHash('sha512').update(readFileSync(tarball)).digest()
  const integrity = `sha512-${digest.toString('base64')}`
  if (command === 'integrity') {
    console.log(integrity)
    return
  }

  if (command === 'dry-run' || command === 'preflight') {
    const publish = command === 'preflight'
    assert.equal(env.LANTERN_PUBLISH, String(publish), 'command does not match the dispatch mode')
    if (publish) assert.equal(integrity, env.LANTERN_INTEGRITY, 'tarball differs from the checked build')
    const packument = await getJson(packumentUrl)
    const { exists, latest } = checkAvailability(packument, version, publish)
    if (publish) appendFileSync(env.GITHUB_OUTPUT, `latest=${JSON.stringify(latest)}\n`)
    else {
      const status = exists ? 'already published; an opted-in publish would be refused' : 'not yet published'
      console.log(`Dry-run checked ${name}@${version} (${integrity}): ${status}. No npm writes.`)
    }
    return
  }

  assert.ok(command === 'attest' || command === 'verify', 'unknown release check')
  assert.equal(env.LANTERN_PUBLISH, 'true', 'publish opt-in is required')
  assert.equal(integrity, env.LANTERN_INTEGRITY, 'tarball differs from the checked build')

  // Like the candidate workflow, use the signer and verifier bundled with the pinned Node npm CLI.
  const npm = createRequire(join(npmRoot, 'npm', 'package.json'))
  const subject = {
    name: npm('npm-package-arg').toPurl(`${name}@${version}`),
    digest: { sha512: digest.toString('hex') },
  }
  const verifyBundle = async (bundle) => {
    checkStatement(bundle, subject, env)
    await npm('sigstore').verify(bundle, {
      certificateIdentityURI: `${source}/${workflow}@${ref}`,
      certificateIssuer: 'https://token.actions.githubusercontent.com',
    })
  }
  if (command === 'attest') {
    const { generateProvenance } = npm('libnpmpublish/lib/provenance.js')
    const bundle = await generateProvenance([subject], {})
    await verifyBundle(bundle)
    writeFileSync(join(candidateDir, 'npm-provenance.json'), JSON.stringify(bundle), { flag: 'wx' })
    return
  }

  const bundle = await readPublishedBundle(version, integrity, JSON.parse(env.LANTERN_LATEST_BEFORE))
  await verifyBundle(bundle)
  console.log(
    `Verified ${name}@${version} on next with ${integrity} and signed provenance for ${env.GITHUB_SHA}.`,
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.env, process.argv.slice(2))
