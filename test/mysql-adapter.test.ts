import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  compose,
  defineModule,
  eq,
  ilike,
  likeLiteral,
  mysqlDialect,
  Query,
  renderSql,
  table,
} from '@faifoapp/ketjs'
import { mysqlAdapter } from '@faifoapp/ketjs-mysql'
import { isSupportedMysqlVersion } from '../packages/ketjs-mysql/src/mysql.ts'
import type { Adapter } from '@faifoapp/ketjs'
import { claimRateSlot, createIdempotency } from '@faifoapp/ketjs'
import { mysqlStoreValue } from '../packages/ketjs/src/data/mysql-dialect.ts'

test('MySQL adapter declares its dialect and fails explicitly before opening', async () => {
  const adapter = mysqlAdapter('postgres://app:synthetic@localhost/app')
  assert.equal(adapter.name, 'mysql')
  assert.equal(adapter.databaseIdentity, undefined)
  await assert.rejects(adapter.all('SELECT 1'), /not open/)
  await assert.rejects(
    adapter.open(),
    (error: Error) => /mysql:\/\//.test(error.message) && !error.message.includes('synthetic'),
  )
  await adapter.close()
})

test('MySQL quoting and scalar mapping preserve exact values and reject loss', () => {
  assert.equal(mysqlDialect.quoteIdent('order`items'), '`order``items`')
  assert.throws(() => mysqlDialect.quoteIdent('a'.repeat(65)), /invalid MySQL identifier/)
  assert.throws(() => mysqlDialect.quoteIdent('column\0name'), /invalid MySQL identifier/)
  assert.match(mysqlDialect.columnSql({ base: 'id' }), /^VARCHAR\(191\).*utf8mb4_0900_bin PRIMARY KEY$/)
  assert.match(mysqlDialect.columnSql({ base: 'ref' }), /^VARCHAR\(191\).*utf8mb4_0900_bin$/)
  assert.equal(mysqlDialect.columnSql({ base: 'json' }), 'JSON')
  assert.equal(mysqlStoreValue('ref', '🗂'.repeat(191), 'ref'), '🗂'.repeat(191))
  assert.throws(() => mysqlStoreValue('id', 'x'.repeat(192), 'id'), /191 characters/)
  assert.throws(() => mysqlStoreValue('text', '\ud800', 'label'), /well-formed/)
  assert.throws(() => mysqlStoreValue('text', '🗂'.repeat(16_384), 'label'), /65,535/)
  assert.equal(mysqlStoreValue('int', Number.MAX_SAFE_INTEGER, 'units'), Number.MAX_SAFE_INTEGER)
  assert.throws(() => mysqlStoreValue('int', Number.MAX_SAFE_INTEGER + 1, 'units'), /safe integer/)
  assert.equal(
    mysqlStoreValue('decimal', '12345678901234567890.01234567890123456789', 'money'),
    '12345678901234567890.01234567890123456789',
  )
  assert.throws(() => mysqlStoreValue('decimal', '9'.repeat(36), 'money'), /without rounding/)
  assert.throws(() => mysqlStoreValue('decimal', '0.' + '1'.repeat(31), 'money'), /without rounding/)
  assert.equal(mysqlStoreValue('bool', false, 'active'), false)
  assert.equal(mysqlStoreValue('json', 'literal', 'metadata'), '"literal"')
  assert.throws(() => mysqlStoreValue('json', { quantity: Infinity }, 'metadata'), /losslessly/)
  assert.equal(mysqlStoreValue('json', null, 'metadata'), null)
  assert.equal(mysqlStoreValue('date', '2028-02-29', 'day'), '2028-02-29')
  assert.throws(() => mysqlStoreValue('date', '0999-12-31', 'day'), /1000-01-01/)
  assert.equal(mysqlStoreValue('datetime', '2028-02-29T08:01:02.003+07:00', 'at'), '2028-02-29 01:01:02.003')
})

test('MySQL refuses idempotency and rate limit tables in an unprepared transaction before any SQL', async () => {
  const touched: string[] = []
  const unprepared = {
    ...mysqlDialect,
    name: 'mysql',
    transaction: true,
    databaseIdentity: {},
    exec: async (sql: string) => {
      touched.push(sql)
    },
    all: async (sql: string) => {
      touched.push(sql)
      return []
    },
    run: async (sql: string) => {
      touched.push(sql)
      return { changes: 0 }
    },
  } as unknown as Adapter
  await assert.rejects(createIdempotency(unprepared), {
    code: 'E_MYSQL_MIGRATION',
    message: /MySQL idempotency table has not been prepared.*createIdempotency on the root adapter/,
  })
  await assert.rejects(claimRateSlot(unprepared, { action: 'login', key: 'u', limit: 5, windowMs: 60_000 }), {
    code: 'E_MYSQL_MIGRATION',
    message: /MySQL rate limit table has not been prepared.*claimRateSlot on the root adapter/,
  })
  assert.deepEqual(touched, [])
})

test('MySQL rejects the public legacy SQL renderer in favor of artifacts', () => {
  assert.throws(
    () =>
      renderSql(
        [{ op: 'DROP_INDEX', table: 'inventory_item', name: 'unit', destructive: true }],
        mysqlAdapter(),
      ),
    /renderSql is not supported on MySQL;.*ket migrate generate --dialect mysql/,
  )
})

const model = 'sample.Item'
const manifest = compose([
  defineModule({
    name: 'sample',
    models: { Item: { scope: 'shared', fields: { id: 'id', amount: 'decimal?', label: 'text' } } },
  }),
])
const { amount, label } = table(manifest, model)

test('MySQL query binds exact decimal, preserves null ordering and has explicit paging', () => {
  const query = new Query({
    kind: 'select',
    model,
    condition: eq(amount, '9007199254740994.01'),
    order: [{ col: amount, dir: 'asc' }],
    limitN: 2,
    offsetN: 1,
  })
  assert.deepEqual(query.toSQL('mysql'), {
    text: 'SELECT `sample_item`.* FROM `sample_item` WHERE `sample_item`.`amount` = CAST(? AS DECIMAL(65,30)) ORDER BY (`sample_item`.`amount` IS NULL) ASC, `sample_item`.`amount` ASC LIMIT 2 OFFSET 1',
    params: ['9007199254740994.01'],
    touches: [model],
  })
  assert.match(query.toSQL('sqlite').text, /ket_decimal_cmp/)
  assert.match(query.toSQL('postgres').text, / = \$1/)
  assert.throws(() => query.limit(Infinity).toSQL('mysql'), /safe integers/)
  assert.throws(() => new Query({ kind: 'group', model }).toSQL('mysql'), /not supported/)
})

test('MySQL opens the 8.4 and 9.7 LTS lines and refuses every other server', () => {
  for (const version of ['8.4.0', '8.4.13', '9.7.4', '9.7.4-commercial'])
    assert.equal(isSupportedMysqlVersion(version), true, version)
  for (const version of ['', '8.0.44', '8.40.1', '9.6.0', '9.70.1', '10.11.2-MariaDB', '8.4.2-MariaDB'])
    assert.equal(isSupportedMysqlVersion(version), false, version)
})

const liveUrl = process.env.KET_TEST_MYSQL

test('MySQL binds real values, reserves transactions and preserves connection state', {
  skip: !liveUrl,
}, async () => {
  assert.ok(liveUrl)
  const caPath = process.env.KET_TEST_MYSQL_CA
  const adapter = mysqlAdapter(liveUrl, {
    max: 1,
    ...(caPath ? { tls: { ca: readFileSync(caPath, 'utf8') } } : {}),
  })
  const version = mysqlDialect.quoteIdent('version')
  await adapter.open()
  try {
    assert.match(
      String((await adapter.all(`SELECT VERSION() AS ${version}`))[0]?.version),
      /^(?:8\.4|9\.7)\./,
    )
    const identity = adapter.databaseIdentity
    assert.ok(identity)
    assert.deepEqual(Object.keys(identity), [])
    await adapter.exec(`CREATE TABLE sample_item (
      id VARCHAR(191) COLLATE utf8mb4_0900_bin PRIMARY KEY,
      label TEXT COLLATE utf8mb4_0900_bin NOT NULL,
      amount DECIMAL(65,30),
      big BIGINT,
      day DATE,
      stamp DATETIME(3),
      flag TINYINT(1),
      meta JSON
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`)
    const amountValue = '9007199254740994.01'
    const maliciousAsData = "A%_\\' ); --"
    await adapter.run('INSERT INTO sample_item VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      'Key',
      maliciousAsData,
      amountValue,
      9223372036854775807n,
      '2028-02-29',
      '2028-02-29 01:02:03.004',
      true,
      '{"a":"🗂"}',
    ])
    await adapter.run('INSERT INTO sample_item (id, label, amount) VALUES (?, ?, ?)', [
      'key ',
      'nullable',
      undefined,
    ])
    const query = new Query({
      kind: 'select',
      model,
      condition: ilike(label, `%${likeLiteral("a%_\\'")}%`, true),
      order: [{ col: amount, dir: 'asc' }],
      limitN: 2,
    }).toSQL('mysql')
    assert.deepEqual(await adapter.all(query.text, query.params), [
      {
        id: 'Key',
        label: maliciousAsData,
        amount: amountValue + '0'.repeat(28),
        big: '9223372036854775807',
        day: '2028-02-29',
        stamp: '2028-02-29T01:02:03.004Z',
        flag: 1,
        meta: { a: '🗂' },
      },
    ])
    assert.deepEqual(await adapter.all('SELECT amount FROM sample_item WHERE id = ?', ['key ']), [
      { amount: null },
    ])
    assert.deepEqual(await adapter.all('SELECT id FROM sample_item WHERE id = ?', ['key']), [])
    assert.equal((await adapter.introspect()).sample_item?.stamp, 'datetime(3)')

    let effects = 0
    let scoped: typeof adapter | undefined
    await assert.rejects(
      adapter.tx(async (tx) => {
        scoped = tx
        assert.equal(tx.databaseIdentity, identity)
        tx.afterCommit?.(() => effects++)
        await tx.run('INSERT INTO sample_item (id, label) VALUES (?, ?)', ['rollback', 'inserted'])
        await tx.run('UPDATE sample_item SET label = ? WHERE id = ?', ['changed', 'Key'])
        assert.deepEqual(await tx.all('SELECT id FROM sample_item WHERE id = ?', ['rollback']), [
          { id: 'rollback' },
        ])
        await tx.exec('CREATE TABLE must_not_exist (id INT)')
      }),
      /allow only SELECT, INSERT, UPDATE and DELETE/,
    )
    assert.equal(effects, 0)
    await assert.rejects(scoped!.all('SELECT 1'), /after its transaction ended/)
    assert.deepEqual(await adapter.all('SELECT id FROM sample_item WHERE id = ?', ['rollback']), [])
    assert.equal(
      (await adapter.all('SELECT label FROM sample_item WHERE id = ?', ['Key']))[0]?.label,
      maliciousAsData,
    )
    assert.equal((await adapter.introspect()).must_not_exist, undefined)
    await adapter.tx(async (tx) => {
      tx.afterCommit?.(() => effects++)
      await tx.run('INSERT INTO sample_item (id, label) VALUES (?, ?)', ['committed', 'retained'])
    })
    assert.equal(effects, 1)
    assert.deepEqual(await adapter.all('SELECT id FROM sample_item WHERE id = ?', ['committed']), [
      { id: 'committed' },
    ])
    await assert.rejects(adapter.exec('SELECT 1; SELECT 2'))
  } finally {
    await adapter.close()
  }
  assert.equal(adapter.databaseIdentity, undefined)
  await assert.rejects(adapter.all('SELECT 1'), /not open/)
})
