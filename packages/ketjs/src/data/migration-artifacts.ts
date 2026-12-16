import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sqlTypeOf } from '../kernel/types.ts'
import type { FieldBase } from '../types.ts'
import {
  ManualMigrationRequiredError,
  datastoreSchema,
  migrationOperations,
  planMigration,
  refuseDestructive,
  renderModelSql,
} from './migrate.ts'
import type { Schema } from './migrate.ts'
import { renderMysqlMigration } from './mysql-migrations.ts'

export type MigrationDialect = 'sqlite' | 'postgres' | 'mysql'
export type MigrationArtifactLocation = { directory: string; dialect: MigrationDialect }
export type MigrationTarget = { schema: Schema; deployments: Record<string, Schema> }
export const emptySchema: Schema = { version: 1, tables: {} }
const emptyTarget: MigrationTarget = { schema: emptySchema, deployments: {} }
export const migrationHistoryTable = 'ket_migration_history'
export const internalModelTables = new Set([
  'ket_migration',
  'ket_migration_deployment',
  migrationHistoryTable,
  'ket_job',
  // What an upgrade from the v1 queue keeps: its rows, and on PostgreSQL the
  // sequence of its serial id, which a table rename leaves under the old name.
  'ket_job_legacy',
  'ket_job_id_seq',
  'ket_schedule',
  'ket_rate',
  'ket_stream',
  'ket_session',
  'ket_sequence',
  'ket_idem',
])

const HEADER = '-- ketjs-migration-v1 '
const ID = /^[a-f0-9]{64}$/
const PG_TYPES: Record<FieldBase, string> = {
  id: 'TEXT PRIMARY KEY',
  text: 'TEXT',
  int: 'BIGINT',
  float: 'DOUBLE PRECISION',
  decimal: 'NUMERIC',
  bool: 'BOOLEAN',
  json: 'JSONB',
  date: 'DATE',
  datetime: 'TIMESTAMPTZ',
  ref: 'TEXT',
}
const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const ordered = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(ordered)
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )
    return Object.fromEntries(entries.map(([key, item]) => [key, ordered(item)]))
  }
  return value
}
const canonical = (value: unknown): string => JSON.stringify(ordered(value))
const fingerprint = (target: MigrationTarget) => hash(canonical(target))
export const invalidArtifact = (message: string): never => {
  throw new Error(`Migration artifact: ${message}`)
}

type ArtifactMetadata = {
  version: 1
  id: string
  parent: string | null
  datastore: string
  dialect: MigrationDialect
  source: string
  target: MigrationTarget
  kind: 'schema' | 'manual'
  destructive: boolean
  sqlChecksum: string
  statementBytes: number[]
}
export type MigrationArtifact = { metadata: ArtifactMetadata; statements: string[] }

const filename = (position: number, id: string) => `${String(position).padStart(6, '0')}-${id}.sql`
const validName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length > 0 &&
  !/[\0\r\n]/.test(name) &&
  !Object.hasOwn(Object.prototype, name)
const dict = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function checkTarget(target: MigrationTarget) {
  if (!dict(target) || !dict(target.deployments) || !Object.keys(target.deployments).length)
    invalidArtifact('target has no deployment ownership')
  for (const [deployment, schema] of Object.entries({ ...target.deployments, '(union)': target.schema })) {
    if (!validName(deployment) || !schema || schema.version !== 1 || !dict(schema.tables))
      invalidArtifact(`invalid schema for ${deployment}`)
    for (const [name, table] of Object.entries(schema.tables)) {
      if (
        !validName(name) ||
        internalModelTables.has(name.toLowerCase()) ||
        /^sqlite_/i.test(name) ||
        !table ||
        !validName(table.model) ||
        !validName(table.owner) ||
        !dict(table.columns) ||
        !dict(table.indexes)
      )
        invalidArtifact(`invalid or reserved model table ${name}`)
      for (const [field, column] of Object.entries(table.columns)) {
        if (
          !validName(field) ||
          !column ||
          !Object.hasOwn(PG_TYPES, column.base) ||
          typeof column.optional !== 'boolean' ||
          !validName(column.by) ||
          (column.target !== null && !validName(column.target)) ||
          column.sql !== sqlTypeOf({ base: column.base, optional: column.optional })
        )
          invalidArtifact(`invalid column ${name}.${field}`)
      }
      for (const [index, value] of Object.entries(table.indexes)) {
        if (
          !validName(index) ||
          !value ||
          !validName(value.by) ||
          typeof value.unique !== 'boolean' ||
          !Array.isArray(value.fields) ||
          !value.fields.length ||
          value.fields.some((field) => !Object.hasOwn(table.columns, field))
        )
          invalidArtifact(`invalid index ${name}.${index}`)
      }
    }
  }
  if (!isDeepStrictEqual(datastoreSchema(emptySchema, target.deployments), target.schema))
    invalidArtifact('target union does not match deployment ownership')
}

// This is a deliberately closed grammar for the generator's model DDL, not a
// general SQL parser. Identifiers are quoted, including embedded semicolons.
// Neither an editable byte range nor a matching digest can authorize COMMIT,
// PRAGMA, procedural code, ad hoc DML or an extra statement in a range.
const ident = '"(?:[^"\\x00\\r\\n]|"")+"'
const type =
  '(?:TEXT(?: PRIMARY KEY)?|INTEGER|REAL|BIGINT|DOUBLE PRECISION|NUMERIC|BOOLEAN|JSONB|DATE|TIMESTAMPTZ)'
const column = `${ident} ${type}(?: NOT NULL)?`
const createTable = new RegExp(`^CREATE TABLE (${ident}) \\(\\n  ${column}(?:,\\n  ${column})*\\n\\)$`)
const createIndex = new RegExp(
  `^CREATE (?:UNIQUE )?INDEX (${ident}) ON (${ident}) \\(${ident}(?:, ${ident})*\\)$`,
)
const addColumn = new RegExp(`^ALTER TABLE (${ident}) ADD COLUMN (${ident}) ${type}$`)
const dropColumn = new RegExp(`^ALTER TABLE (${ident}) DROP COLUMN (${ident})$`)
const dropTable = new RegExp(`^DROP TABLE (${ident})$`)
const dropIndex = new RegExp(`^DROP INDEX (${ident})$`)
const unquote = (value: string | undefined) => value?.slice(1, -1).replaceAll('""', '"') ?? ''
const includes = (record: object | undefined, name: string) =>
  record !== undefined && Object.hasOwn(record, name)

function statementDestructive(sql: string, before: Schema, after: Schema): boolean {
  let match = createTable.exec(sql)
  if (match && includes(after.tables, unquote(match[1])) && !includes(before.tables, unquote(match[1])))
    return false
  match = createIndex.exec(sql)
  if (match) {
    const name = unquote(match[1])
    const table = unquote(match[2])
    if (name.startsWith(`${table}__`) && includes(after.tables[table]?.indexes, name.slice(table.length + 2)))
      return false
  }
  match = addColumn.exec(sql)
  if (match) {
    const table = unquote(match[1])
    const name = unquote(match[2])
    if (
      includes(before.tables, table) &&
      !includes(before.tables[table]?.columns, name) &&
      includes(after.tables[table]?.columns, name) &&
      after.tables[table]?.columns[name]?.optional
    )
      return false
  }
  match = dropColumn.exec(sql)
  if (
    match &&
    includes(before.tables[unquote(match[1])]?.columns, unquote(match[2])) &&
    !includes(after.tables[unquote(match[1])]?.columns, unquote(match[2]))
  )
    return true
  match = dropTable.exec(sql)
  if (match && includes(before.tables, unquote(match[1])) && !includes(after.tables, unquote(match[1])))
    return true
  match = dropIndex.exec(sql)
  if (
    match &&
    Object.entries(before.tables).some(
      ([table, def]) =>
        unquote(match?.[1]).startsWith(`${table}__`) &&
        includes(def.indexes, unquote(match?.[1]).slice(table.length + 2)),
    )
  )
    return true
  return invalidArtifact('SQL is not a permitted single model DDL statement for this transition')
}

function decode(
  bytes: Buffer,
  previous: MigrationArtifact | undefined,
  datastore: string,
  dialect: MigrationDialect,
): MigrationArtifact {
  const newline = bytes.indexOf(10)
  const header = bytes.subarray(0, newline).toString('utf8')
  if (newline < 0 || !header.startsWith(HEADER)) invalidArtifact('missing or unsupported format header')
  const value = header.slice(HEADER.length)
  const metadata = JSON.parse(value) as ArtifactMetadata
  if (
    value !== canonical(metadata) ||
    !metadata ||
    metadata.version !== 1 ||
    !ID.test(metadata.id) ||
    metadata.datastore !== datastore ||
    metadata.dialect !== dialect ||
    metadata.parent !== (previous?.metadata.id ?? null) ||
    metadata.source !== fingerprint(previous?.metadata.target ?? emptyTarget) ||
    !['schema', 'manual'].includes(metadata.kind) ||
    typeof metadata.destructive !== 'boolean' ||
    !Array.isArray(metadata.statementBytes)
  )
    invalidArtifact('invalid metadata, identity or chain parent')
  const { id, ...signed } = metadata
  const body = bytes.subarray(newline + 1)
  if (hash(body) !== metadata.sqlChecksum || hash(canonical(signed)) !== id)
    invalidArtifact('checksum mismatch')
  checkTarget(metadata.target)
  let offset = 0
  const statements = metadata.statementBytes.map((length) => {
    if (
      !Number.isSafeInteger(length) ||
      length < 1 ||
      body.subarray(offset + length, offset + length + 3).toString() !== ';\n\n'
    )
      invalidArtifact('invalid statement boundaries')
    const raw = body.subarray(offset, offset + length)
    offset += length + 3
    const sql = raw.toString('utf8')
    if (!Buffer.from(sql).equals(raw)) invalidArtifact('SQL is not encoded as UTF-8')
    return sql
  })
  if (offset !== body.length || (metadata.kind === 'manual' && (!previous || statements.length)))
    invalidArtifact('invalid SQL payload for artifact kind')
  if (dialect === 'mysql') {
    if (
      metadata.kind !== 'schema' ||
      metadata.destructive ||
      !isDeepStrictEqual(
        statements,
        renderMysqlMigration(previous?.metadata.target.schema ?? emptySchema, metadata.target.schema),
      )
    )
      invalidArtifact('MySQL artifacts must contain exactly their generated additive model SQL')
  } else if (metadata.kind === 'schema') {
    const destructive = statements.map((sql) =>
      statementDestructive(sql, previous?.metadata.target.schema ?? emptySchema, metadata.target.schema),
    )
    if (destructive.some(Boolean) !== metadata.destructive)
      invalidArtifact('destructive policy does not match SQL')
  }
  return { metadata, statements }
}

export function readMigrationArtifacts(
  location: MigrationArtifactLocation,
  datastore: string,
  missingOk = false,
): MigrationArtifact[] {
  if (!validName(datastore) || !['sqlite', 'postgres', 'mysql'].includes(location.dialect))
    invalidArtifact('invalid datastore or dialect')
  let names: string[]
  try {
    names = readdirSync(location.directory)
      .filter((name) => name.endsWith('.sql'))
      .sort()
  } catch (error) {
    if (missingOk && (error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const chain: MigrationArtifact[] = []
  for (const name of names) {
    const artifact = decode(
      readFileSync(join(location.directory, name)),
      chain.at(-1),
      datastore,
      location.dialect,
    )
    if (name !== filename(chain.length + 1, artifact.metadata.id))
      invalidArtifact(`unexpected order or filename ${name}`)
    chain.push(artifact)
  }
  if (!chain.length && !missingOk)
    invalidArtifact(`no committed SQL files in ${location.directory}; run ket migrate generate`)
  return chain
}

export function generateMigrationArtifact(
  location: MigrationArtifactLocation,
  datastore: string,
  desired: MigrationTarget,
  options: { allowDestructive?: boolean; manual?: boolean; dryRun?: boolean } = {},
): { artifact: MigrationArtifact; path: string; sql: string } | null {
  const chain = readMigrationArtifacts(location, datastore, true)
  const previous = chain.at(-1)
  const source = previous?.metadata.target ?? emptyTarget
  const target = ordered(desired) as MigrationTarget
  checkTarget(target)
  if (isDeepStrictEqual(source, target)) return null
  let statements: string[] = []
  let kind: ArtifactMetadata['kind'] = 'schema'
  let destructive = false
  if (location.dialect === 'mysql') {
    if (options.manual)
      invalidArtifact('MySQL does not support manual callback artifacts; run the generated SQL externally')
    statements = renderMysqlMigration(source.schema, target.schema)
  } else
    try {
      const ops = planMigration(source.schema, target.schema, options)
      if (options.manual)
        invalidArtifact('--manual requires a transition that needs hand-written DDL/backfill')
      destructive = ops.some((op) => op.destructive)
      statements = renderModelSql(ops, {
        quoteIdent,
        columnSql: (col) =>
          location.dialect === 'postgres' ? PG_TYPES[col.base] : sqlTypeOf({ ...col, optional: false }),
      })
    } catch (error) {
      if (!(error instanceof ManualMigrationRequiredError) || !options.manual) throw error
      const ops = migrationOperations(source.schema, target.schema)
      refuseDestructive(ops, options.allowDestructive)
      kind = 'manual'
      destructive = ops.some((op) => op.destructive)
    }
  const sql = statements.map((statement) => `${statement};\n\n`).join('')
  const signed = {
    version: 1,
    datastore,
    dialect: location.dialect,
    parent: previous?.metadata.id ?? null,
    source: fingerprint(source),
    target,
    kind,
    destructive,
    sqlChecksum: hash(sql),
    statementBytes: statements.map((statement) => Buffer.byteLength(statement)),
  }
  const metadata = { ...signed, id: hash(canonical(signed)) }
  const bytes = Buffer.from(`${HEADER}${canonical(metadata)}\n${sql}`)
  const artifact = decode(bytes, previous, datastore, location.dialect)
  const path = join(location.directory, filename(chain.length + 1, artifact.metadata.id))
  if (!options.dryRun) {
    mkdirSync(location.directory, { recursive: true })
    // Exclusive lock serializes generators even when their outputs have different IDs.
    const lock = join(location.directory, '.ket-generate.lock')
    writeFileSync(lock, '', { flag: 'wx' })
    const temporary = join(location.directory, `.ket-generate-${randomUUID()}.tmp`)
    try {
      const current = readMigrationArtifacts(location, datastore, true)
      if (current.at(-1)?.metadata.id !== previous?.metadata.id)
        invalidArtifact('history changed during generation; retry')
      writeFileSync(temporary, bytes, { flag: 'wx' })
      linkSync(temporary, path)
    } finally {
      try {
        rmSync(temporary, { force: true })
      } finally {
        rmSync(lock)
      }
    }
  }
  return { artifact, path, sql }
}
