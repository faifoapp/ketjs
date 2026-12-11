import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkAvailability,
  checkDispatch,
  checkManifest,
  checkPublished,
  checkStatement,
  readPublishedBundle,
} from './manual-release.mjs'

const name = '@faifoapp/lantern'
const version = '2.0.0-rc.1'
const repo = 'https://github.com/faifoapp/ketjs'
const workflow = '.github/workflows/lantern-publish.yml'
const ref = 'refs/heads/master'
const predicateType = 'https://slsa.dev/provenance/v1'
const integrity = 'sha512-checked-fixture'
const manifest = {
  name,
  version,
  repository: { url: `git+${repo}.git` },
  publishConfig: { access: 'public', provenance: true, registry: 'https://registry.npmjs.org/' },
}
const dispatch = {
  GITHUB_ACTIONS: 'true',
  RUNNER_ENVIRONMENT: 'github-hosted',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'faifoapp/ketjs',
  GITHUB_REF: ref,
  GITHUB_WORKFLOW_REF: `faifoapp/ketjs/${workflow}@${ref}`,
  GITHUB_SHA: 'a'.repeat(40),
  GITHUB_WORKFLOW_SHA: 'a'.repeat(40),
  GITHUB_RUN_ID: '1234',
  GITHUB_RUN_ATTEMPT: '1',
  LANTERN_PUBLISH: 'false',
}
const packument = (published) => ({
  name,
  versions: published ? { [version]: published } : {},
  'dist-tags': { latest: '1.0.0', next: published ? version : '1.9.0-rc.1' },
})
const published = {
  name,
  version,
  dist: {
    integrity,
    attestations: {
      url: `https://registry.npmjs.org/-/npm/v1/attestations/@faifoapp%2flantern@${version}`,
      provenance: { predicateType },
    },
  },
}

test('only a hosted manual dispatch from the exact master commit can run', () => {
  checkDispatch(dispatch, dispatch.GITHUB_SHA)
  checkDispatch({ ...dispatch, LANTERN_PUBLISH: 'true' }, dispatch.GITHUB_SHA)
  for (const changes of [
    { GITHUB_REPOSITORY: 'fork/ketjs' },
    { GITHUB_REF: 'refs/heads/develop' },
    { GITHUB_REF: 'refs/tags/master' },
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_WORKFLOW_REF: `faifoapp/ketjs/${workflow}@refs/heads/develop` },
    { GITHUB_WORKFLOW_SHA: 'b'.repeat(40) },
    { RUNNER_ENVIRONMENT: 'self-hosted' },
    { LANTERN_PUBLISH: 'yes' },
  ]) {
    assert.throws(() => checkDispatch({ ...dispatch, ...changes }, dispatch.GITHUB_SHA))
  }
  assert.throws(() => checkDispatch(dispatch, 'b'.repeat(40)))
})

test('only the exact canonical Lantern prerelease and public registry settings pass', () => {
  checkManifest(manifest, version)
  for (const invalid of ['next', '^2.0.0-rc.1', '2.0.0', 'v2.0.0-rc.1', '2.0.0-rc.01', '2.0.0-rc.1+local']) {
    assert.throws(() => checkManifest({ ...manifest, version: invalid }, invalid), /exact prerelease/)
  }
  assert.throws(() => checkManifest(manifest, '2.0.0-rc.2'), /match the Lantern manifest/)
  assert.throws(() => checkManifest({ ...manifest, name: '@faifoapp/ketjs' }, version), /package name/)
  assert.throws(() =>
    checkManifest({ ...manifest, publishConfig: { ...manifest.publishConfig, tag: 'latest' } }, version),
  )
})

test('an existing version is reportable in a dry-run but rejected before an opted-in write', () => {
  assert.deepEqual(checkAvailability(packument(), version, false), { exists: false, latest: '1.0.0' })
  assert.equal(checkAvailability(packument(), version, true).exists, false)
  assert.equal(checkAvailability(packument(published), version, false).exists, true)
  assert.throws(() => checkAvailability(packument(published), version, true), /already exists/)
  assert.throws(() => checkAvailability({ name }, version, true), /incomplete/)
})

test('the source and packed manifests cannot override the fixed next tag', () => {
  checkManifest({ ...manifest, tag: 'next' }, version)
  assert.throws(() => checkManifest({ ...manifest, tag: 'latest' }, version), /must not override npm next/)
})

test('post-publish verification requires the checked version, integrity, next, unchanged latest and npm provenance', () => {
  const metadata = packument(published)
  assert.equal(checkPublished(metadata, version, integrity, '1.0.0').href, published.dist.attestations.url)
  assert.throws(() => checkPublished(metadata, '2.0.0-rc.2', integrity, '1.0.0'))
  assert.throws(() => checkPublished(metadata, version, 'sha512-other', '1.0.0'))
  assert.throws(() => checkPublished(metadata, version, integrity, '2.0.0'))
  assert.throws(() =>
    checkPublished({ ...metadata, 'dist-tags': { latest: '1.0.0' } }, version, integrity, '1.0.0'),
  )
  const altered = structuredClone(published)
  altered.dist.attestations.url = altered.dist.attestations.url.replace('registry.npmjs.org', 'example.org')
  assert.throws(() => checkPublished(packument(altered), version, integrity, '1.0.0'))
  delete altered.dist.attestations
  assert.throws(() => checkPublished(packument(altered), version, integrity, '1.0.0'))
})

test('post-publish reads retry stale package metadata and a delayed provenance bundle', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const bundle = { dsseEnvelope: { payload: 'signed-fixture' } }
  const responses = [
    packument(),
    packument(published),
    { attestations: [] },
    packument(published),
    { attestations: [{ predicateType, bundle }] },
  ]
  const reads = []
  const delays = []
  const observed = await readPublishedBundle(version, integrity, '1.0.0', {
    read: async (url) => {
      reads.push(url.href)
      return responses.shift()
    },
    wait: async (delay) => delays.push(delay),
  })
  const packageUrl = `https://registry.npmjs.org/${encodeURIComponent(name)}`
  const attestationUrl = published.dist.attestations.url
  assert.deepEqual(reads, [packageUrl, packageUrl, attestationUrl, packageUrl, attestationUrl])
  assert.deepEqual(delays, [5_000, 10_000])
  assert.equal(observed, bundle)
})

test('a persistent next mismatch fails after a bounded verification window', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const metadata = packument(published)
  metadata['dist-tags'].next = '1.9.0-rc.1'
  const reads = []
  const delays = []
  await assert.rejects(
    readPublishedBundle(version, integrity, '1.0.0', {
      read: async (url) => {
        reads.push(url.href)
        return metadata
      },
      wait: async (delay) => delays.push(delay),
    }),
    (error) => {
      assert.match(error.message, /after 7 read attempts/)
      assert.equal(error.cause.actual, '1.9.0-rc.1')
      assert.equal(error.cause.expected, version)
      return true
    },
  )
  assert.equal(reads.length, 7)
  assert.ok(reads.every((url) => url === `https://registry.npmjs.org/${encodeURIComponent(name)}`))
  assert.equal(
    delays.reduce((total, delay) => total + delay, 0),
    315_000,
  )
})

test('provenance claims must identify this workflow run, exact commit and checked tarball', () => {
  const subject = { name: `pkg:npm/%40faifoapp/lantern@${version}`, digest: { sha512: 'checked-fixture' } }
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    predicateType,
    subject: [subject],
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { ref, repository: repo, path: workflow } },
        resolvedDependencies: [{ uri: `git+${repo}@${ref}`, digest: { gitCommit: dispatch.GITHUB_SHA } }],
      },
      runDetails: { metadata: { invocationId: `${repo}/actions/runs/1234/attempts/1` } },
    },
  }
  const bundle = (payload) => ({
    dsseEnvelope: {
      payloadType: 'application/vnd.in-toto+json',
      payload: Buffer.from(JSON.stringify(payload)).toString('base64'),
    },
  })
  checkStatement(bundle(statement), subject, dispatch)
  assert.throws(() => checkStatement(bundle(statement), subject, { ...dispatch, GITHUB_SHA: 'b'.repeat(40) }))
  assert.throws(() => checkStatement(bundle(statement), subject, { ...dispatch, GITHUB_RUN_ATTEMPT: '2' }))
  assert.throws(() =>
    checkStatement(bundle(statement), { ...subject, digest: { sha512: 'other' } }, dispatch),
  )
})
