import { KetError } from '../kernel/errors.ts'
import type { Adapter, FieldBase, Row } from '../types.ts'
import { migrationOperations } from './migrate.ts'
import type { Schema, Table } from './migrate.ts'
import { mysqlCollation, mysqlColumnBase, mysqlColumnBases, mysqlDialect } from './mysql-dialect.ts'

const q = mysqlDialect.quoteIdent
const ddlOptions = `ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=${mysqlCollation}`

export function mysqlMigrationError(message: string): never {
  throw new KetError({ code: 'E_MYSQL_MIGRATION', message })
}

export function rejectMysql(adapter: Adapter, operation: string): void {
  if (adapter.name === 'mysql') mysqlMigrationError(`${operation} is not supported on MySQL 8.4`)
}

const keyBytes: Readonly<Partial<Record<FieldBase, number>>> = {
  id: 764,
  ref: 764,
  int: 8,
  float: 8,
  decimal: 30,
  bool: 1,
  date: 3,
  datetime: 7,
}

function checkNames<I>(names: I[], physical: (name: I) => string): void {
  const seen = new Set<string>()
  for (const name of names) {
    const held = physical(name)
    q(held)
    const folded = held.toLowerCase()
    if (seen.has(folded)) mysqlMigrationError(`case-insensitive MySQL identifier collision for ${held}`)
    seen.add(folded)
  }
}

function checkTable(name: string, table: Table): void {
  checkNames(Object.keys(table.columns), (field) => field)
  checkNames(Object.keys(table.indexes), (index) => `${name}__${index}`)
  const ids = Object.values(table.columns).filter((column) => column.base === 'id')
  if (ids.length !== 1 || ids[0]?.optional)
    mysqlMigrationError(`${name} requires exactly one required id primary key on MySQL`)

  const bases = mysqlColumnBases(table)
  for (const [key, index] of Object.entries(table.indexes)) {
    let bytes = 0
    for (const field of index.fields) {
      const base = bases[field]
      const size = base && keyBytes[base]
      if (!size)
        mysqlMigrationError(
          `${name}.${key} indexes unsupported field ${field}${base ? ` (${base})` : ''}; MySQL does not support KetJS indexes over JSON`,
        )
      bytes += size
    }
    if (bytes > 3072 || index.fields.length > 16)
      mysqlMigrationError(`${name}.${key} exceeds MySQL InnoDB's index key limit`)
  }
}

/** Both writer and reader derive the identical closed set of model DDL. */
export function renderMysqlMigration(before: Schema, after: Schema): string[] {
  checkNames(Object.keys(after.tables), (name) => name)
  for (const [name, table] of Object.entries(after.tables)) checkTable(name, table)
  for (const [name, table] of Object.entries(after.tables)) {
    const previous = before.tables[name]
    if (!previous) continue
    const held = mysqlColumnBases(previous)
    for (const [field, base] of Object.entries(mysqlColumnBases(table))) {
      const was = held[field]
      if (was && was !== base && previous.columns[field]?.base === table.columns[field]?.base)
        mysqlMigrationError(
          `${name}.${field} is stored as ${mysqlDialect.columnSql({ base: was }).split(' ')[0]} and would need ${mysqlDialect.columnSql({ base }).split(' ')[0]} to ${base === 'ref' ? 'join' : 'leave'} an index; MySQL artifacts are additive-only, so index a new optional text field instead`,
        )
    }
  }
  const ops = migrationOperations(before, after)
  if (!ops.length) mysqlMigrationError('a MySQL artifact must change the physical model schema')
  return ops.map((op) => {
    const table = after.tables[op.table]
    const bases = table ? mysqlColumnBases(table) : {}
    switch (op.op) {
      case 'CREATE_TABLE': {
        const columns = Object.entries(op.columns).map(
          ([name, column]) =>
            `${q(name)} ${mysqlDialect.columnSql({ base: bases[name]! })}${column.optional || column.base === 'id' ? '' : ' NOT NULL'}`,
        )
        return `CREATE TABLE ${q(op.table)} (\n  ${columns.join(',\n  ')}\n) ${ddlOptions}`
      }
      case 'ADD_COLUMN':
        if (!op.def.optional)
          mysqlMigrationError(
            `${op.table}.${op.column} is required; MySQL artifacts support only optional column additions`,
          )
        return `ALTER TABLE ${q(op.table)} ADD COLUMN ${q(op.column)} ${mysqlDialect.columnSql({ base: bases[op.column]! })}`
      case 'CREATE_INDEX':
        return `CREATE ${op.def.unique ? 'UNIQUE ' : ''}INDEX ${q(`${op.table}__${op.name}`)} ON ${q(op.table)} (${op.def.fields.map(q).join(', ')})`
      default:
        return mysqlMigrationError(
          `${op.op} on ${op.table} is not supported by additive-only MySQL artifacts`,
        )
    }
  })
}

const SESSION_TABLE = 'ket_session'
const SEQUENCE_TABLE = 'ket_sequence'
export const mysqlSequenceKeyBytes = 3072
const sequenceKeyType = `VARBINARY(${mysqlSequenceKeyBytes})`

/** A single atomic InnoDB CREATE with all session indexes; never changes existing tables. */
export const mysqlSessionDdl = `CREATE TABLE IF NOT EXISTS ${SESSION_TABLE} (
  id VARCHAR(191) PRIMARY KEY,
  tenant VARCHAR(191),
  user_id VARCHAR(191) NOT NULL,
  companies TEXT NOT NULL,
  company VARCHAR(191),
  branch VARCHAR(191),
  branches TEXT,
  security_version BIGINT NOT NULL,
  revision BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  INDEX ket_session_user (user_id),
  INDEX ket_session_expiry (expires_at)
) ${ddlOptions}`

type Catalog = {
  tables: Map<string, Row>
  columns: Map<string, Row[]>
  indexes: Map<string, Row[]>
  constraints: Map<string, Row[]>
  triggers: Map<string, Row[]>
  partitioned: Set<string>
}

function grouped(rows: Row[]): Map<string, Row[]> {
  const map = new Map<string, Row[]>()
  for (const row of rows) {
    const table = String(row.tableName)
    const list = map.get(table) ?? []
    list.push(row)
    map.set(table, list)
  }
  return map
}

async function requireMysqlCatalogVisibility(tx: Adapter): Promise<void> {
  const [identity] = await tx.all('SELECT CURRENT_USER() AS account')
  const account = String(identity?.account ?? '')
  const separator = account.lastIndexOf('@')
  if (separator > 0) {
    const grantee = `'${account.slice(0, separator)}'@'${account.slice(separator + 1)}'`
    // TRIGGERS silently hides rows without TRIGGER on the table. A direct
    // database-wide grant covers even tables missing from the model manifest.
    const grants = await tx.all(
      `SELECT TABLE_SCHEMA AS scope, PRIVILEGE_TYPE AS privilege
       FROM information_schema.SCHEMA_PRIVILEGES
       WHERE CAST(GRANTEE AS BINARY) = CAST(? AS BINARY)
         AND IF(@@GLOBAL.partial_revokes,
           CAST(DATABASE() AS BINARY) = CAST(TABLE_SCHEMA AS BINARY),
           CAST(DATABASE() AS BINARY) LIKE CAST(TABLE_SCHEMA AS BINARY))
       UNION ALL
       SELECT NULL AS scope, PRIVILEGE_TYPE AS privilege
       FROM information_schema.USER_PRIVILEGES
       WHERE CAST(GRANTEE AS BINARY) = CAST(? AS BINARY)
         AND PRIVILEGE_TYPE = 'TRIGGER' AND @@GLOBAL.partial_revokes = 0`,
      [grantee, grantee],
    )
    const triggerScopes = new Set(
      grants.filter((grant) => grant.privilege === 'TRIGGER').map((grant) => grant.scope),
    )
    // Overlapping database grant patterns can shadow one another, so every
    // matching scope must cover TRIGGER unless a global grant proves visibility.
    if (triggerScopes.has(null) || (grants.length && grants.every((grant) => triggerScopes.has(grant.scope))))
      return
  }
  mysqlMigrationError('MySQL catalog verification requires a direct database-wide TRIGGER grant')
}

export async function readMysqlCatalog(tx: Adapter): Promise<Catalog> {
  await requireMysqlCatalogVisibility(tx)
  const relations = await tx.all(
    `SELECT TABLE_NAME AS tableName, TABLE_TYPE AS kind, ENGINE AS engine,
      TABLE_COLLATION AS collation, ROW_FORMAT AS rowFormat
      FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()`,
  )
  const columns = await tx.all(
    `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, COLUMN_TYPE AS type,
      IS_NULLABLE AS nullable, COLLATION_NAME AS collation, COLUMN_DEFAULT AS defaultValue, EXTRA AS extra,
      GENERATION_EXPRESSION AS generation
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`,
  )
  const indexes = await tx.all(
    `SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, COLUMN_NAME AS field,
      NON_UNIQUE AS nonUnique, COLLATION AS direction, SUB_PART AS prefix,
      IS_VISIBLE AS visible, INDEX_TYPE AS kind, EXPRESSION AS expression
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
  )
  const constraints = await tx.all(
    `SELECT TABLE_NAME AS tableName, CONSTRAINT_NAME AS name, CONSTRAINT_TYPE AS kind
      FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE()`,
  )
  const triggers = await tx.all(
    `SELECT EVENT_OBJECT_TABLE AS tableName, TRIGGER_NAME AS name
      FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()`,
  )
  const partitions = await tx.all(
    `SELECT DISTINCT TABLE_NAME AS tableName FROM information_schema.PARTITIONS
      WHERE TABLE_SCHEMA = DATABASE() AND PARTITION_NAME IS NOT NULL`,
  )
  return {
    tables: new Map(relations.map((row) => [String(row.tableName), row])),
    columns: grouped(columns),
    indexes: grouped(indexes),
    constraints: grouped(constraints),
    triggers: grouped(triggers),
    partitioned: new Set(partitions.map((row) => String(row.tableName))),
  }
}

// information_schema returns a generated column's expression re-rendered with
// quoted identifiers, charset introducers and extra parentheses; compare the tokens.
function generationText(expression: unknown): string {
  return String(expression ?? '')
    .replace(/_utf8mb4\\?'/g, "'")
    .replace(/[\s`()\\]/g, '')
    .toLowerCase()
}

function compareTable(
  catalog: Catalog,
  name: string,
  columns: ReadonlyArray<{
    name: string
    base: FieldBase
    by?: string
    optional: boolean
    physical?: { type: string; collation: string | null }
    /** A STORED generated column and the expression it must compute. */
    generated?: string
  }>,
  indexes: ReadonlyArray<{ name: string; fields: string[]; unique: boolean }>,
): string[] {
  const relation = catalog.tables.get(name)
  if (!relation) return [`table ${name} is missing`]
  if (catalog.partitioned.has(name)) return [`table ${name} uses unsupported partitioning`]
  if (
    relation.kind !== 'BASE TABLE' ||
    relation.engine !== 'InnoDB' ||
    relation.collation !== mysqlCollation ||
    (relation.rowFormat !== 'Dynamic' && relation.rowFormat !== 'Compressed')
  )
    return [
      `table ${name} must be a regular InnoDB table with ${mysqlCollation} and the large index key format`,
    ]

  const issues: string[] = []
  const held = new Map((catalog.columns.get(name) ?? []).map((column) => [String(column.name), column]))
  for (const column of columns) {
    const actual = held.get(column.name)
    const path = `${name}.${column.name}`
    if (!actual) {
      issues.push(`column ${path} is missing`)
      continue
    }
    held.delete(column.name)
    const { type, collation } = column.physical ?? {
      type: mysqlDialect
        .columnSql({ base: mysqlColumnBase(column) })
        .split(' CHARACTER SET ')[0]!
        .toLowerCase(),
      collation:
        column.base === 'id' || column.base === 'ref' || column.base === 'text' ? mysqlCollation : null,
    }
    if (
      actual.type !== type ||
      actual.collation !== collation ||
      actual.nullable !== (column.optional ? 'YES' : 'NO') ||
      actual.extra !== (column.generated === undefined ? '' : 'STORED GENERATED') ||
      (column.generated !== undefined &&
        generationText(actual.generation) !== generationText(column.generated)) ||
      actual.defaultValue !== null
    )
      issues.push(`column ${path} has unexpected type, collation, nullability, default or generation`)
  }
  for (const column of held.keys()) issues.push(`unexpected column ${name}.${column}`)

  const heldIndexes = new Map<string, Row[]>()
  for (const row of catalog.indexes.get(name) ?? []) {
    const key = String(row.name)
    const rows = heldIndexes.get(key) ?? []
    rows.push(row)
    heldIndexes.set(key, rows)
  }
  for (const index of indexes) {
    const rows = heldIndexes.get(index.name)
    heldIndexes.delete(index.name)
    if (
      !rows ||
      rows.length !== index.fields.length ||
      rows.some(
        (row, i) =>
          row.field !== index.fields[i] ||
          Number(row.nonUnique) !== (index.unique ? 0 : 1) ||
          row.direction !== 'A' ||
          row.prefix !== null ||
          row.visible !== 'YES' ||
          row.kind !== 'BTREE' ||
          row.expression !== null,
      )
    )
      issues.push(
        `index ${name}.${index.name} is missing or has unexpected keys, order, uniqueness or access method`,
      )
  }
  for (const index of heldIndexes.keys()) issues.push(`unexpected index ${name}.${index}`)
  for (const constraint of catalog.constraints.get(name) ?? [])
    if (constraint.kind !== 'PRIMARY KEY' && constraint.kind !== 'UNIQUE')
      issues.push(`unsupported constraint ${name}.${constraint.name} (${constraint.kind})`)
  for (const trigger of catalog.triggers.get(name) ?? [])
    issues.push(`unexpected trigger ${name}.${trigger.name}`)
  return issues
}

function sessionIssues(catalog: Catalog): string[] {
  const required: Array<[string, FieldBase]> = [
    ['id', 'id'],
    ['user_id', 'ref'],
    ['companies', 'text'],
    ['security_version', 'int'],
    ['revision', 'int'],
    ['created_at', 'int'],
    ['expires_at', 'int'],
  ]
  const optional: Array<[string, FieldBase]> = [
    ['tenant', 'ref'],
    ['company', 'ref'],
    ['branch', 'ref'],
    ['branches', 'text'],
  ]
  return compareTable(
    catalog,
    SESSION_TABLE,
    [
      ...required.map(([name, base]) => ({ name, base, optional: false })),
      ...optional.map(([name, base]) => ({ name, base, optional: true })),
    ],
    [
      { name: 'PRIMARY', fields: ['id'], unique: true },
      { name: 'ket_session_user', fields: ['user_id'], unique: false },
      { name: 'ket_session_expiry', fields: ['expires_at'], unique: false },
    ],
  )
}

export async function prepareMysqlSessions(adapter: Adapter): Promise<void> {
  await adapter.exec(mysqlSessionDdl)
  const issues = await adapter.tx(async (tx) => sessionIssues(await readMysqlCatalog(tx)))
  if (issues.length) mysqlMigrationError(`MySQL session schema drift:\n  - ${issues.join('\n  - ')}`)
}

type SystemTable = {
  table: string
  label: string
  hint: string
  ddl: string
  /** The first column is the primary key. */
  columns: ReadonlyArray<{
    name: string
    type: string
    text?: boolean
    optional?: boolean
    /** A STORED generated column computing this expression. */
    generated?: string
  }>
  /** Secondary indexes, created with the table. */
  indexes?: ReadonlyArray<{ name: string; fields: string[]; unique: boolean }>
  prepared: WeakSet<object>
}

const rootHint = (call: string) =>
  `boot the deployment or call ${call} on the root adapter before starting a transaction`

const systemTable = (o: Omit<SystemTable, 'ddl' | 'prepared'>): SystemTable => ({
  ...o,
  ddl: `CREATE TABLE IF NOT EXISTS ${o.table} (\n  ${[
    ...o.columns.map(
      (column, i) =>
        `${q(column.name)} ${column.type.toUpperCase()}${
          column.generated === undefined ? '' : ` GENERATED ALWAYS AS (${column.generated}) STORED`
        }${i === 0 ? ' PRIMARY KEY' : column.optional ? '' : ' NOT NULL'}`,
    ),
    ...(o.indexes ?? []).map(
      (index) => `${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} (${index.fields.map(q).join(', ')})`,
    ),
  ].join(',\n  ')}\n) ${ddlOptions}`,
  prepared: new WeakSet(),
})

const mysqlSequences = systemTable({
  table: SEQUENCE_TABLE,
  label: 'sequence',
  hint: 'call peekSequenceNumber on the root adapter before starting a transaction',
  columns: [
    { name: 'id', type: sequenceKeyType.toLowerCase() },
    { name: 'next', type: 'bigint' },
  ],
})

/** Idempotency receipts; the key compares byte for byte. */
const mysqlIdempotency = systemTable({
  table: 'ket_idem',
  label: 'idempotency',
  hint: rootHint('createIdempotency'),
  columns: [
    { name: 'key', type: 'varchar(191)', text: true },
    { name: 'fn', type: 'text', text: true },
    { name: 'state', type: 'varchar(16)', text: true },
    { name: 'result', type: 'longtext', text: true, optional: true },
    { name: 'digest', type: 'text', text: true, optional: true },
    { name: 'created_at', type: 'datetime(3)' },
  ],
})

/** Fixed-window counters keyed by a hash of action and caller. */
const mysqlRateLimits = systemTable({
  table: 'ket_rate',
  label: 'rate limit',
  hint: rootHint('claimRateSlot'),
  columns: [
    { name: 'id', type: 'varchar(191)', text: true },
    { name: 'action', type: 'text', text: true },
    { name: 'window_start', type: 'datetime(3)' },
    { name: 'count', type: 'bigint' },
  ],
})

const ACTIVE_JOB_STATES = `'available', 'scheduled', 'executing', 'retryable'`
const READY_JOB_STATES = `'available', 'scheduled', 'retryable'`
/** InnoDB keys hold 3,072 bytes; a unique key shares one with job and company. */
export const mysqlJobUniqueKeyChars = 255

/** The durable queue. Timestamps are DATETIME(3) UTC. */
const mysqlJobs = systemTable({
  table: 'ket_job',
  label: 'job',
  hint: rootHint('createQueue'),
  columns: [
    { name: 'id', type: 'varchar(191)', text: true },
    { name: 'job', type: 'varchar(191)', text: true },
    { name: 'queue', type: 'varchar(191)', text: true },
    { name: 'args', type: 'mediumtext', text: true },
    { name: 'state', type: 'varchar(16)', text: true },
    { name: 'priority', type: 'int' },
    { name: 'attempt', type: 'int' },
    { name: 'max_attempts', type: 'int' },
    { name: 'scheduled_at', type: 'datetime(3)' },
    { name: 'attempted_at', type: 'datetime(3)', optional: true },
    { name: 'completed_at', type: 'datetime(3)', optional: true },
    { name: 'worker_id', type: 'varchar(191)', text: true, optional: true },
    { name: 'lease_until', type: 'datetime(3)', optional: true },
    { name: 'actor', type: 'text', text: true, optional: true },
    { name: 'traceparent', type: 'text', text: true, optional: true },
    { name: 'company_id', type: 'varchar(191)', text: true, optional: true },
    { name: 'companies', type: 'text', text: true, optional: true },
    { name: 'branch', type: 'varchar(191)', text: true, optional: true },
    { name: 'branches', type: 'text', text: true, optional: true },
    { name: 'unique_key', type: `varchar(${mysqlJobUniqueKeyChars})`, text: true, optional: true },
    { name: 'errors', type: 'mediumtext', text: true },
    { name: 'inserted_at', type: 'datetime(3)' },
    { name: 'updated_at', type: 'datetime(3)' },
    // MySQL has no partial indexes. A NULL key part never conflicts, so these
    // columns are NULL outside the states PostgreSQL's partial indexes cover.
    {
      name: 'fetch_ready',
      type: 'tinyint',
      optional: true,
      generated: `IF(state IN (${READY_JOB_STATES}), 1, NULL)`,
    },
    {
      name: 'unique_scope',
      type: 'varchar(191)',
      text: true,
      optional: true,
      generated: `IF(unique_key IS NOT NULL AND state IN (${ACTIVE_JOB_STATES}), COALESCE(company_id, ''), NULL)`,
    },
  ],
  indexes: [
    {
      name: 'ket_job_fetch_active',
      fields: ['queue', 'fetch_ready', 'priority', 'scheduled_at', 'id'],
      unique: false,
    },
    { name: 'ket_job_rescue', fields: ['state', 'lease_until'], unique: false },
    { name: 'ket_job_unique_company', fields: ['job', 'unique_key', 'unique_scope'], unique: true },
  ],
})

/** The last tick claimed per scheduled job. */
const mysqlSchedules = systemTable({
  table: 'ket_schedule',
  label: 'schedule',
  hint: 'claim schedules on the root adapter',
  columns: [
    { name: 'job', type: 'varchar(191)', text: true },
    { name: 'last_tick', type: 'varchar(64)', text: true },
    { name: 'updated_at', type: 'datetime(3)' },
  ],
})

const mysqlSystemTables = [mysqlSequences, mysqlIdempotency, mysqlRateLimits, mysqlJobs, mysqlSchedules]

function systemIssues(catalog: Catalog, spec: SystemTable): string[] {
  return compareTable(
    catalog,
    spec.table,
    spec.columns.map((column) => ({
      name: column.name,
      base: 'ref',
      optional: column.optional === true,
      physical: { type: column.type, collation: column.text ? mysqlCollation : null },
      ...(column.generated === undefined ? {} : { generated: column.generated }),
    })),
    [{ name: 'PRIMARY', fields: [spec.columns[0]!.name], unique: true }, ...(spec.indexes ?? [])],
  )
}

function requireSystemTable(adapter: Adapter, spec: SystemTable): boolean {
  if (spec.prepared.has(adapter.databaseIdentity ?? adapter)) return true
  // Prepare on the root because MySQL DDL would commit the caller's transaction.
  if (adapter.transaction)
    mysqlMigrationError(`MySQL ${spec.label} table has not been prepared for this adapter; ${spec.hint}`)
  return false
}

async function prepareSystemTable(adapter: Adapter, spec: SystemTable): Promise<void> {
  if (requireSystemTable(adapter, spec)) return
  const inspect = () => adapter.tx(readMysqlCatalog)
  let catalog = await inspect()
  if (!catalog.tables.has(spec.table)) {
    await adapter.exec(spec.ddl)
    catalog = await inspect()
  }
  const issues = systemIssues(catalog, spec)
  if (issues.length) mysqlMigrationError(`MySQL ${spec.label} schema drift:\n  - ${issues.join('\n  - ')}`)
  spec.prepared.add(adapter.databaseIdentity ?? adapter)
}

export const prepareMysqlSequences = (adapter: Adapter): Promise<void> =>
  prepareSystemTable(adapter, mysqlSequences)
export const prepareMysqlIdempotency = (adapter: Adapter): Promise<void> =>
  prepareSystemTable(adapter, mysqlIdempotency)
export const prepareMysqlRateLimits = (adapter: Adapter): Promise<void> =>
  prepareSystemTable(adapter, mysqlRateLimits)
/** ket_job for the durable queue; refused inside a transaction until prepared. */
export const prepareMysqlJobs = (adapter: Adapter): Promise<void> => prepareSystemTable(adapter, mysqlJobs)
/** ket_schedule for durable schedule claims. */
export const prepareMysqlSchedules = (adapter: Adapter): Promise<void> =>
  prepareSystemTable(adapter, mysqlSchedules)

/** Refuse an unprepared idempotency table before any statement touches it. */
export function requireMysqlIdempotency(adapter: Adapter): void {
  if (!requireSystemTable(adapter, mysqlIdempotency))
    mysqlMigrationError(
      `MySQL idempotency table has not been prepared for this adapter; ${mysqlIdempotency.hint}`,
    )
}

/**
 * Each table is a standalone atomic CREATE outside any transaction, run at boot.
 * The queue and schedule tables are created only for a deployment that uses them;
 * status accepts every framework table whether or not it exists.
 */
export async function prepareMysqlSystemTables(
  adapter: Adapter,
  use: { jobs?: boolean; schedules?: boolean } = {},
): Promise<void> {
  for (const spec of [mysqlSequences, mysqlIdempotency, mysqlRateLimits])
    await prepareSystemTable(adapter, spec)
  if (use.jobs) await prepareSystemTable(adapter, mysqlJobs)
  if (use.schedules) await prepareSystemTable(adapter, mysqlSchedules)
}

export function mysqlCatalogIssues(catalog: Catalog, expected: Schema): string[] {
  const issues: string[] = []
  for (const name of catalog.tables.keys()) {
    const system = mysqlSystemTables.find((spec) => spec.table === name)
    if (name === SESSION_TABLE) issues.push(...sessionIssues(catalog))
    else if (system) issues.push(...systemIssues(catalog, system))
    else if (!Object.hasOwn(expected.tables, name)) issues.push(`unexpected database object ${name}`)
  }
  for (const [name, table] of Object.entries(expected.tables)) {
    const bases = mysqlColumnBases(table)
    const columns = Object.entries(table.columns).map(([name, column]) => ({
      name,
      ...column,
      base: bases[name]!,
    }))
    issues.push(
      ...compareTable(catalog, name, columns, [
        {
          name: 'PRIMARY',
          fields: columns.filter((column) => column.base === 'id').map((column) => column.name),
          unique: true,
        },
        ...Object.entries(table.indexes).map(([index, { fields, unique }]) => ({
          name: `${name}__${index}`,
          fields,
          unique,
        })),
      ]),
    )
  }
  return issues
}
