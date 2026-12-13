import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  asc,
  bootDeployment,
  compose,
  defineDeployment,
  defineModule,
  deleteFrom,
  eq,
  from,
  gte,
  json,
  KetError,
  migrateOne,
  nextSequenceNumber,
  peekSequenceNumber,
  schemaFromManifest,
  withHeaders,
} from '@faifoapp/ketjs'
import { mysqlAdapter } from '@faifoapp/ketjs-mysql'
import {
  generateMigrationArtifact,
  readMigrationArtifacts,
} from '../packages/ketjs/src/data/migration-artifacts.ts'
import {
  applyMigrationArtifacts,
  baselineMigrationArtifacts,
  migrationArtifactStatus,
} from '../packages/ketjs/src/data/migration-runner.ts'

const item = 'inventory.Item'
const category = 'inventory.Category'
const fixture = (extra: boolean) =>
  defineModule({
    name: 'inventory',
    models: {
      Category: { scope: 'company', fields: { id: 'id', label: 'text' } },
      Item: {
        scope: 'company',
        fields: {
          id: 'id',
          categoryId: 'ref:inventory.Category',
          label: 'text',
          cost: 'decimal?',
          weight: 'float',
          unit: 'int',
          enabled: 'bool',
          details: 'json',
          day: 'date',
          at: 'datetime',
          ...(extra ? { note: 'text?' } : {}),
        },
        indexes: { unit: { fields: ['companyId', 'unit'], unique: true } },
      },
    },
    relations: { [item]: { category: { belongsTo: category, by: 'categoryId' } } },
    routes: {
      '/login': {
        anonymous: true,
        handler: (ctx) => async (url, req) => {
          const company = url.searchParams.get('company') === 'beta' ? 'beta' : 'alpha'
          const userId = url.searchParams.has('reader') ? 'reader' : 'writer'
          const sessions = await ctx.sessionsOf(url, req)
          const created = await sessions!.start({ userId, company, companies: [company] })
          return withHeaders(json({ signedIn: true }), { 'set-cookie': created.cookie })
        },
      },
    },
    functions: {
      parent: {
        input: { id: 'id', label: 'text' },
        effects: [`write:${category}`],
        handler: (ctx, args) => ctx.db.insert(category, args),
      },
      put: {
        input: {
          id: 'id',
          categoryId: 'id',
          label: 'text',
          cost: 'decimal?',
          weight: 'float',
          unit: 'int',
          enabled: 'bool',
          details: 'json',
          day: 'date',
          at: 'datetime',
        },
        effects: [`write:${item}`],
        handler: (ctx, args) => ctx.db.insertIfAbsent(item, args),
      },
      list: {
        input: { offset: 'int', min: 'decimal?' },
        effects: [`read:${item}`, `read:${category}`],
        handler: (ctx, args) => {
          const items = ctx.table(item)
          const query = from(items)
            .orderBy(asc(items.cost!))
            .limit(1)
            .offset(Number(args.offset))
            .preload('category')
          return ctx.db.all(args.min == null ? query : query.where(gte(items.cost!, args.min)))
        },
      },
      rename: {
        input: { id: 'id', label: 'text' },
        effects: [`write:${item}`, `read:${item}`],
        handler: async (ctx, { id, label }) => {
          await ctx.db.update(item, { id }, { label })
          return ctx.db.select(item, { id })
        },
      },
      issue: {
        input: { id: 'id' },
        effects: [`write:${item}`],
        handler: async (ctx, { id }) => {
          await ctx.db.update(item, { id }, { label: 'Issued' })
          await ctx.db.update(item, { id }, { enabled: false })
          return ctx.sequence('inventory.number')
        },
      },
      fail: {
        input: { id: 'id' },
        effects: [`write:${item}`],
        handler: (ctx, { id }) =>
          ctx.tx(async (tx) => {
            await tx.db.update(item, { id }, { label: 'rolled back', note: 'also rolled back' })
            await tx.db.update(item, { id }, { enabled: true })
            await tx.sequence('inventory.number')
            throw new KetError({ code: 'E_INVENTORY_ISSUE', message: 'the item could not be issued' })
          }),
      },
      remove: {
        input: { id: 'id' },
        effects: [`write:${item}`],
        handler: (ctx, args) =>
          ctx.db.del(deleteFrom(ctx.table(item)).where(eq(ctx.table(item).id!, args.id))),
      },
    },
  })

const url = process.env.KET_TEST_MYSQL_DEPLOYMENT

test('MySQL generates deterministic additive artifacts without a driver or open connection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ket-mysql-offline-'))
  const location = { directory, dialect: 'mysql' as const }
  const expected = schemaFromManifest(compose([fixture(false)], { companies: true }))
  try {
    const first = generateMigrationArtifact(
      location,
      'main',
      { schema: expected, deployments: { inventory: expected } },
      { dryRun: true },
    )
    assert.ok(first)
    assert.match(
      first.sql,
      /ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin/,
    )
    assert.match(first.sql, /CREATE UNIQUE INDEX .+ ON `inventory_item` \(`companyId`, `unit`\)/)
    assert.equal(
      generateMigrationArtifact(
        location,
        'main',
        { schema: expected, deployments: { inventory: expected } },
        { dryRun: true },
      )?.artifact.metadata.id,
      first.artifact.metadata.id,
    )
    const incompatible = structuredClone(expected)
    incompatible.tables.inventory_item!.indexes.bad = { fields: ['label'], unique: true, by: 'inventory' }
    assert.throws(
      () =>
        generateMigrationArtifact(
          location,
          'main',
          { schema: incompatible, deployments: { inventory: incompatible } },
          { dryRun: true },
        ),
      /indexes unsupported field label/,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('MySQL deployment refuses partial history, recovers externally, and serves tenant-scoped CRUD and sessions', {
  skip: !url,
}, async () => {
  assert.ok(url)
  const limitedUrl = process.env.KET_TEST_MYSQL_DEPLOYMENT_READ_ONLY
  assert.ok(
    limitedUrl,
    'set KET_TEST_MYSQL_DEPLOYMENT_READ_ONLY to a SELECT-only account for the same database',
  )
  const directory = mkdtempSync(join(tmpdir(), 'ket-mysql-release-'))
  const location = { directory, dialect: 'mysql' as const }
  const initial = fixture(false)
  const updated = fixture(true)
  const openAdapter = async (connectionUrl: string) => {
    const caPath = process.env.KET_TEST_MYSQL_CA
    const a = mysqlAdapter(connectionUrl, caPath ? { tls: { ca: readFileSync(caPath, 'utf8') } } : {})
    await a.open()
    return a
  }
  const open = () => openAdapter(url)
  const adapter = await open()
  let server: Awaited<ReturnType<typeof bootDeployment>> | undefined
  try {
    const initialManifest = compose([initial], { companies: true })
    const schema = schemaFromManifest(initialManifest)
    const first = generateMigrationArtifact(location, 'main', { schema, deployments: { inventory: schema } })!
    const nextSchema = schemaFromManifest(compose([updated], { companies: true }))
    const second = generateMigrationArtifact(location, 'main', {
      schema: nextSchema,
      deployments: { inventory: nextSchema },
    })!
    const chain = readMigrationArtifacts(location, 'main')
    const migration = { ...location, mode: 'artifact' as const }
    const spec = defineDeployment({
      name: 'inventory',
      headless: true,
      companies: true,
      modules: [updated],
      migration,
      serve: {
        openStore: open,
        openReadStore: open,
        sessions: { secret: 'isolated-test-session-signing-secret' },
        permissions: async (_ctx, user) => (user === 'writer' ? null : ['inventory.list']),
      },
    })
    const options = { env: { KET_LOG: 'null' }, port: 0, log: () => {} }
    assert.deepEqual((await migrationArtifactStatus(adapter, chain)).pending, [
      first.artifact.metadata.id,
      second.artifact.metadata.id,
    ])
    await assert.rejects(applyMigrationArtifacts(adapter, chain), /ket migrate apply.*not supported/)
    await assert.rejects(
      baselineMigrationArtifacts(adapter, chain, first.artifact.metadata.id),
      /ket migrate baseline.*not supported/,
    )
    await assert.rejects(migrateOne(adapter, initialManifest), /legacy migration API.*not supported/)
    await assert.rejects(bootDeployment({ ...spec, migration: undefined }, options), /require migration.mode/)
    await assert.rejects(bootDeployment(spec, options), /committed migration\(s\) are pending/)
    const tenantServer = await bootDeployment(
      {
        ...spec,
        migration: undefined,
        serve: { tenants: { resolve: () => 'tenant', list: async () => ['tenant'], open } },
      },
      { ...options, env: { ...options.env, KET_MIGRATE: '0' } },
    )
    try {
      await assert.rejects(
        tenantServer.tenants.with('tenant', async () => {}),
        /require migration.mode/,
      )
    } finally {
      await tenantServer.close()
    }
    assert.deepEqual(await adapter.introspect(), {})

    const [statement, ...remainder] = first.artifact.statements
    assert.ok(statement)
    await adapter.exec(statement)
    await assert.rejects(adapter.exec('CREATE INDEX bad ON inventory_category (missing_field)'))
    await assert.rejects(
      migrationArtifactStatus(adapter, chain),
      /physical schema drift or incomplete MySQL artifact/,
    )
    assert.equal((await adapter.introspect()).ket_migration_history, undefined)
    for (const ddl of remainder) await adapter.exec(ddl)
    const atInitial = await migrationArtifactStatus(adapter, chain)
    assert.equal(atInitial.phase, 'external')
    assert.deepEqual(atInitial.history, [])
    assert.deepEqual(atInitial.pending, [second.artifact.metadata.id])

    for (const ddl of second.artifact.statements) await adapter.exec(ddl)
    await adapter.exec('ALTER TABLE inventory_item MODIFY label TEXT COLLATE utf8mb4_0900_ai_ci NOT NULL')
    await assert.rejects(migrationArtifactStatus(adapter, chain), /collation/)
    await adapter.exec('ALTER TABLE inventory_item MODIFY label TEXT COLLATE utf8mb4_0900_bin NOT NULL')

    // Apply external drift over the text protocol. CREATE TRIGGER is not a
    // preparable statement on MySQL 8.4.
    const { createConnection } = await import('mysql2/promise')
    const caPath = process.env.KET_TEST_MYSQL_CA
    const operator = await createConnection({
      uri: url,
      ...(caPath ? { ssl: { ca: readFileSync(caPath, 'utf8'), verifyIdentity: true } } : {}),
    })
    try {
      await operator.query(`CREATE TRIGGER inventory_item_label BEFORE INSERT ON inventory_item
        FOR EACH ROW SET NEW.label = 'unexpected'`)
      try {
        const limited = await openAdapter(limitedUrl)
        try {
          assert.ok((await limited.introspect()).inventory_item)
          assert.deepEqual(
            await limited.all(
              'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()',
            ),
            [],
          )
          await assert.rejects(
            migrationArtifactStatus(limited, chain),
            /requires a direct database-wide TRIGGER grant/,
          )
        } finally {
          await limited.close()
        }
        await assert.rejects(
          migrationArtifactStatus(adapter, chain),
          /unexpected trigger inventory_item.inventory_item_label/,
        )
      } finally {
        await operator.query('DROP TRIGGER inventory_item_label')
      }
    } finally {
      await operator.end()
    }

    await adapter.exec(`ALTER TABLE inventory_category PARTITION BY RANGE COLUMNS (id)
      (PARTITION low_ids VALUES LESS THAN ('m'))`)
    try {
      const partitionDrift = /inventory_category uses unsupported partitioning/
      await assert.rejects(migrationArtifactStatus(adapter, chain), partitionDrift)
      await assert.rejects(bootDeployment(spec, options), partitionDrift)
    } finally {
      await adapter.exec('ALTER TABLE inventory_category REMOVE PARTITIONING')
    }

    await adapter.exec(`CREATE TABLE ket_sequence (id VARBINARY(32) PRIMARY KEY, next BIGINT NOT NULL)
      ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`)
    try {
      const sequenceDrift = /column ket_sequence.id has unexpected type/
      await assert.rejects(migrationArtifactStatus(adapter, chain), sequenceDrift)
      await assert.rejects(bootDeployment(spec, options), sequenceDrift)
      assert.equal((await adapter.introspect()).ket_sequence?.id, 'varbinary(32)')
    } finally {
      await adapter.exec('DROP TABLE ket_sequence')
    }

    // MyISAM writes survive a rollback, so reject the first scoped allocation before any DML.
    await adapter.exec(`CREATE TABLE ket_sequence (id VARBINARY(32) PRIMARY KEY, next BIGINT NOT NULL)
      ENGINE=MyISAM DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`)
    try {
      const key = Buffer.from(JSON.stringify(['alpha', 'inventory.raw']))
      const scope = { company: 'alpha' }
      await adapter.run('INSERT INTO ket_sequence (id, next) VALUES (?, ?)', [key, 7])
      await assert.rejects(
        migrationArtifactStatus(adapter, chain),
        /table ket_sequence must be a regular InnoDB/,
      )
      await assert.rejects(
        adapter.tx((tx) => nextSequenceNumber(tx, 'inventory.raw', { scope })),
        { code: 'E_MYSQL_MIGRATION', message: /sequence table has not been prepared/ },
      )
      const [row] = await adapter.all('SELECT next FROM ket_sequence WHERE id = ?', [key])
      assert.equal(Number(row?.next), 7)
    } finally {
      await adapter.exec('DROP TABLE ket_sequence')
    }

    await assert.rejects(
      adapter.tx((tx) => peekSequenceNumber(tx, 'inventory.raw', { scope: { company: 'alpha' } })),
      { code: 'E_MYSQL_MIGRATION', message: /sequence table has not been prepared/ },
    )
    assert.deepEqual((await migrationArtifactStatus(adapter, chain)).pending, [])
    assert.equal((await adapter.introspect()).ket_migration_history, undefined)
    assert.equal((await adapter.introspect()).ket_sequence, undefined)
    await assert.rejects(
      bootDeployment({ ...spec, serve: { ...spec.serve, rateLimit: () => null } }, options),
      /rate limiting is not supported/,
    )

    server = await bootDeployment(spec, options)
    assert.equal((await adapter.introspect()).ket_sequence?.id, 'varbinary(3072)')
    await assert.rejects(server.streams.open('unsupported'), /database stream store is not supported/)
    assert.equal((await adapter.introspect()).ket_stream, undefined)
    const origin = `http://127.0.0.1:${server.port}`
    const login = async (query: string) => {
      const response = await fetch(`${origin}/login?${query}`)
      assert.equal(response.status, 200)
      return response.headers.get('set-cookie')!.split(';')[0]!
    }
    const alpha = await login('company=alpha')
    const beta = await login('company=beta')
    const reader = await login('company=alpha&reader=1')
    const fn = async (name: string, args: object, cookie = alpha) => {
      const response = await fetch(`${origin}/_ket/fn/inventory.${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(args),
      })
      return { status: response.status, body: await response.json() }
    }
    const put = {
      id: 'A',
      categoryId: 'alpha-cat',
      label: 'Hộp🗂',
      cost: '9007199254740994.01',
      weight: 2 ** 60,
      unit: 1,
      enabled: true,
      details: { text: 'x%', tags: ['alpha'] },
      day: '2028-02-29',
      at: '2028-02-29T08:01:02.003+07:00',
    }
    assert.notEqual((await fn('put', put, '')).status, 200)
    assert.notEqual((await fn('put', put, reader)).status, 200)
    assert.equal((await fn('parent', { id: 'alpha-cat', label: 'Alpha' })).status, 200)
    assert.equal((await fn('parent', { id: 'beta-cat', label: 'Beta' }, beta)).status, 200)
    assert.notEqual((await fn('put', { ...put, categoryId: 'beta-cat' })).status, 200)
    assert.equal((await fn('put', { ...put, unit: 2 ** 60 })).status, 422)
    assert.deepEqual((await fn('put', put)).body.value, { changes: 1, inserted: true })
    assert.deepEqual((await fn('put', { ...put, id: 'duplicate-unit' })).body.value, {
      changes: 0,
      inserted: false,
    })
    assert.equal((await fn('put', { ...put, id: 'B', unit: 2, cost: null })).status, 200)
    assert.equal((await fn('put', { ...put, id: 'C', categoryId: 'beta-cat' }, beta)).status, 200)

    const row = (await fn('list', { offset: 0, min: put.cost }, reader)).body.value[0]
    assert.equal(row.id, 'A')
    assert.equal(row.cost, put.cost + '0'.repeat(28))
    assert.equal(row.weight, put.weight)
    assert.equal(row.enabled, true)
    assert.equal(row.unit, 1)
    assert.deepEqual(row.details, put.details)
    assert.equal(row.day, '2028-02-29')
    assert.equal(row.at, '2028-02-29T01:01:02.003Z')
    assert.equal(row.category.id, 'alpha-cat')
    assert.equal((await fn('list', { offset: 1 })).body.value[0].id, 'B')
    assert.equal((await fn('list', { offset: 0 }, beta)).body.value[0].id, 'C')
    assert.deepEqual((await fn('rename', { id: 'C', label: 'Cross tenant' })).body.value, [])
    assert.equal((await fn('rename', { id: 'A', label: 'Edited' })).body.value[0].label, 'Edited')

    const issue = await fn('issue', { id: 'A' })
    assert.equal(issue.status, 200)
    assert.equal(issue.body.value, 1)
    const betaIssue = await fn('issue', { id: 'C' }, beta)
    assert.equal(betaIssue.status, 200)
    assert.equal(betaIssue.body.value, 1)

    const failed = await fn('fail', { id: 'A' })
    assert.equal(failed.status, 400)
    assert.match(JSON.stringify(failed.body), /the item could not be issued/)
    const afterFail = (await fn('list', { offset: 0 })).body.value[0]
    assert.equal(afterFail.label, 'Issued')
    assert.equal(afterFail.enabled, false)
    assert.equal(afterFail.note, null)

    const alphaScope = { company: 'alpha' }
    assert.equal(await peekSequenceNumber(adapter, 'inventory.number', { scope: alphaScope }), 2)
    assert.equal(
      await nextSequenceNumber(adapter, 'inventory.number', { scope: alphaScope, dryRun: true }),
      2,
    )
    assert.equal((await fn('issue', { id: 'A' })).body.value, 2)

    const concurrency = await Promise.all(
      Array.from({ length: 20 }, () =>
        nextSequenceNumber(adapter, 'inventory.concurrent', { scope: alphaScope }),
      ),
    )
    assert.deepEqual(
      concurrency.sort((a, b) => a - b),
      Array.from({ length: 20 }, (_, i) => i + 1),
    )
    const sameTransaction = await adapter.tx((tx) =>
      Promise.all(
        Array.from({ length: 4 }, () =>
          nextSequenceNumber(tx, 'inventory.concurrent', { scope: alphaScope }),
        ),
      ),
    )
    assert.deepEqual(
      sameTransaction.sort((a, b) => a - b),
      [21, 22, 23, 24],
    )
    assert.equal(
      await nextSequenceNumber(adapter, 'inventory.shared', { scope: alphaScope, shared: true, start: 100 }),
      100,
    )
    assert.equal(await nextSequenceNumber(adapter, 'inventory.shared', { scope: { company: '-' } }), 1)
    assert.equal(
      await nextSequenceNumber(adapter, 'inventory.shared', { scope: { company: 'beta' }, shared: true }),
      101,
    )
    assert.equal(
      await nextSequenceNumber(adapter, 'inventory.limited', {
        scope: alphaScope,
        start: Number.MAX_SAFE_INTEGER,
      }),
      Number.MAX_SAFE_INTEGER,
    )
    await assert.rejects(
      nextSequenceNumber(adapter, 'inventory.limited', { scope: alphaScope }),
      /positive safe integer/,
    )

    assert.ok((await adapter.introspect()).ket_session)
    assert.deepEqual((await migrationArtifactStatus(adapter, chain)).pending, [])
    assert.equal((await fn('remove', { id: 'A' })).status, 200)
    assert.equal((await fn('list', { offset: 0 })).body.value[0].id, 'B')
  } finally {
    await server?.close()
    await adapter.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
