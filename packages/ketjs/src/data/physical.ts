// Physical-schema verification for adopting an application-owned migration.
//
// The ordinary migration marker is intentionally declarative: it records the
// manifest KetJS actually applied. A hand-written migration is the one exception,
// and it may advance that marker only after the adapter's catalog proves every
// modelled table, column, constraint, and index is at the requested target.

import type { Adapter } from '../types.ts'
import type { Column, Schema } from './migrate.ts'

type PhysicalColumn = { type: string; nullable: boolean; writable: boolean }
type PhysicalIndex = {
  fields: string[]
  unique: boolean
  expression: boolean
  partial: boolean
  valid: boolean
  ready: boolean
  live: boolean
  included: boolean
  nullsNotDistinct: boolean
  immediate: boolean
  defaultCollation: boolean
  defaultOrder: boolean
  defaultOperators: boolean
}
type PhysicalTable = {
  columns: Record<string, PhysicalColumn>
  primary?: PhysicalIndex
  indexes: Record<string, PhysicalIndex>
}

const truthy = (value: unknown): boolean =>
  value === true || value === 1 || value === '1' || value === 't' || value === 'true' || value === 'YES'

const normalizeType = (value: unknown): string => {
  const type = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s+primary key$/, '')
  const aliases: Record<string, string> = {
    int8: 'bigint',
    float8: 'double precision',
    timestamptz: 'timestamp with time zone',
    decimal: 'numeric',
  }
  return aliases[type] ?? type
}

const expectedType = (adapter: Adapter, column: Column): string => normalizeType(adapter.columnSql(column))

async function inspectSqliteTable(adapter: Adapter, table: string): Promise<PhysicalTable | null> {
  const q = adapter.quoteIdent
  const rows = await adapter.all(`PRAGMA main.table_xinfo(${q(table)})`)
  if (!rows.length) return null

  const columns: PhysicalTable['columns'] = {}
  for (const row of rows) {
    const name = String(row.name)
    columns[name] = {
      type: normalizeType(row.type),
      // SQLite can report notnull = 0 for a TEXT PRIMARY KEY. pk is an
      // ordinal, not a boolean. Verify the ordered key separately below.
      nullable: !truthy(row.notnull) && Number(row.pk) === 0,
      writable: Number(row.hidden) === 0,
    }
  }

  const result: PhysicalTable = { columns, indexes: {} }
  for (const row of await adapter.all(`PRAGMA main.index_list(${q(table)})`)) {
    const name = String(row.name)
    const keys = (await adapter.all(`PRAGMA main.index_xinfo(${q(name)})`))
      .filter((field) => truthy(field.key))
      .sort((a, b) => Number(a.seqno) - Number(b.seqno))
    const index = {
      fields: keys.map((field) => (Number(field.cid) === -2 ? '<expression>' : String(field.name))),
      unique: truthy(row.unique),
      expression: keys.some((field) => Number(field.cid) === -2),
      partial: truthy(row.partial),
      valid: true,
      ready: true,
      live: true,
      included: false, // SQLite auxiliary columns do not participate in uniqueness.
      nullsNotDistinct: false,
      immediate: true,
      defaultCollation: keys.every((field) => String(field.coll).toUpperCase() === 'BINARY'),
      defaultOrder: keys.every((field) => !truthy(field.desc)),
      defaultOperators: true,
    }
    if (row.origin === 'pk') result.primary = index
    else result.indexes[name] = index
  }
  return result
}

async function inspectPostgresTable(adapter: Adapter, table: string): Promise<PhysicalTable | null> {
  // format_type retains modifiers like numeric(6,0).
  const rows = await adapter.all(
    `SELECT a.attname AS column_name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
            NOT a.attnotnull AS is_nullable,
            a.attgenerated = '' AND a.attidentity <> 'a' AS is_writable
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'public' AND c.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [table],
  )
  if (!rows.length) return null

  const columns: PhysicalTable['columns'] = {}
  for (const row of rows) {
    const name = String(row.column_name)
    columns[name] = {
      type: normalizeType(row.data_type),
      nullable: truthy(row.is_nullable),
      writable: truthy(row.is_writable),
    }
  }

  const indexRows = await adapter.all(
    `SELECT index_class.relname AS index_name,
            index_meta.indisprimary AS is_primary,
            index_meta.indisunique AS is_unique,
            index_meta.indpred IS NOT NULL AS is_partial,
            index_meta.indisvalid AS is_valid,
            index_meta.indisready AS is_ready,
            index_meta.indislive AS is_live,
            index_meta.indnatts <> index_meta.indnkeyatts AS has_included,
            index_meta.indnullsnotdistinct AS nulls_not_distinct,
            index_meta.indimmediate AS is_immediate,
            indexed_key.attnum = 0 AS is_expression,
            attribute.attname AS column_name,
            indexed_key.ordinality AS position,
            index_meta.indcollation[(indexed_key.ordinality - 1)::int] =
              column_type.typcollation AS default_collation,
            index_meta.indoption[(indexed_key.ordinality - 1)::int] = 0 AS default_order,
            access_method.amname = 'btree' AND opclass.opcdefault AS default_operators
       FROM pg_catalog.pg_class table_class
       JOIN pg_catalog.pg_namespace namespace ON namespace.oid = table_class.relnamespace
       JOIN pg_catalog.pg_index index_meta ON index_meta.indrelid = table_class.oid
       JOIN pg_catalog.pg_class index_class ON index_class.oid = index_meta.indexrelid
       JOIN pg_catalog.pg_am access_method ON access_method.oid = index_class.relam
       JOIN LATERAL pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS indexed_key(attnum, ordinality)
         ON indexed_key.ordinality <= index_meta.indnkeyatts
       LEFT JOIN pg_catalog.pg_attribute attribute
         ON attribute.attrelid = table_class.oid AND attribute.attnum = indexed_key.attnum
       LEFT JOIN pg_catalog.pg_type column_type ON column_type.oid = attribute.atttypid
       LEFT JOIN pg_catalog.pg_opclass opclass
         ON opclass.oid = index_meta.indclass[(indexed_key.ordinality - 1)::int]
      WHERE namespace.nspname = 'public'
        AND table_class.relname = $1
      ORDER BY index_class.relname, indexed_key.ordinality`,
    [table],
  )
  const result: PhysicalTable = { columns, indexes: {} }
  for (const row of indexRows) {
    const name = String(row.index_name)
    const expression = truthy(row.is_expression)
    const properties: PhysicalIndex = {
      fields: [],
      unique: truthy(row.is_unique),
      expression: false,
      partial: truthy(row.is_partial),
      valid: truthy(row.is_valid),
      ready: truthy(row.is_ready),
      live: truthy(row.is_live),
      included: truthy(row.has_included),
      nullsNotDistinct: truthy(row.nulls_not_distinct),
      immediate: truthy(row.is_immediate),
      defaultCollation: true,
      defaultOrder: true,
      defaultOperators: true,
    }
    const index = truthy(row.is_primary)
      ? (result.primary ??= properties)
      : (result.indexes[name] ??= properties)
    index.expression ||= expression
    index.defaultCollation &&= truthy(row.default_collation)
    index.defaultOrder &&= truthy(row.default_order)
    index.defaultOperators &&= truthy(row.default_operators)
    index.fields[Number(row.position) - 1] = expression ? '<expression>' : String(row.column_name)
  }
  return result
}

const inspectTable = (adapter: Adapter, table: string): Promise<PhysicalTable | null> => {
  if (adapter.name === 'sqlite') return inspectSqliteTable(adapter, table)
  if (adapter.name === 'postgres') return inspectPostgresTable(adapter, table)
  throw new Error(
    `adapter "${adapter.name}" cannot verify a physical schema safely; catalog verification supports sqlite and postgres`,
  )
}

const describeFields = (fields: string[]): string => `(${fields.join(', ')})`

function indexIssues(
  issues: string[],
  label: string,
  held: PhysicalIndex,
  fields: string[],
  unique: boolean,
) {
  if (held.fields.join('\0') !== fields.join('\0'))
    issues.push(`${label} covers ${describeFields(held.fields)}; expected ${describeFields(fields)}`)
  if (held.unique !== unique)
    issues.push(
      `${label} is ${held.unique ? 'unique' : 'non-unique'}; expected ${unique ? 'unique' : 'non-unique'}`,
    )
  if (held.included) issues.push(`${label} has included columns; expected only model keys`)
  if (held.nullsNotDistinct) issues.push(`${label} treats NULL values as equal; expected NULLS DISTINCT`)
  if (held.unique && !held.immediate) issues.push(`${label} defers uniqueness; expected immediate uniqueness`)
  if (!held.defaultCollation) issues.push(`${label} uses a non-default key collation`)
  if (!held.defaultOrder) issues.push(`${label} uses a non-default key order`)
  if (!held.defaultOperators) issues.push(`${label} uses non-default index operators or access method`)
  if (held.expression) issues.push(`${label} contains expressions; expected only model fields`)
  if (held.partial) issues.push(`${label} is partial; expected an unfiltered index`)
  if (!held.valid) issues.push(`${label} is invalid`)
  if (!held.ready) issues.push(`${label} is not ready for inserts`)
  if (!held.live) issues.push(`${label} is being dropped`)
}

/**
 * The name the catalog holds for an identifier KetJS created.
 *
 * PostgreSQL keeps at most 63 bytes of an identifier and silently cuts the rest at a
 * character boundary, so an index named `<table>__<index>` past that length exists
 * under its first 63 bytes. Looking it up by the full name would report it missing.
 */
const catalogName = (adapter: Adapter, name: string): string => {
  if (adapter.name !== 'postgres') return name
  const bytes = new TextEncoder().encode(name)
  if (bytes.length <= 63) return name
  let end = 63
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return new TextDecoder().decode(bytes.slice(0, end))
}

/** Return every modelled difference between the physical database and `target`. */
export async function physicalSchemaIssues(
  adapter: Adapter,
  previous: Schema,
  target: Schema,
): Promise<string[]> {
  return comparePhysicalSchema(adapter, previous, target, false)
}

export async function artifactPhysicalSchemaIssues(
  adapter: Adapter,
  footprint: Schema,
  target: Schema,
): Promise<string[]> {
  return comparePhysicalSchema(adapter, footprint, target, true)
}

async function comparePhysicalSchema(
  adapter: Adapter,
  previous: Schema,
  target: Schema,
  strict: boolean,
): Promise<string[]> {
  const issues: string[] = []
  const tableNames = new Set([...Object.keys(previous.tables), ...Object.keys(target.tables)])

  for (const tableName of [...tableNames].sort()) {
    const before = previous.tables[tableName]
    const expected = target.tables[tableName]
    const actual = await inspectTable(adapter, tableName)
    if (!expected) {
      if (actual) issues.push(`table ${tableName} still exists; expected it to be removed`)
      continue
    }
    if (!actual) {
      issues.push(`table ${tableName} is missing`)
      continue
    }

    for (const [columnName, column] of Object.entries(expected.columns)) {
      const held = actual.columns[columnName]
      const path = `${tableName}.${columnName}`
      if (!held) {
        issues.push(`column ${path} is missing`)
        continue
      }
      const type = expectedType(adapter, column)
      if (held.type !== type)
        issues.push(`column ${path} has type ${held.type || '(none)'}; expected ${type}`)
      if (held.nullable !== column.optional)
        issues.push(
          `column ${path} is ${held.nullable ? 'nullable' : 'NOT NULL'}; expected ${column.optional ? 'nullable' : 'NOT NULL'}`,
        )
      if (!held.writable) issues.push(`column ${path} is not a writable model column`)
    }
    for (const columnName of Object.keys(strict ? actual.columns : (before?.columns ?? {}))) {
      if (!expected.columns[columnName] && actual.columns[columnName])
        issues.push(`column ${tableName}.${columnName} still exists; expected it to be removed`)
    }

    const primary = Object.keys(expected.columns).filter((name) => expected.columns[name]!.base === 'id')
    if (actual.primary) indexIssues(issues, `primary key on ${tableName}`, actual.primary, primary, true)
    else if (primary.length) issues.push(`column ${tableName}.${primary[0]} is not the expected primary key`)

    const catalogNames = new Map<string, string>()
    for (const name of Object.keys(expected.indexes ?? {})) {
      const physicalName = `${tableName}__${name}`
      const held = catalogName(adapter, physicalName)
      const other = catalogNames.get(held)
      if (other)
        issues.push(
          `indexes ${other} and ${physicalName} share the name ${held} once ${adapter.name} shortens them; rename one`,
        )
      else catalogNames.set(held, physicalName)
    }
    for (const [name, index] of Object.entries(expected.indexes ?? {})) {
      const physicalName = `${tableName}__${name}`
      const held = actual.indexes[catalogName(adapter, physicalName)]
      if (!held) {
        issues.push(`index ${physicalName} is missing`)
        continue
      }
      indexIssues(issues, `index ${physicalName}`, held, index.fields, index.unique)
    }
    for (const name of Object.keys(before?.indexes ?? {})) {
      const physicalName = `${tableName}__${name}`
      if (
        !catalogNames.has(catalogName(adapter, physicalName)) &&
        actual.indexes[catalogName(adapter, physicalName)]
      )
        issues.push(`index ${physicalName} still exists; expected it to be removed`)
    }
    if (strict) {
      for (const name of Object.keys(actual.indexes)) {
        if (name.startsWith(`${tableName}__`) && !catalogNames.has(name))
          issues.push(`unexpected model index ${name}`)
      }
    }
  }
  return issues
}
