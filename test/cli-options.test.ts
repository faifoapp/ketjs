import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'

import type { SpawnSyncReturns } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { sqliteAdapter } from '@faifoapp/ketjs'

const cli = fileURLToPath(new URL('../packages/ketjs/src/cli.js', import.meta.url))
const entry = new URL('../packages/ketjs/src/index.js', import.meta.url).href

const env = {
  ...process.env,
  DATABASE_URL: undefined,
  KET_SQLITE: undefined,
  KET_DEV: undefined,
  NODE_NO_WARNINGS: '1',
  NODE_TEST_CONTEXT: undefined,
}

const inDirectory = async (
  source: string,
  work: (dir: string, run: (...args: string[]) => SpawnSyncReturns<string>) => unknown,
) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-cli-options-'))
  try {
    writeFileSync(join(dir, 'workspace.js'), source)
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
    await work(dir, (...args) =>
      spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf8' }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const shop = `import { defineDeployment, defineModule, sqliteAdapter } from ${JSON.stringify(entry)}
const shop = defineModule({
  name: 'shop',
  models: { Order: { scope: 'shared', fields: { id: 'id' } } },
  functions: {
    enq: { input: {}, effects: [], handler: () => 'called' },
  },
})
`
const single = `${shop}
export const deployments = [defineDeployment({ name: 'shop', modules: [shop], headless: true, serve: {} })]`
const fleet = `${shop}
export const deployments = [defineDeployment({ name: 'shop', modules: [shop], headless: true, serve: { tenants: {
  resolve: () => 'one', list: async () => ['one', 'two'], open: (key) => sqliteAdapter(key + '.db'),
} } })]`

test('cli options: a misspelt option on a fleet migration changes nothing', () =>
  inDirectory(fleet, (dir, run) => {
    const before = readdirSync(dir)
    for (const typo of ['--dryrun', '--dry-run=true', '-n', '--tenant']) {
      const result = run('migrate', '--all', typo)
      assert.equal(result.status, 1, typo)
      assert.match(result.stderr, /^ket migrate: .*(unknown option|takes no value|requires a value)/u)
      assert.deepEqual(readdirSync(dir), before, typo)
    }
    // pnpm hands the separator through, and the option behind it still counts.
    assert.equal(run('migrate', '--all', '--', '--dryrun').status, 1)
    const applied = run('migrate', '--all', '--', '--dry-run')
    assert.equal(applied.status, 0, applied.stderr)
    assert.match(applied.stdout, /one/u)
  }))

test('cli options: a command that opens no port of its own refuses --port', () =>
  inDirectory(single, (_dir, run) => {
    for (const command of [['worker'], ['call', 'shop.enq']]) {
      const result = run(...command, '--port', '4100')
      assert.equal(result.status, 1, command[0])
      assert.match(result.stderr, /unknown option "--port"/u)
    }
  }))

test('cli options: every unknown option is named, and a read-only command refuses them too', () =>
  inDirectory(single, (_dir, run) => {
    const result = run('check', '--stirct', '--deploymnet', 'shop')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unknown option "--stirct"; unknown option "--deploymnet"/u)
    assert.equal(result.stdout, '')
  }))

test('cli options: --help prints help before any command does its work', () =>
  inDirectory(single, async (dir, run) => {
    mkdirSync(join(dir, '.ket'))
    const snapshot = join(dir, '.ket/schema.shop.json')
    writeFileSync(snapshot, '{"tables":{}}')
    const before = readdirSync(dir)
    const commands = [
      'new',
      'check',
      'openapi',
      'types',
      'snapshot',
      'migrate',
      'schema',
      'serve',
      'worker',
      'dev',
      'call',
      'provision',
      'test',
      'jobs',
    ]
    for (const command of commands)
      for (const help of ['--help', '-h']) {
        const result = run(command, help)
        assert.equal(result.status, 0, `${command} ${help}: ${result.stderr}`)
        assert.match(result.stdout, /^ket — /u, command)
      }
    for (const args of [
      ['jobs', 'prune', '--help'],
      ['migrate', '--tenant', '--help'],
      ['new', 'app', '--help'],
    ])
      assert.match(run(...args).stdout, /^ket — /u, args.join(' '))
    assert.equal(readFileSync(snapshot, 'utf8'), '{"tables":{}}')
    assert.deepEqual(readdirSync(dir), before)
    assert.deepEqual(readdirSync(join(dir, '.ket')), ['schema.shop.json'])
  }))

test('cli options: every option the help text names is accepted by its command', () =>
  inDirectory(single, (_dir, run) => {
    const help = String(run('help').stdout)
    const commands = help.slice(0, help.indexOf('\nOptions:'))
    const options = new Map<string, Set<string>>()
    let command = ''
    for (const line of commands.split('\n')) {
      command = /^ {2}ket ([a-z]+)/u.exec(line)?.[1] ?? command
      for (const [option] of line.matchAll(/--[a-z][a-z-]*/gu))
        options.set(command, (options.get(command) ?? new Set()).add(option))
    }
    // `new` parses its own options, because a bare --auth is allowed there.
    options.delete('new')
    assert.ok(options.size > 12, [...options.keys()].join(' '))
    for (const [name, named] of options) {
      const { stderr } = run(name, ...named, '--definitely-unknown')
      assert.deepEqual(
        stderr.match(/unknown option "[^"]+"/gu),
        ['unknown option "--definitely-unknown"'],
        name,
      )
    }
  }))

test('cli options: ket call reads the function after --deployment', () =>
  inDirectory(single.replace('effects: []', 'anonymous: true, effects: []'), (_dir, run) => {
    for (const args of [
      ['--deployment', 'shop', 'shop.enq'],
      ['--locale', 'en', 'shop.enq'],
      ['shop.enq', '--deployment', 'shop'],
    ]) {
      const result = run('call', ...args, '--value', '--compact')
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.trim(), '"called"', args.join(' '))
    }
  }))

test('cli options: ket jobs reads its action after an option', () =>
  inDirectory(single, (_dir, run) => {
    const result = run('jobs', '--limit', '5', 'list')
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), [])
  }))

test('cli options: permissions --role reads the database the deployment serves', () =>
  inDirectory(single, async (dir, run) => {
    mkdirSync(join(dir, '.ket'))
    const adapter = sqliteAdapter(join(dir, '.ket/shop.db'))
    await adapter.open()
    await adapter.exec('CREATE TABLE user_role (id TEXT, name TEXT)')
    await adapter.exec('CREATE TABLE user_grant (roleId TEXT, fnKey TEXT)')
    await adapter.exec("INSERT INTO user_role VALUES ('r', 'Cashier')")
    await adapter.exec("INSERT INTO user_grant VALUES ('r', 'shop.enq')")
    await adapter.close()
    const result = run('permissions', '--role', 'Cashier')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /role "Cashier" grants 1 function/u)
    assert.equal(existsSync(join(dir, '.ket/deployment.db')), false)
  }))

test('cli options: watch mode runs from a path with a space and reports a killed child', {
  timeout: 30_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket cli space-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Copied, not linked: Node resolves a link back to a path without the space.
  const scope = join(dir, 'node_modules/@faifoapp')
  mkdirSync(scope, { recursive: true })
  cpSync('packages/ketjs/dist', join(scope, 'ketjs/dist'), { recursive: true })
  cpSync('packages/ketjs/package.json', join(scope, 'ketjs/package.json'))
  symlinkSync(join(process.cwd(), 'packages/ketjs-view'), join(scope, 'ketjs-view'))
  mkdirSync(join(dir, 'client'))
  writeFileSync(join(dir, 'client/shop.css'), 'body{}')
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  writeFileSync(
    join(dir, 'workspace.js'),
    `import { defineDeployment, defineModule } from '@faifoapp/ketjs'
const shop = defineModule({ name: 'shop', assets: new URL('./client/', import.meta.url), styles: ['shop.css'] })
console.log('pid=' + process.pid)
export const deployments = [defineDeployment({ name: 'shop', modules: [shop], headless: true, serve: {} })]`,
  )
  const child = spawn(process.execPath, [join(scope, 'ketjs/dist/cli.js'), 'dev'], {
    cwd: dir,
    env: { ...env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  let output = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk
  })
  try {
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      output += chunk
      if (/:\d+\/_ket\/health/u.test(output)) break
    }
    const base = /http:\/\/[^/\s]+:\d+/u.exec(output)?.[0]
    assert.ok(base, output)
    const style = await fetch(`${base}/_ket/asset/shop/shop.css`)
    assert.equal(style.status, 200, 'an asset directory below the space is found on disk')
    const server = Number(/pid=(\d+)/u.exec(output)?.[1])
    const watcher = Number(
      spawnSync('ps', ['-o', 'ppid=', '-p', String(server)], { encoding: 'utf8' }).stdout.trim(),
    )
    assert.notEqual(watcher, child.pid)
    process.kill(watcher, 'SIGKILL')
    process.kill(server, 'SIGTERM')
    const [code] = (await exited) as [number | null]
    assert.equal(code, 1, 'a killed watcher is a failure')
  } finally {
    child.kill('SIGKILL')
  }
})
