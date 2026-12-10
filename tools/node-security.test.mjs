import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { assess, NODE_ENGINES, parseRange, parseVersion, readEngines } from './node-security.mjs'

/** @param {string} version @param {string} date @param {boolean} [security] */
const release = (version, date, security = false) => ({
  version,
  date,
  security,
  lts: /** @type {false} */ (false),
})

// A trimmed copy of the real data as of 2026-11-11.
const index = [
  release('v27.0.0-alpha.0.0.0', '2026-10-29'),
  release('v26.13.1', '2026-11-11', true),
  release('v26.13.0', '2026-10-28'),
  release('v26.12.1', '2026-10-21', true),
  release('v26.12.0', '2026-10-14'),
  release('v26.7.0', '2026-08-26'),
  release('v26.5.1', '2026-07-28', true),
  release('v26.0.0', '2026-05-05'),
  release('v25.9.0', '2026-03-31'),
  release('v25.8.2', '2026-03-24', true),
  release('v25.0.0', '2025-10-15'),
  release('v24.22.3', '2026-11-11', true),
  release('v24.22.2', '2026-10-27'),
  release('v24.22.1', '2026-10-20', true),
  release('v24.18.1', '2026-07-28', true),
  release('v24.0.0', '2025-05-06'),
]
const schedule = {
  v24: { start: '2025-05-06', end: '2028-04-30' },
  v25: { start: '2025-10-15', end: '2026-06-01' },
  v26: { start: '2026-05-05', end: '2029-04-30' },
  v27: { start: '2027-04-22', end: '2030-04-30' },
}
const today = '2026-11-11'
const engines = { 'package.json': '>=24.0.0' }
const decemberIndex = [
  release('v26.15.0', '2026-12-07', true),
  release('v26.14.0', '2026-11-30'),
  release('v24.24.0', '2026-12-07', true),
  release('v24.23.0', '2026-11-30'),
  ...index,
]
const decemberToday = '2026-12-10'

test('a pinned version older than its line latest security release fails', () => {
  const report = assess({ index, schedule, nvmrc: '26.13.0\n', engines, today })
  assert.equal(report.errors.length, 1)
  assert.match(
    report.errors[0],
    /26\.13\.0 lacks security release\(s\) 26\.13\.1 \(2026-11-11\); move it to 26\.13\.1/,
  )
})

test('a pinned version with every security release passes, even when a newer non-security release exists', () => {
  const newer = [release('v26.13.2', '2026-11-12'), ...index]
  assert.deepEqual(assess({ index: newer, schedule, nvmrc: '26.13.1', engines, today }).errors, [])
  assert.deepEqual(assess({ index: newer, schedule, nvmrc: 'v26.13.2', engines, today }).errors, [])
})

test('a pinned version on an unsupported line fails although it has its line security releases', () => {
  const report = assess({ index, schedule, nvmrc: '25.9.0', engines, today })
  assert.equal(report.errors.length, 1)
  assert.match(report.errors[0], /Node\.js 25, which is not a supported release line/)
})

test('a pinned range or alias is refused', () => {
  assert.match(assess({ index, schedule, nvmrc: 'lts/*', engines, today }).errors[0], /one exact version/)
})

test('an engines floor below security releases and an ended line are warnings by default', () => {
  const report = assess({ index, schedule, nvmrc: '26.13.1', engines, today })
  assert.deepEqual(report.errors, [])
  assert.equal(report.warnings.length, 3)
  assert.match(
    report.warnings[0],
    /admits 24\.0\.0, which lacks 3 security release\(s\) of 24\.x; the latest is 24\.22\.3/,
  )
  assert.match(report.warnings[1], /admits Node\.js 25, whose support ended on 2026-06-01/)
  assert.match(report.warnings[2], /admits 26\.0\.0, which lacks 3 security release\(s\) of 26\.x/)
})

test('--strict-engines turns engines findings into errors', () => {
  const report = assess({ index, schedule, nvmrc: '26.13.1', engines, today, strictEngines: true })
  assert.equal(report.errors.length, 3)
  assert.deepEqual(report.warnings, [])
})

test('a floor that follows security releases and skips the ended line is clean', () => {
  const report = assess({
    index,
    schedule,
    nvmrc: '26.13.1',
    engines: { 'package.json': '^24.22.3 || >=26.13.1' },
    today,
    strictEngines: true,
  })
  assert.deepEqual(report.errors, [])
})

test('manifests sharing a range are reported once', () => {
  const report = assess({
    index,
    schedule,
    nvmrc: '26.13.1',
    engines: { 'package.json': '>=24.0.0', 'packages/ketjs/package.json': '>=24.0.0' },
    today,
  })
  assert.equal(report.warnings.length, 3)
  assert.match(report.warnings[0], /\(2 manifests\)/)
})

test('an unsupported engines comparator is an error, not a guess', () => {
  const report = assess({ index, schedule, nvmrc: '26.13.1', engines: { 'package.json': '24.x' }, today })
  assert.match(report.errors[0], /unsupported engines comparator "24\.x"/)
})

test('ranges follow npm semantics for the supported comparators', () => {
  /** @param {string} range @param {string} version */
  const admits = (range, version) =>
    parseRange(range)(/** @type {[number, number, number]} */ (parseVersion(version)))
  assert.equal(admits('>=24.0.0', '26.1.0'), true)
  assert.equal(admits('>=24.0.0', '22.9.0'), false)
  assert.equal(admits(NODE_ENGINES, '24.23.0'), false)
  assert.equal(admits(NODE_ENGINES, '24.24.0'), true)
  assert.equal(admits(NODE_ENGINES, '25.9.0'), false)
  assert.equal(admits(NODE_ENGINES, '26.14.0'), false)
  assert.equal(admits(NODE_ENGINES, '26.15.0'), true)
  assert.equal(admits('>=24.22.1 <25', '24.30.0'), true)
  assert.equal(admits('>=24.22.1 <25', '25.0.0'), false)
  assert.equal(admits('~24.22.1', '24.23.0'), false)
  assert.equal(admits('24', '24.5.0'), true)
  assert.equal(admits('24.22', '24.22.9'), true)
  assert.equal(admits('24.22', '24.23.0'), false)
})

test('the previous pin and engines range fail the December security gate', () => {
  const report = assess({
    index: decemberIndex,
    schedule,
    nvmrc: '26.13.1',
    engines: { 'package.json': '^24.22.3 || >=26.13.1' },
    today: decemberToday,
    strictEngines: true,
  })
  assert.equal(report.errors.length, 3)
  assert.match(report.errors[0], /26\.13\.1 lacks security release\(s\) 26\.15\.0/)
  assert.match(report.errors[1], /admits 24\.22\.3.*latest is 24\.24\.0/)
  assert.match(report.errors[2], /admits 26\.13\.1.*latest is 26\.15\.0/)
})

test('the repository pin and manifest ranges pass the December security gate', () => {
  const root = new URL('../', import.meta.url)
  const declared = readEngines(root.href)
  for (const manifest of [
    'packages/docs/tutorials/api/package.json',
    'packages/docs/tutorials/view/package.json',
    'packages/create-view/src/templates/package.json.tmpl',
    'packages/ketjs/src/scaffold/templates/package.json.tmpl',
  ])
    assert.equal(declared[manifest], NODE_ENGINES, manifest)
  for (const [manifest, range] of Object.entries(declared)) assert.equal(range, NODE_ENGINES, manifest)
  const report = assess({
    index: decemberIndex,
    schedule,
    nvmrc: readFileSync(new URL('.nvmrc', root), 'utf8'),
    engines: declared,
    today: decemberToday,
    strictEngines: true,
  })
  assert.deepEqual(report.errors, [])
})

test('learning doctor rejects prereleases and accepts the exact stable floors', async (t) => {
  const source = new URL('../packages/docs/tutorials/api/', import.meta.url)
  const lab = mkdtempSync(join(tmpdir(), 'ket-learn-node-floor-'))
  t.after(() => rmSync(lab, { recursive: true, force: true }))
  mkdirSync(join(lab, 'tools'))
  for (const file of ['package.json', 'course.json', 'tools/learn.mjs'])
    copyFileSync(new URL(file, source), join(lab, file))
  const manifest = JSON.parse(readFileSync(join(lab, 'package.json'), 'utf8'))
  const framework = Object.keys(manifest.dependencies).find((name) => name.endsWith('/ketjs'))
  assert.ok(framework)
  // Doctor checks that these files exist. It does not load them for its SQLite probe.
  for (const file of [`node_modules/${framework}/dist/cli.js`, 'node_modules/typescript/bin/tsc']) {
    const path = join(lab, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '')
  }

  for (const [version, expected] of /** @type {const} */ ([
    ['24.24.0-rc.1', 1],
    ['24.24.0', 0],
    ['26.15.0-rc.1', 1],
    ['26.15.0', 0],
  ])) {
    await t.test(version, () => {
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
            const [version, cli] = process.argv.slice(1)
            Object.defineProperty(process.versions, 'node', { value: version })
            process.argv.splice(1, 2, cli, 'doctor')
            await import(cli)
          `,
          version,
          pathToFileURL(join(lab, 'tools/learn.mjs')).href,
        ],
        { encoding: 'utf8' },
      )
      assert.ifError(result.error)
      assert.equal(result.status, expected, result.stdout + result.stderr)
      if (expected === 0) assert.ok(result.stdout.includes(`Ready: Node ${version}, native SQLite`))
      else
        assert.match(
          result.stderr,
          /Node\.js 24\.24\.0 or later on 24\.x, or 26\.15\.0 or later, is required/,
        )
    })
  }
})
