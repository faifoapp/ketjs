import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Adapter } from '../packages/ketjs/src/index.ts'
import { bootDeployment } from '../packages/ketjs/src/server/boot.ts'
import { bootWorker } from '../packages/ketjs/src/server/worker.ts'
import {
  generateMigrationArtifact,
  readMigrationArtifacts,
} from '../packages/ketjs/src/data/migration-artifacts.ts'
import type { MigrationDialect, MigrationTarget } from '../packages/ketjs/src/data/migration-artifacts.ts'
import {
  applyMigrationArtifacts,
  baselineMigrationArtifacts,
  confirmArtifactMigration,
  migrationArtifactStatus,
} from '../packages/ketjs/src/data/migration-runner.ts'
import { adminUrl, live } from './postgres-live.ts'

// Use the built workspace packages by their public names on either npm scope.
const packageName = (directory: string) => {
  const manifest = new URL(`../../packages/${directory}/package.json`, import.meta.url)
  return (JSON.parse(readFileSync(manifest, 'utf8')) as { name: string }).name
}
const core: typeof import('../packages/ketjs/src/index.ts') = await import(packageName('ketjs'))
const { composeWorkspace, createQueue, defineModule, migrateOne, schemaFromManifest, sqliteAdapter } = core
const postgresPackage = packageName('ketjs-postgres')
const { postgresAdapter }: typeof import('../packages/ketjs-postgres/src/index.ts') = await import(
  postgresPackage
)

const dbKey = 'shared_models'
const cli = fileURLToPath(new URL('../packages/ketjs/src/cli.js', import.meta.url))
const ket = new URL('../packages/ketjs/src/index.js', import.meta.url).href
const moduleOf = (extra: 'none' | 'optional' | 'unique' | 'compound' | 'required' | 'remove' = 'none') =>
  defineModule({
    name: 'catalog',
    models: {
      Entry: {
        fields: {
          id: 'id',
          price: 'decimal?',
          ...(extra !== 'remove' ? { title: 'text?' } : {}),
          ...(extra === 'none' || extra === 'remove' ? {} : { count: extra === 'required' ? 'int' : 'int?' }),
        },
        ...(extra === 'unique' || extra === 'compound'
          ? {
              indexes: {
                title: { fields: extra === 'compound' ? ['title', 'price'] : ['title'], unique: true },
              },
            }
          : {}),
      },
    },
  })
const specOf = (extra: Parameters<typeof moduleOf>[0] = 'none') => ({
  name: 'catalog',
  datastore: dbKey,
  modules: [moduleOf(extra)],
  headless: true,
})
const targetOf = (extra?: Parameters<typeof moduleOf>[0]): MigrationTarget => {
  const spec = specOf(extra)
  const ws = composeWorkspace([spec])
  return {
    schema: ws.datastores[dbKey]!.schema,
    deployments: { catalog: schemaFromManifest(ws.deployments.catalog!) },
  }
}
const scratch = (dialect: MigrationDialect = 'sqlite') => {
  const directory = mkdtempSync(join(tmpdir(), 'ket-artifact-test-'))
  return { directory, dialect, close: () => rmSync(directory, { recursive: true, force: true }) }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

// Recompute both hashes to test defenses past the integrity seal. The metadata
// keys in the file are already canonical and replacing values preserves order.
function replaceSQL(path: string, sql: string) {
  const raw = readFileSync(path, 'utf8')
  const metadata = JSON.parse(raw.slice('-- ketjs-migration-v1 '.length, raw.indexOf('\n')))
  const body = `${sql};\n\n`
  const { id: _oldId, ...signed } = metadata
  signed.sqlChecksum = hash(body)
  signed.statementBytes = [Buffer.byteLength(sql)]
  metadata.id = hash(JSON.stringify(signed))
  metadata.sqlChecksum = signed.sqlChecksum
  metadata.statementBytes = signed.statementBytes
  const replacement = path.replace(_oldId, metadata.id)
  rmSync(path)
  writeFileSync(replacement, `-- ketjs-migration-v1 ${JSON.stringify(metadata)}\n${body}`)
}

test('offline SQL is deterministic per dialect and metadata-only changes emit no DDL', () => {
  const sqlite = scratch()
  const postgres = scratch('postgres')
  try {
    const initial = targetOf('optional')
    const dry = generateMigrationArtifact(postgres, dbKey, initial, { dryRun: true })!
    assert.deepEqual(readdirSync(postgres.directory), [])
    assert.match(dry.sql, /"count" BIGINT/)
    assert.equal(generateMigrationArtifact(postgres, dbKey, initial)?.path, dry.path)
    assert.match(generateMigrationArtifact(sqlite, dbKey, initial)!.sql, /"count" INTEGER/)
    assert.equal(generateMigrationArtifact(sqlite, dbKey, initial), null)
    assert.throws(() => readMigrationArtifacts({ ...sqlite, dialect: 'postgres' }, dbKey), /identity/)
    assert.throws(() => readMigrationArtifacts(sqlite, 'wrong'), /identity/)
    const metadata = structuredClone(initial)
    for (const schema of [metadata.schema, metadata.deployments.catalog!]) {
      schema.tables.catalog_entry!.columns.title!.by = 'metadata only'
    }
    assert.deepEqual(generateMigrationArtifact(sqlite, dbKey, metadata)!.artifact.statements, [])
    assert.throws(() => generateMigrationArtifact(sqlite, dbKey, targetOf('remove')), /destructive/)
  } finally {
    sqlite.close()
    postgres.close()
  }
})

test('quoted semicolons survive framing, while tampering, a gap and transaction control fail closed', () => {
  const loc = scratch()
  try {
    const target = targetOf()
    for (const schema of [target.schema, target.deployments.catalog!]) {
      const columns = schema.tables.catalog_entry!.columns
      columns['odd;"name'] = columns.title!
      delete columns.title
    }
    const first = generateMigrationArtifact(loc, dbKey, target)!
    const original = readFileSync(first.path, 'utf8')
    assert.match(readMigrationArtifacts(loc, dbKey)[0]!.statements[0]!, /"odd;""name"/)
    writeFileSync(first.path, `${original}-- edit\n`)
    assert.throws(() => readMigrationArtifacts(loc, dbKey), /checksum/)
    writeFileSync(first.path, original)
    const gap = first.path.replace('000001-', '000002-')
    writeFileSync(gap, original)
    assert.throws(() => readMigrationArtifacts(loc, dbKey), /chain parent/)
    rmSync(gap)
    replaceSQL(first.path, `${first.artifact.statements[0]}; COMMIT`)
    assert.throws(() => readMigrationArtifacts(loc, dbKey), /permitted single model DDL/)
  } finally {
    loc.close()
  }
})

test('SQLite replays and records the chain atomically, rejects drift, and blocks a legacy writer', async () => {
  const loc = scratch()
  const adapter = sqliteAdapter()
  await adapter.open()
  try {
    generateMigrationArtifact(loc, dbKey, targetOf())
    const start = readMigrationArtifacts(loc, dbKey)
    assert.equal((await migrationArtifactStatus(adapter, start)).phase, 'fresh')
    assert.deepEqual(await adapter.introspect(), {})
    assert.deepEqual(
      (await applyMigrationArtifacts(adapter, start)).map((entry) => entry.outcome),
      ['executed'],
    )
    assert.deepEqual(await applyMigrationArtifacts(adapter, start), [])
    await adapter.exec(`INSERT INTO catalog_entry (id, title) VALUES ('one', 'same'), ('two', 'same')`)
    const second = generateMigrationArtifact(loc, dbKey, targetOf('unique'))!
    const next = readMigrationArtifacts(loc, dbKey)
    await assert.rejects(applyMigrationArtifacts(adapter, next), /UNIQUE constraint failed/)
    assert.equal((await adapter.introspect()).catalog_entry?.count, undefined)
    assert.deepEqual((await migrationArtifactStatus(adapter, next)).pending, [second.artifact.metadata.id])
    await adapter.exec(`UPDATE catalog_entry SET title = 'distinct' WHERE id = 'two'`)
    await applyMigrationArtifacts(adapter, next)
    await assert.rejects(
      migrateOne(adapter, composeWorkspace([specOf()]).deployments.catalog!),
      /legacy writer/,
    )
    await adapter.exec('ALTER TABLE catalog_entry ADD COLUMN drift TEXT')
    await assert.rejects(migrationArtifactStatus(adapter, next), /physical schema drift.*\n.*drift/)
  } finally {
    await adapter.close()
    loc.close()
  }
})

test('SQLite baseline needs legacy ownership, only adopts the first artifact, and manual confirmation is transactional', async () => {
  const loc = scratch()
  const adapter = sqliteAdapter()
  await adapter.open()
  try {
    const legacy = composeWorkspace([specOf()]).deployments.catalog!
    const first = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact.metadata.id
    assert.throws(() => generateMigrationArtifact(loc, dbKey, targetOf('required')), /hand-written/)
    const second = generateMigrationArtifact(loc, dbKey, targetOf('required'), { manual: true })!.artifact
      .metadata.id
    const chain = readMigrationArtifacts(loc, dbKey)
    await assert.rejects(baselineMigrationArtifacts(adapter, chain, first), /existing legacy/)
    await migrateOne(adapter, legacy)
    await assert.rejects(baselineMigrationArtifacts(adapter, chain, first), /ownership marker/)
    await migrateOne(adapter, legacy, { deployment: 'catalog' })
    await assert.rejects(applyMigrationArtifacts(adapter, chain), /legacy schema/)
    await assert.rejects(baselineMigrationArtifacts(adapter, chain, second), /initial schema/)
    assert.equal((await baselineMigrationArtifacts(adapter, chain, first))[0]?.outcome, 'adopted')
    await assert.rejects(applyMigrationArtifacts(adapter, chain), /confirmArtifactMigration/)
    const opts = { ...loc, datastore: dbKey, id: second }
    await assert.rejects(
      confirmArtifactMigration(adapter, opts, async (tx) => {
        await tx.exec('ALTER TABLE catalog_entry ADD COLUMN count INTEGER')
      }),
      /expected NOT NULL/,
    )
    assert.equal((await adapter.introspect()).catalog_entry?.count, undefined)
    await confirmArtifactMigration(adapter, opts, async (tx) => {
      await tx.exec('ALTER TABLE catalog_entry ADD COLUMN count INTEGER NOT NULL DEFAULT 0')
    })
    await confirmArtifactMigration(adapter, opts, async () => assert.fail('manual callback was replayed'))
    assert.deepEqual(
      (await migrationArtifactStatus(adapter, chain)).history.map((entry) => entry.outcome),
      ['adopted', 'manual'],
    )
  } finally {
    await adapter.close()
    loc.close()
  }
})

async function assertGeneratedColumnDrift(
  loc: ReturnType<typeof scratch>,
  db: Adapter,
  openStore: () => Promise<Adapter>,
  generatedColumn: string,
) {
  const first = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact.metadata.id
  const chain = readMigrationArtifacts(loc, dbKey)
  const spec = {
    ...specOf(),
    migration: { directory: loc.directory, mode: 'artifact' as const, dialect: loc.dialect },
    serve: { openStore },
    worker: { queues: { background: 1 } },
  }
  const drift = /catalog_entry\.title is not a writable model column/
  const makeGenerated = async () => {
    await db.exec('ALTER TABLE catalog_entry DROP COLUMN title')
    await db.exec(`ALTER TABLE catalog_entry ADD COLUMN title ${generatedColumn}`)
  }
  await migrateOne(db, composeWorkspace([specOf()]).deployments.catalog!, { deployment: 'catalog' })
  await makeGenerated()
  await assert.rejects(baselineMigrationArtifacts(db, chain, first), drift)
  assert.equal((await migrationArtifactStatus(db, chain)).phase, 'legacy')

  await db.exec('ALTER TABLE catalog_entry DROP COLUMN title')
  await db.exec('ALTER TABLE catalog_entry ADD COLUMN title TEXT')
  assert.equal((await baselineMigrationArtifacts(db, chain, first))[0]?.outcome, 'adopted')
  assert.deepEqual((await migrationArtifactStatus(db, chain)).pending, [])
  await makeGenerated()
  await assert.rejects(migrationArtifactStatus(db, chain), drift)
  await assert.rejects(bootWorker(spec, { env: { KET_LOG: 'null' } }), drift)
}

test('SQLite baseline and readiness refuse a generated column in place of a writable field', async () => {
  const loc = scratch()
  const openStore = async () => {
    const db = sqliteAdapter(join(loc.directory, 'application.sqlite'))
    await db.open()
    return db
  }
  const db = await openStore()
  try {
    await assertGeneratedColumnDrift(loc, db, openStore, "TEXT GENERATED ALWAYS AS ('derived') VIRTUAL")
  } finally {
    await db.close()
    loc.close()
  }
})

async function assertKeyDrift(
  loc: ReturnType<typeof scratch>,
  db: Adapter,
  openStore: () => Promise<Adapter>,
  model: Parameters<typeof specOf>[0],
  replace: (sql: string) => Promise<void>,
  restore: string,
  variants: ReadonlyArray<readonly [string, RegExp]>,
) {
  const first = generateMigrationArtifact(loc, dbKey, targetOf(model))!.artifact.metadata.id
  const chain = readMigrationArtifacts(loc, dbKey)
  const spec = {
    ...specOf(model),
    migration: { directory: loc.directory, mode: 'artifact' as const, dialect: loc.dialect },
    serve: { openStore },
    worker: { queues: { background: 1 } },
  }
  await migrateOne(db, composeWorkspace([specOf(model)]).deployments.catalog!, { deployment: 'catalog' })
  for (const [ddl, drift] of variants) {
    await replace(ddl)
    await assert.rejects(baselineMigrationArtifacts(db, chain, first), drift)
    assert.equal((await migrationArtifactStatus(db, chain)).phase, 'legacy')
  }

  await replace(restore)
  assert.equal((await baselineMigrationArtifacts(db, chain, first))[0]?.outcome, 'adopted')
  for (const [ddl, drift] of variants) {
    await replace(ddl)
    await assert.rejects(migrationArtifactStatus(db, chain), drift)
    await assert.rejects(bootWorker(spec, { env: { KET_LOG: 'null' } }), drift)
  }
  await replace(restore)
  assert.deepEqual((await migrationArtifactStatus(db, chain)).pending, [])
}

test('SQLite baseline and readiness require the exact primary key, not a compound key', async () => {
  const loc = scratch()
  const openStore = async () => {
    const db = sqliteAdapter(join(loc.directory, 'application.sqlite'))
    await db.open()
    return db
  }
  const db = await openStore()
  try {
    await assertKeyDrift(
      loc,
      db,
      openStore,
      'none',
      async (ddl) => {
        await db.exec('DROP TABLE catalog_entry')
        await db.exec(ddl)
      },
      'CREATE TABLE catalog_entry (id TEXT PRIMARY KEY, price TEXT, title TEXT)',
      [
        [
          'CREATE TABLE catalog_entry (id TEXT, price TEXT, title TEXT, PRIMARY KEY (id, title))',
          /primary key on catalog_entry covers \(id, title\); expected \(id\)/,
        ],
        [
          'CREATE TABLE catalog_entry (id TEXT COLLATE NOCASE PRIMARY KEY, price TEXT, title TEXT)',
          /primary key on catalog_entry uses a non-default key collation/,
        ],
      ],
    )
  } finally {
    await db.close()
    loc.close()
  }
})

test('SQLite baseline and readiness reject a NOCASE model index', async () => {
  const loc = scratch()
  const openStore = async () => {
    const db = sqliteAdapter(join(loc.directory, 'application.sqlite'))
    await db.open()
    return db
  }
  const db = await openStore()
  try {
    await assertKeyDrift(
      loc,
      db,
      openStore,
      'unique',
      async (ddl) => {
        await db.exec('DROP INDEX catalog_entry__title')
        await db.exec(ddl)
      },
      'CREATE UNIQUE INDEX catalog_entry__title ON catalog_entry (title)',
      [
        [
          'CREATE UNIQUE INDEX catalog_entry__title ON catalog_entry (title COLLATE NOCASE)',
          /index catalog_entry__title uses a non-default key collation/,
        ],
      ],
    )
  } finally {
    await db.close()
    loc.close()
  }
})

test('SQLite concurrent connections never both execute the same artifact', async () => {
  const loc = scratch()
  const path = join(loc.directory, 'test.db')
  const adapters = [sqliteAdapter(path), sqliteAdapter(path)]
  try {
    generateMigrationArtifact(loc, dbKey, targetOf())
    const chain = readMigrationArtifacts(loc, dbKey)
    for (const adapter of adapters) await adapter.open()
    const results = await Promise.allSettled(
      adapters.map((adapter) => applyMigrationArtifacts(adapter, chain)),
    )
    assert.equal(results.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])).length, 1)
    for (const adapter of adapters) assert.deepEqual(await applyMigrationArtifacts(adapter, chain), [])
  } finally {
    for (const adapter of adapters) await adapter.close()
    loc.close()
  }
})

async function assertManualTransactionBoundary(
  adapter: ReturnType<typeof sqliteAdapter>,
  loc: ReturnType<typeof scratch>,
) {
  const first = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact.metadata.id
  await applyMigrationArtifacts(adapter, readMigrationArtifacts(loc, dbKey))
  const next = generateMigrationArtifact(loc, dbKey, targetOf('required'), { manual: true })!.artifact
    .metadata.id
  const chain = readMigrationArtifacts(loc, dbKey)
  const options = { ...loc, datastore: dbKey, id: next }
  await adapter.exec("INSERT INTO catalog_entry (id, title) VALUES ('one', 'original')")
  for (const sql of ['/* not a boundary */ COMMIT', "UPDATE catalog_entry SET title = 'wrong'; END"]) {
    await assert.rejects(
      confirmArtifactMigration(adapter, options, async (tx) => {
        await tx.exec("UPDATE catalog_entry SET title = 'changed; still one statement'; -- trailing comment")
        await assert.rejects(tx.exec(sql), /runner owns the transaction/)
        await assert.rejects(
          tx.run("UPDATE catalog_entry SET title = 'not allowed'"),
          /runner owns the transaction/,
        )
      }),
      /runner owns the transaction/,
    )
  }
  const insert = adapter.name === 'sqlite' ? 'INSERT OR ROLLBACK' : 'INSERT'
  await assert.rejects(
    confirmArtifactMigration(adapter, options, async (tx) => {
      await tx.exec("UPDATE catalog_entry SET title = 'must roll back'")
      await assert.rejects(tx.exec(`${insert} INTO catalog_entry (id) VALUES ('one')`))
      await assert.rejects(tx.exec("UPDATE catalog_entry SET title = 'not allowed'"))
    }),
    /unique/i,
  )
  assert.equal((await adapter.all('SELECT title FROM catalog_entry'))[0]?.title, 'original')
  const status = await migrationArtifactStatus(adapter, chain)
  assert.deepEqual(status.history, [{ id: first, outcome: 'executed' }])
  assert.deepEqual(status.pending, [next])
}

test('SQLite manual migration blocks commit and cannot continue after automatic rollback', async () => {
  const loc = scratch()
  const adapter = sqliteAdapter()
  await adapter.open()
  try {
    await assertManualTransactionBoundary(adapter, loc)
  } finally {
    await adapter.close()
    loc.close()
  }
})

test('CLI generates a shared union offline, inspects without files and reports partial fleet apply', async () => {
  const loc = scratch()
  try {
    const directory = join(loc.directory, 'history')
    const workspace = join(loc.directory, 'workspace.mjs')
    const run = (args: string[], input?: string) => {
      const command = spawnSync(process.execPath, [cli, ...args, '--workspace', workspace], {
        cwd: loc.directory,
        encoding: 'utf8',
        ...(input !== undefined ? { input } : {}),
        env: {
          ...process.env,
          DATABASE_URL: undefined,
          KET_SQLITE: undefined,
          KET_MIGRATE: '0',
          NODE_NO_WARNINGS: '1',
        },
      })
      return { code: command.status, stdout: command.stdout, stderr: command.stderr }
    }
    writeFileSync(
      workspace,
      `import { defineDeployment, defineFn, defineModule, sqliteAdapter } from ${JSON.stringify(ket)}
const catalog = defineModule({ name: 'catalog', models: { Entry: { fields: { id: 'id' } } }, functions: {
  seed: defineFn({ exposure: 'internal', provision: true, input: {}, output: { ok: 'bool' }, effects: [], handler: () => ({ ok: true }) })
} })
const sidebar = defineModule({ name: 'sidebar', models: { Link: { fields: { id: 'id' } } } })
const common = { headless: true, datastore: ${JSON.stringify(dbKey)}, migration: { mode: 'artifact', dialect: 'sqlite', directory: './history' } }
export const deployments = [
  defineDeployment({ ...common, name: 'single', modules: [catalog], serve: {} }),
  defineDeployment({ ...common, name: 'fleet', modules: [sidebar], serve: { tenants: {
    resolve: () => 'ok', list: async () => ['broken', 'ok'],
    open: (key) => { if (key === 'broken') throw Error('fixture unavailable'); return sqliteAdapter(key + '.db') },
  } } }),
]`,
    )
    const args = ['migrate', 'generate', '--datastore', dbKey, '--dialect', 'sqlite', '--dir', directory]
    assert.equal(run([...args, '--dry-run']).code, 0)
    assert(!existsSync(directory))
    assert.equal(run(args).code, 0)
    const dry = run(['migrate', 'apply', '--dry-run', '--deployment', 'single'])
    assert.equal(dry.code, 0, dry.stderr)
    assert.match(dry.stdout, /no database file; 1 pending/)
    assert(!existsSync(join(loc.directory, '.ket')))
    const fleet = run(['migrate', 'apply', '--all', '--deployment', 'fleet'])
    assert.equal(fleet.code, 1)
    assert.match(fleet.stdout, /ok.*executed/)
    assert.match(fleet.stderr, /broken.*fixture unavailable/)
    const adapter = sqliteAdapter(join(loc.directory, 'ok.db'))
    try {
      await adapter.open()
      assert.deepEqual(
        Object.keys(await adapter.introspect())
          .filter((name) => !name.startsWith('ket_'))
          .sort(),
        ['catalog_entry', 'sidebar_link'],
      )
    } finally {
      await adapter.close()
    }
    const pendingProvision = run(
      ['provision', 'catalog.seed', '--deployment', 'single', '--input', '-'],
      '{}',
    )
    assert.equal(pendingProvision.code, 1)
    assert.match(pendingProvision.stderr, /ket migrate apply/)
    const applied = run(['migrate', 'apply', '--deployment', 'single'])
    assert.equal(applied.code, 0, applied.stderr)
    const beforeStatus = readdirSync(join(loc.directory, '.ket'))
    const status = run(['migrate', 'status', '--deployment', 'single'])
    assert.equal(status.code, 0, status.stderr)
    assert.match(status.stdout, /0 pending/)
    assert.deepEqual(readdirSync(join(loc.directory, '.ket')), beforeStatus)
    const readyProvision = run(['provision', 'catalog.seed', '--deployment', 'single', '--input', '-'], '{}')
    assert.equal(readyProvision.code, 0, readyProvision.stderr)
    assert.equal(JSON.parse(readyProvision.stdout).ok, true)
  } finally {
    loc.close()
  }
})

test('artifact-mode HTTP single/lazy tenant and worker refuse pending model DDL', async () => {
  const loc = scratch()
  const file = join(loc.directory, 'runtime.db')
  try {
    generateMigrationArtifact(loc, dbKey, targetOf())
    const spec = {
      ...specOf(),
      migration: { mode: 'artifact' as const, directory: loc.directory, dialect: loc.dialect },
      serve: { defaults: { sqliteFile: file } },
      worker: { queues: { background: 1 } },
    }
    const env = { KET_MIGRATE: '0', KET_DEV: '1' }
    await assert.rejects(bootDeployment(spec, { env, port: 0, log: () => {} }), /ket migrate apply/)
    await assert.rejects(bootWorker(spec, { env }), /ket migrate apply/)
    const tenantSpec = {
      ...spec,
      serve: {
        tenants: {
          resolve: () => 'one',
          list: async () => ['one'],
          open: () => sqliteAdapter(file),
        },
      },
    }
    const tenantBoot = await bootDeployment(tenantSpec, { env, port: 0, log: () => {} })
    try {
      await assert.rejects(
        tenantBoot.tenants.with('one', async () => {}),
        /ket migrate apply.*--tenant KEY/,
      )
    } finally {
      await tenantBoot.close()
    }
    const adapter = sqliteAdapter(file)
    try {
      await adapter.open()
      assert.deepEqual(await adapter.introspect(), {})
      await applyMigrationArtifacts(adapter, readMigrationArtifacts(loc, dbKey))
    } finally {
      await adapter.close()
    }
    const ready = await bootDeployment(spec, { env, port: 0, log: () => {} })
    await ready.close()
  } finally {
    loc.close()
  }
})

test('CLI status and apply use the default store for an artifact-mode worker without serve', () => {
  const loc = scratch()
  try {
    const workspace = join(loc.directory, 'workspace.mjs')
    writeFileSync(
      workspace,
      `import { defineDeployment, defineModule } from ${JSON.stringify(ket)}
const catalog = defineModule({ name: 'catalog', models: { Entry: { fields: { id: 'id' } } } })
export const [jobs] = [defineDeployment({
  name: 'jobs', modules: [catalog], headless: true, datastore: ${JSON.stringify(dbKey)},
  worker: { queues: { background: 1 } },
  migration: { mode: 'artifact', dialect: 'sqlite', directory: './history' },
})]
export const deployments = [jobs]`,
    )
    const run = (...args: string[]) =>
      spawnSync(process.execPath, args, {
        cwd: loc.directory,
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          ...process.env,
          DATABASE_URL: undefined,
          KET_SQLITE: undefined,
          KET_MIGRATE: '0',
          KET_LOG: 'null',
        },
      })
    const command = (...args: string[]) => run(cli, ...args, '--workspace', workspace)
    const generate = command(
      'migrate',
      'generate',
      '--datastore',
      dbKey,
      '--dialect',
      'sqlite',
      '--dir',
      './history',
    )
    assert.equal(generate.status, 0, generate.stderr)
    const status = () => command('migrate', 'status', '--deployment', 'jobs')
    const fresh = status()
    assert.equal(fresh.status, 0, fresh.stderr)
    assert.match(fresh.stdout, /no database file; 1 pending/)
    assert(!existsSync(join(loc.directory, '.ket')))
    const applied = command('migrate', 'apply', '--deployment', 'jobs')
    assert.equal(applied.status, 0, applied.stderr)
    assert.match(applied.stdout, /jobs: executed/)
    const ready = status()
    assert.equal(ready.status, 0, ready.stderr)
    assert.match(ready.stdout, /0 pending/)
    const worker = run(
      '--input-type=module',
      '--eval',
      `import { bootWorker } from ${JSON.stringify(ket)}
import { jobs } from './workspace.mjs'
const worker = await bootWorker(jobs)
await worker.close()
console.log('worker-ready')`,
    )
    assert.equal(worker.status, 0, worker.stderr)
    assert.match(worker.stdout, /worker-ready/)
  } finally {
    loc.close()
  }
})

test('CLI generates all dialects when SQLite, PostgreSQL and MySQL drivers are unavailable', () => {
  const loc = scratch()
  try {
    const workspace = join(loc.directory, 'workspace.mjs')
    writeFileSync(
      workspace,
      `import { defineDeployment, defineModule } from ${JSON.stringify(ket)}
const catalog = defineModule({ name: 'catalog', models: { Entry: { fields: { id: 'id', count: 'int?' } } } })
export const deployments = [defineDeployment({ name: 'offline', modules: [catalog], headless: true })]`,
    )
    const importFence = join(loc.directory, 'no-drivers.mjs')
    writeFileSync(
      importFence,
      `import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'node:sqlite' || specifier === 'postgres' || specifier.startsWith(${JSON.stringify(postgresPackage)})
    || specifier.startsWith('mysql2') || specifier.startsWith('@faifoapp/ketjs-mysql'))
    throw Error('database driver unavailable: ' + specifier)
  return next(specifier, context)
} })`,
    )
    for (const [dialect, type] of [
      ['sqlite', 'INTEGER'],
      ['postgres', 'BIGINT'],
      ['mysql', 'BIGINT'],
    ] as const) {
      const directory = join(loc.directory, dialect)
      const result = spawnSync(
        process.execPath,
        [
          '--no-experimental-sqlite',
          '--import',
          importFence,
          cli,
          'migrate',
          'generate',
          '--workspace',
          workspace,
          '--datastore',
          'main',
          '--dialect',
          dialect,
          '--dir',
          directory,
        ],
        {
          cwd: loc.directory,
          encoding: 'utf8',
          env: { ...process.env, DATABASE_URL: 'postgres://offline.invalid' },
        },
      )
      assert.equal(result.status, 0, result.stderr)
      const [file, ...extra] = readdirSync(directory)
      assert(file)
      assert.equal(extra.length, 0)
      const identifier = dialect === 'mysql' ? '`count`' : '"count"'
      assert.match(readFileSync(join(directory, file), 'utf8'), new RegExp(`${identifier} ${type}`))
    }
    assert(!existsSync(join(loc.directory, '.ket')))
  } finally {
    loc.close()
  }
})

test(
  'live PostgreSQL runs dialect SQL once across concurrent connections and rolls back a failed upgrade',
  live,
  async () => {
    const loc = scratch('postgres')
    const name = `ket_artifact_${randomUUID().replaceAll('-', '')}`
    const admin = postgresAdapter(adminUrl.toString())
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    const connections = [postgresAdapter(url.toString()), postgresAdapter(url.toString())]
    await admin.open()
    try {
      await admin.exec(`CREATE DATABASE "${name}"`)
      for (const adapter of connections) await adapter.open()
      generateMigrationArtifact(loc, dbKey, targetOf())
      const chain = readMigrationArtifacts(loc, dbKey)
      const outcomes = await Promise.all(
        connections.map((adapter) => applyMigrationArtifacts(adapter, chain)),
      )
      assert.deepEqual(outcomes.map((outcome) => outcome.length).sort(), [0, 1])
      const [adapter] = connections
      assert(adapter)
      await adapter.exec(`INSERT INTO catalog_entry (id, title) VALUES ('one', 'same'), ('two', 'same')`)
      generateMigrationArtifact(loc, dbKey, targetOf('unique'))
      const next = readMigrationArtifacts(loc, dbKey)
      await assert.rejects(applyMigrationArtifacts(adapter, next), { code: '23505' })
      assert.equal((await migrationArtifactStatus(adapter, next)).pending.length, 1)
      assert.equal((await adapter.introspect()).catalog_entry?.count, undefined)
      await adapter.exec(`UPDATE catalog_entry SET title = 'distinct' WHERE id = 'two'`)
      await applyMigrationArtifacts(adapter, next)
      assert.equal((await adapter.introspect()).catalog_entry?.count, 'bigint')
      await assert.rejects(
        migrateOne(adapter, composeWorkspace([specOf()]).deployments.catalog!),
        /legacy writer/,
      )
    } finally {
      for (const adapter of connections) await adapter.close()
      await admin.exec(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      await admin.close()
      loc.close()
    }
  },
)

test('live PostgreSQL artifact status verifies primary keys under a SELECT-only role', live, async (t) => {
  const loc = scratch('postgres')
  const suffix = randomUUID().replaceAll('-', '')
  const database = `ket_artifact_${suffix}`
  const role = `ket_reader_${suffix}`
  const password = randomUUID()
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  const writer = postgresAdapter(url.toString())
  url.username = role
  url.password = password
  const reader = postgresAdapter(url.toString())
  const admin = postgresAdapter(adminUrl.toString())
  let createdRole = false
  let createdDatabase = false
  await admin.open()
  try {
    const [adminRole] = await admin.all('SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user')
    if (!adminRole?.rolcreaterole)
      return t.skip('PostgreSQL fixture needs CREATEROLE for a SELECT-only login')
    await admin.exec(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`)
    createdRole = true
    await admin.exec(`CREATE DATABASE "${database}"`)
    createdDatabase = true
    await writer.open()
    const artifact = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact
    const chain = readMigrationArtifacts(loc, dbKey)
    await applyMigrationArtifacts(writer, chain)
    await writer.exec(`GRANT USAGE ON SCHEMA public TO "${role}"`)
    await writer.exec(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`)
    await reader.open()
    const [privilege] = await reader.all(
      "SELECT has_table_privilege(current_user, 'public.catalog_entry', 'INSERT, UPDATE, DELETE') AS can_write",
    )
    assert.equal(privilege?.can_write, false)
    const status = await migrationArtifactStatus(reader, chain)
    assert.deepEqual(status.history, [{ id: artifact.metadata.id, outcome: 'executed' }])
    assert.deepEqual(status.pending, [])
    await writer.exec('ALTER TABLE public.catalog_entry DROP CONSTRAINT catalog_entry_pkey')
    await assert.rejects(
      migrationArtifactStatus(reader, chain),
      /catalog_entry\.id is not the expected primary key/,
    )
  } finally {
    try {
      await reader.close()
      await writer.close()
      if (createdDatabase) await admin.exec(`DROP DATABASE "${database}" WITH (FORCE)`)
      if (createdRole) await admin.exec(`DROP ROLE "${role}"`)
    } finally {
      await admin.close()
      loc.close()
    }
  }
})

async function withPostgresDatabase(
  run: (
    db: ReturnType<typeof postgresAdapter>,
    url: URL,
    admin: ReturnType<typeof postgresAdapter>,
  ) => Promise<void>,
) {
  const name = `ket_artifact_${randomUUID().replaceAll('-', '')}`
  const admin = postgresAdapter(adminUrl.toString())
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const db = postgresAdapter(url.toString())
  await admin.open()
  try {
    await admin.exec(`CREATE DATABASE "${name}"`)
    await db.open()
    await run(db, url, admin)
  } finally {
    try {
      await db.close()
      await admin.exec(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    } finally {
      await admin.close()
    }
  }
}

test(
  'live PostgreSQL rejects a shadowing search path before apply, status, or runtime boot',
  live,
  async () => {
    const loc = scratch('postgres')
    try {
      await withPostgresDatabase(async (db, url) => {
        await db.exec('CREATE SCHEMA tenant_a')
        await db.exec('CREATE TABLE tenant_a.catalog_entry (id TEXT PRIMARY KEY)')
        await db.exec("INSERT INTO tenant_a.catalog_entry (id) VALUES ('already there')")
        const first = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact.metadata.id
        const chain = readMigrationArtifacts(loc, dbKey)
        const openStore = async () => {
          const store = postgresAdapter(url.toString(), { max: 1 })
          await store.open()
          await store.exec('SET search_path TO tenant_a, public')
          return store
        }
        const drift = /public as the only effective application schema in search_path/
        const shadowed = await openStore()
        try {
          await assert.rejects(migrationArtifactStatus(shadowed, chain), drift)
          await assert.rejects(applyMigrationArtifacts(shadowed, chain), drift)
          await assert.rejects(baselineMigrationArtifacts(shadowed, chain, first), drift)
          const [row] = await shadowed.all('SELECT id FROM catalog_entry')
          assert.equal(row?.id, 'already there')
          assert.equal(
            (await db.all("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace")).length,
            0,
          )
          await shadowed.exec('SET search_path TO public, tenant_a')
          await assert.rejects(migrationArtifactStatus(shadowed, chain), drift)
        } finally {
          await shadowed.close()
        }

        await applyMigrationArtifacts(db, chain)
        assert.deepEqual((await migrationArtifactStatus(db, chain)).pending, [])
        const spec = {
          ...specOf(),
          migration: { directory: loc.directory, mode: 'artifact' as const, dialect: loc.dialect },
          serve: { openStore },
          worker: { queues: { background: 1 } },
        }
        await assert.rejects(bootWorker(spec, { env: { KET_LOG: 'null' } }), drift)
      })
    } finally {
      loc.close()
    }
  },
)

// The v1 queue table of each database, as KetJS created it.
const queueV1 = (id: string, instant: string) => `CREATE TABLE ket_job (
  id ${id}, queue TEXT NOT NULL, payload TEXT, state TEXT NOT NULL DEFAULT 'ready',
  attempts INTEGER NOT NULL DEFAULT 0, created_at ${instant} NOT NULL)`

async function baselineAfterQueueUpgrade(adapter: Adapter, dialect: MigrationDialect, v1: string) {
  const loc = scratch(dialect)
  try {
    const first = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact.metadata.id
    const chain = readMigrationArtifacts(loc, dbKey)
    await migrateOne(adapter, composeWorkspace([specOf()]).deployments.catalog!, { deployment: 'catalog' })
    await adapter.exec(v1)
    await createQueue(adapter)
    assert.ok((await adapter.introspect()).ket_job_legacy, 'the upgrade keeps the v1 rows')
    assert.equal((await baselineMigrationArtifacts(adapter, chain, first))[0]?.outcome, 'adopted')
    assert.deepEqual((await migrationArtifactStatus(adapter, chain)).pending, [])
  } finally {
    loc.close()
  }
}

test('SQLite baseline accepts the table a v1 queue upgrade leaves behind', async () => {
  const adapter = sqliteAdapter()
  await adapter.open()
  try {
    await baselineAfterQueueUpgrade(adapter, 'sqlite', queueV1('INTEGER PRIMARY KEY AUTOINCREMENT', 'TEXT'))
  } finally {
    await adapter.close()
  }
})

test('live PostgreSQL baseline accepts what a v1 queue upgrade leaves behind', live, async () => {
  await withPostgresDatabase((db) =>
    baselineAfterQueueUpgrade(db, 'postgres', queueV1('BIGSERIAL PRIMARY KEY', 'TIMESTAMPTZ')),
  )
})

test('live PostgreSQL baseline and readiness refuse generated columns in model fields', live, async () => {
  const loc = scratch('postgres')
  try {
    await withPostgresDatabase(async (db, url) => {
      const openStore = async () => {
        const store = postgresAdapter(url.toString())
        await store.open()
        return store
      }
      await assertGeneratedColumnDrift(loc, db, openStore, "TEXT GENERATED ALWAYS AS ('derived') STORED")
    })
  } finally {
    loc.close()
  }
})

test(
  'live PostgreSQL baseline and readiness require the committed unique keys and null semantics',
  live,
  async () => {
    const loc = scratch('postgres')
    try {
      await withPostgresDatabase(async (db, url) => {
        const openStore = async () => {
          const store = postgresAdapter(url.toString())
          await store.open()
          return store
        }
        await assertKeyDrift(
          loc,
          db,
          openStore,
          'compound',
          async (ddl) => {
            await db.exec('DROP INDEX catalog_entry__title')
            await db.exec(ddl)
          },
          'CREATE UNIQUE INDEX catalog_entry__title ON catalog_entry (title, price)',
          [
            [
              'CREATE UNIQUE INDEX catalog_entry__title ON catalog_entry (title) INCLUDE (price)',
              /index catalog_entry__title covers \(title\); expected \(title, price\)/,
            ],
            [
              'CREATE UNIQUE INDEX catalog_entry__title ON catalog_entry (title, price) NULLS NOT DISTINCT',
              /index catalog_entry__title treats NULL values as equal/,
            ],
            [
              'CREATE UNIQUE INDEX catalog_entry__title ON catalog_entry (title text_pattern_ops, price)',
              /index catalog_entry__title uses non-default index operators/,
            ],
          ],
        )
      })
    } finally {
      loc.close()
    }
  },
)

test(
  'live PostgreSQL refuses legacy writers without access to the artifact history table',
  live,
  async (t) => {
    const loc = scratch('postgres')
    const role = `ket_legacy_${randomUUID().replaceAll('-', '')}`
    const password = randomUUID()
    let roleAdmin: ReturnType<typeof postgresAdapter> | undefined
    try {
      await withPostgresDatabase(async (db, url, admin) => {
        const [adminRole] = await admin.all(
          'SELECT rolcreaterole, current_user AS name FROM pg_roles WHERE rolname = current_user',
        )
        if (!adminRole?.rolcreaterole)
          return t.skip('PostgreSQL fixture needs CREATEROLE for the legacy login')
        await admin.exec(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`)
        roleAdmin = postgresAdapter(adminUrl.toString())
        await db.exec(`GRANT USAGE, CREATE ON SCHEMA public TO "${role}"`)
        url.username = role
        url.password = password
        const legacy = postgresAdapter(url.toString())
        await legacy.open()
        try {
          const manifest = composeWorkspace([specOf()]).deployments.catalog!
          await migrateOne(legacy, manifest, { deployment: 'catalog' })
          await legacy.exec(
            `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${db.quoteIdent(String(adminRole.name))}`,
          )
          const first = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact.metadata.id
          await baselineMigrationArtifacts(db, readMigrationArtifacts(loc, dbKey), first)
          assert(!Object.hasOwn(await legacy.introspect(), 'ket_migration_history'))
          const markers = () =>
            Promise.all([
              legacy.all('SELECT * FROM ket_migration'),
              legacy.all('SELECT * FROM ket_migration_deployment'),
            ])
          const before = await markers()
          const newer = composeWorkspace([specOf('optional')]).deployments.catalog!
          await assert.rejects(migrateOne(legacy, newer, { deployment: 'catalog' }), /not a legacy writer/)
          assert.deepEqual(await markers(), before)
          assert.equal((await legacy.introspect()).catalog_entry?.count, undefined)
        } finally {
          await legacy.close()
        }
      })
    } finally {
      try {
        if (roleAdmin) {
          await roleAdmin.open()
          await roleAdmin.exec(`DROP ROLE "${role}"`)
        }
      } finally {
        await roleAdmin?.close()
        loc.close()
      }
    }
  },
)

test(
  'live PostgreSQL readiness and baseline reject a numeric precision or scale modifier',
  live,
  async () => {
    const loc = scratch('postgres')
    const initial = generateMigrationArtifact(loc, dbKey, targetOf())!.artifact
    const chain = readMigrationArtifacts(loc, dbKey)
    const narrow = 'ALTER TABLE catalog_entry ALTER COLUMN price TYPE NUMERIC(6,0)'
    const drift = /catalog_entry\.price has type numeric\(6,0\); expected numeric/
    try {
      await withPostgresDatabase(async (db, url) => {
        await applyMigrationArtifacts(db, chain)
        assert.deepEqual((await migrationArtifactStatus(db, chain)).pending, [])
        const spec = {
          ...specOf(),
          migration: { directory: loc.directory, mode: 'artifact' as const, dialect: loc.dialect },
          serve: {
            openStore: async () => {
              const store = postgresAdapter(url.toString())
              await store.open()
              return store
            },
          },
          worker: { queues: { background: 1 } },
        }
        const worker = await bootWorker(spec, { env: { KET_LOG: 'null' } })
        await worker.close()
        await db.exec(narrow)
        await assert.rejects(migrationArtifactStatus(db, chain), drift)
        await assert.rejects(bootWorker(spec, { env: { KET_LOG: 'null' } }), drift)
      })
      await withPostgresDatabase(async (db) => {
        const manifest = composeWorkspace([specOf()]).deployments.catalog!
        await migrateOne(db, manifest, { deployment: 'catalog' })
        await db.exec(narrow)
        await assert.rejects(baselineMigrationArtifacts(db, chain, initial.metadata.id), drift)
        assert.equal((await migrationArtifactStatus(db, chain)).phase, 'legacy')
        await db.exec('ALTER TABLE catalog_entry ALTER COLUMN price TYPE NUMERIC')
        assert.equal(
          (await baselineMigrationArtifacts(db, chain, initial.metadata.id))[0]?.outcome,
          'adopted',
        )
      })
    } finally {
      loc.close()
    }
  },
)

test(
  'live PostgreSQL manual migration blocks commit and rolls back after a caught SQL error',
  live,
  async () => {
    const loc = scratch('postgres')
    try {
      await withPostgresDatabase((db) => assertManualTransactionBoundary(db, loc))
    } finally {
      loc.close()
    }
  },
)
