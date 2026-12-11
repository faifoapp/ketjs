import { isDeepStrictEqual } from 'node:util'
import type { Adapter } from '../types.ts'
import {
  readApplied,
  readDeployments,
  SCHEMA_MIGRATION_LOCK,
  writeApplied,
  writeDeployment,
} from './fleet.ts'
import { artifactPhysicalSchemaIssues } from './physical.ts'
import { runManualMigration } from './manual-migration-sql.ts'
import {
  emptySchema,
  internalModelTables,
  invalidArtifact,
  migrationHistoryTable,
  readMigrationArtifacts,
} from './migration-artifacts.ts'
import type { MigrationArtifact, MigrationArtifactLocation, MigrationTarget } from './migration-artifacts.ts'
import type { Schema } from './migrate.ts'
import { mysqlCatalogIssues, mysqlMigrationError, readMysqlCatalog, rejectMysql } from './mysql-migrations.ts'

type Outcome = 'executed' | 'adopted' | 'manual'
type Result = { id: string; outcome: Outcome }
type DatabaseState = { phase: 'fresh' | 'legacy' | 'artifact'; history: Result[] }
type Options = { allowDestructive?: boolean }

const bind = (tx: Adapter, n: number) => (tx.name === 'postgres' ? `$${n}` : '?')

function checkDialect(adapter: Adapter, chain: MigrationArtifact[]) {
  if (!chain.length || adapter.name !== chain[0]?.metadata.dialect)
    invalidArtifact(`history dialect does not match adapter "${adapter.name}"`)
}

async function withHistory<T>(
  adapter: Adapter,
  write: boolean,
  work: (tx: Adapter) => Promise<T>,
): Promise<T> {
  if (adapter.transaction)
    invalidArtifact('pass an open root adapter; the artifact runner owns the transaction')
  // SQLite transactions are deferred. A concurrent writer that commits after our
  // snapshot makes the write upgrade fail with SQLITE_BUSY rather than allowing
  // stale validation to commit. In either case a retry reads the new history.
  return adapter.tx(async (tx) => {
    if (tx.name === 'postgres') {
      if (write) await tx.all(`SELECT pg_catalog.pg_advisory_xact_lock(${SCHEMA_MIGRATION_LOCK})`)
      else await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      // The SQL artifacts and catalog checks target public. Test the caller's
      // effective path before inspecting any markers or running unqualified SQL.
      // Only pin the path after proving it already resolves to the same schema.
      const [scope] = await tx.all(`SELECT pg_catalog.current_schema() = 'public'
        AND pg_catalog.current_schemas(true) = ARRAY['pg_catalog', 'public']::pg_catalog.name[]
        AS supported`)
      if (scope?.supported !== true)
        invalidArtifact(
          'PostgreSQL artifact migrations require public as the only effective application schema in search_path (with pg_catalog first and no active temporary schema)',
        )
      await tx.exec('SET LOCAL search_path TO public, pg_temp')
    }
    return work(tx)
  })
}

async function catalogRelations(tx: Adapter) {
  const rows =
    tx.name === 'postgres'
      ? await tx.all(`SELECT c.relname AS name, c.relkind AS kind FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`)
      : await tx.all(`SELECT name, CASE type WHEN 'table' THEN 'r' ELSE 'v' END AS kind
      FROM main.sqlite_schema WHERE type IN ('table', 'view') AND name NOT GLOB 'sqlite_*'`)
  return new Map(rows.map((row) => [String(row.name), String(row.kind)]))
}

function footprintOf(chain: MigrationArtifact[]): Schema {
  const schema: Schema = { version: 1, tables: {} }
  for (const artifact of chain) {
    for (const [name, table] of Object.entries(artifact.metadata.target.schema.tables)) {
      const previous = schema.tables[name]
      schema.tables[name] = {
        ...table,
        columns: { ...previous?.columns, ...table.columns },
        indexes: { ...previous?.indexes, ...table.indexes },
      }
    }
  }
  return schema
}

async function checkPhysical(
  tx: Adapter,
  footprint: Schema,
  expected: Schema,
  catalog = undefined as Map<string, string> | undefined,
) {
  catalog ??= await catalogRelations(tx)
  const issues: string[] = []
  for (const name of Object.keys(footprint.tables)) {
    const kind = catalog.get(name)
    if (kind && kind !== 'r') issues.push(`${name} exists but is not a regular model table`)
  }
  issues.push(...(await artifactPhysicalSchemaIssues(tx, footprint, expected)))
  if (issues.length) invalidArtifact(`physical schema drift:\n  - ${issues.join('\n  - ')}`)
}

async function checkMarkers(tx: Adapter, target: MigrationTarget) {
  if (
    !isDeepStrictEqual(await readApplied(tx, false), target.schema) ||
    !isDeepStrictEqual(await readDeployments(tx, false), target.deployments)
  )
    invalidArtifact('applied schema or deployment ownership marker does not match committed history')
}

function checkUnknownRelations(catalog: Map<string, string>, known: Schema) {
  const unknown = [...catalog.keys()].filter(
    (name) => !internalModelTables.has(name) && !Object.hasOwn(known.tables, name),
  )
  if (unknown.length) invalidArtifact(`unrecognized database objects: ${unknown.sort().join(', ')}`)
}

async function databaseState(
  tx: Adapter,
  chain: MigrationArtifact[],
  footprint: Schema,
): Promise<DatabaseState> {
  if (tx.name === 'sqlite') {
    const temporary = await tx.all(
      "SELECT name FROM temp.sqlite_schema WHERE type IN ('table', 'view', 'index')",
    )
    if (temporary.length)
      invalidArtifact('inspect or apply using a SQLite connection with no temporary relations')
  }
  const catalog = await catalogRelations(tx)
  if (!catalog.has(migrationHistoryTable)) {
    if (await readApplied(tx, false)) return { phase: 'legacy', history: [] }
    if (Object.keys(await readDeployments(tx, false)).length)
      invalidArtifact('deployment ownership exists without an applied schema marker')
    checkUnknownRelations(catalog, emptySchema)
    await checkPhysical(tx, footprint, emptySchema, catalog)
    return { phase: 'fresh', history: [] }
  }
  const rows = await tx.all(`SELECT * FROM ${migrationHistoryTable} ORDER BY position`)
  if (!rows.length) invalidArtifact('history table has no applied entries')
  const history = rows.map((row, index): Result => {
    const expected = chain[index]?.metadata
    const outcome = row.outcome as Outcome
    if (
      !expected ||
      Number(row.position) !== index + 1 ||
      row.id !== expected.id ||
      row.parent !== expected.parent ||
      row.datastore !== expected.datastore ||
      row.dialect !== expected.dialect ||
      (expected.kind === 'manual'
        ? outcome !== 'manual'
        : outcome !== 'executed' && !(index === 0 && outcome === 'adopted'))
    )
      return invalidArtifact(`applied history is not an exact prefix of this chain at position ${index + 1}`)
    return { id: expected.id, outcome }
  })
  const current = chain[history.length - 1]!.metadata.target
  await checkMarkers(tx, current)
  await checkPhysical(tx, footprint, current.schema, catalog)
  return { phase: 'artifact', history }
}

async function record(tx: Adapter, artifact: MigrationArtifact, position: number, outcome: Outcome) {
  const { id, parent, datastore, dialect, target } = artifact.metadata
  const now = new Date().toISOString()
  await tx.exec(`CREATE TABLE IF NOT EXISTS ${migrationHistoryTable} (
    position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, parent TEXT,
    datastore TEXT NOT NULL, dialect TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('executed', 'adopted', 'manual')), applied_at TEXT NOT NULL
  )`)
  // Both compatibility marker tables are initialized by the same statements
  // legacy uses, but only this transaction can advance them after the cutover.
  await readApplied(tx, true)
  await readDeployments(tx, true)
  await tx.run('DELETE FROM ket_migration_deployment')
  for (const [deployment, schema] of Object.entries(target.deployments))
    await writeDeployment(tx, deployment, schema, now)
  await writeApplied(tx, target.schema, now)
  await tx.run(
    `INSERT INTO ${migrationHistoryTable} (position, id, parent, datastore, dialect, outcome, applied_at)
     VALUES (${Array.from({ length: 7 }, (_, i) => bind(tx, i + 1)).join(', ')})`,
    [position, id, parent, datastore, dialect, outcome, now],
  )
}

function checkPolicy(artifact: MigrationArtifact, options: Options) {
  if (artifact.metadata.destructive && !options.allowDestructive)
    invalidArtifact(
      `destructive transition ${artifact.metadata.id} requires explicit allowDestructive (--allow-destructive)`,
    )
}

export async function migrationArtifactStatus(adapter: Adapter, chain: MigrationArtifact[]) {
  checkDialect(adapter, chain)
  if (adapter.name === 'mysql') {
    if (adapter.transaction) mysqlMigrationError('pass an open root adapter for MySQL migration status')
    return adapter.tx(async (tx) => {
      const catalog = await readMysqlCatalog(tx)
      // MySQL does not write markers. Only a complete catalog snapshot can
      // match a prefix, and the caller gets no claim that its SQL was executed.
      const states = [emptySchema, ...chain.map(({ metadata }) => metadata.target.schema)]
      let nearest: string[] | undefined
      for (let i = states.length - 1; i >= 0; i--) {
        const issues = mysqlCatalogIssues(catalog, states[i]!)
        if (!issues.length)
          return {
            phase: 'external' as const,
            history: [] as Result[],
            verified: i ? chain[i - 1]!.metadata.id : null,
            pending: chain.slice(i).map(({ metadata }) => metadata.id),
          }
        if (nearest === undefined || issues.length < nearest.length) nearest = issues
      }
      return mysqlMigrationError(
        `physical schema drift or incomplete MySQL artifact; compare the committed SQL and finish or restore the catalog before retrying status:\n  - ${nearest?.join('\n  - ')}`,
      )
    })
  }
  return withHistory(adapter, false, async (tx) => {
    const state = await databaseState(tx, chain, footprintOf(chain))
    return { ...state, pending: chain.slice(state.history.length).map(({ metadata }) => metadata.id) }
  })
}

export async function applyMigrationArtifacts(
  adapter: Adapter,
  chain: MigrationArtifact[],
  options: Options & { through?: string } = {},
): Promise<Result[]> {
  checkDialect(adapter, chain)
  rejectMysql(adapter, 'ket migrate apply; run the reviewed SQL externally and use ket migrate status')
  const end =
    options.through === undefined
      ? chain.length
      : chain.findIndex(({ metadata }) => metadata.id === options.through) + 1
  if (!end) invalidArtifact(`unknown --through artifact ${options.through}`)
  return withHistory(adapter, true, async (tx) => {
    const footprint = footprintOf(chain)
    const state = await databaseState(tx, chain, footprint)
    if (state.phase === 'legacy')
      invalidArtifact('legacy schema detected; review and run ket migrate baseline --at ID first')
    const pending = chain.slice(state.history.length, end)
    for (const artifact of pending) {
      checkPolicy(artifact, options)
      if (artifact.metadata.kind === 'manual')
        invalidArtifact(
          `transition ${artifact.metadata.id} requires confirmArtifactMigration; apply its parent first with --through ID`,
        )
    }
    const results: Result[] = []
    for (const [index, artifact] of pending.entries()) {
      for (const statement of artifact.statements) await tx.exec(statement)
      await checkPhysical(tx, footprint, artifact.metadata.target.schema)
      await record(tx, artifact, state.history.length + index + 1, 'executed')
      results.push({ id: artifact.metadata.id, outcome: 'executed' })
    }
    return results
  })
}

export async function baselineMigrationArtifacts(
  adapter: Adapter,
  chain: MigrationArtifact[],
  id: string,
): Promise<Result[]> {
  checkDialect(adapter, chain)
  rejectMysql(adapter, 'ket migrate baseline; verify the externally applied catalog with ket migrate status')
  const baseline = chain[0]!
  if (baseline.metadata.id !== id || baseline.metadata.kind !== 'schema')
    invalidArtifact(
      'only the reviewed initial schema artifact may be adopted; baseline cannot skip data steps',
    )
  return withHistory(adapter, true, async (tx) => {
    const footprint = footprintOf(chain)
    const state = await databaseState(tx, chain, footprint)
    if (state.history[0]?.outcome === 'adopted') return []
    if (state.phase !== 'legacy')
      invalidArtifact('baseline requires an existing legacy database with matching ownership')
    await checkMarkers(tx, baseline.metadata.target)
    const catalog = await catalogRelations(tx)
    checkUnknownRelations(catalog, baseline.metadata.target.schema)
    await checkPhysical(tx, footprint, baseline.metadata.target.schema, catalog)
    await record(tx, baseline, 1, 'adopted')
    return [{ id, outcome: 'adopted' }]
  })
}

/** Explicitly apply application-owned DDL/backfill for the next reviewed manual artifact.
 * The callback receives a guarded adapter for the migration transaction. Each
 * SQL call accepts one ordinary data or table/index statement, not transaction control.
 * No SQL is read from external scripts by the framework. A retry checks history and does not
 * invoke the callback again once this artifact's manual outcome is recorded.
 */
export async function confirmArtifactMigration(
  adapter: Adapter,
  options: MigrationArtifactLocation & Options & { datastore: string; id: string },
  change: (tx: Adapter) => Promise<void>,
): Promise<void> {
  rejectMysql(adapter, 'confirmArtifactMigration; execute generated SQL externally')
  const chain = readMigrationArtifacts(options, options.datastore)
  checkDialect(adapter, chain)
  const index = chain.findIndex(({ metadata }) => metadata.id === options.id)
  const artifact = chain[index]
  if (artifact?.metadata.kind !== 'manual')
    return invalidArtifact('confirmation requires the ID of a reviewed manual artifact')
  await withHistory(adapter, true, async (tx) => {
    const footprint = footprintOf(chain)
    const state = await databaseState(tx, chain, footprint)
    if (state.history[index]?.outcome === 'manual') return
    if (state.phase !== 'artifact' || index !== state.history.length)
      invalidArtifact('manual artifact is not the next transition; apply its parent first')
    checkPolicy(artifact, options)
    await runManualMigration(tx, change)
    await checkPhysical(tx, footprint, artifact.metadata.target.schema)
    await record(tx, artifact, index + 1, 'manual')
  })
}
