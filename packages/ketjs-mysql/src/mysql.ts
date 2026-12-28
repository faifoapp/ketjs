import { isIP } from 'node:net'
import { assertAdapter, mysqlDialect } from '@faifoapp/ketjs'
import type { Adapter, Row } from '@faifoapp/ketjs'
import type { ExecuteValues, Pool, PoolConnection, PoolOptions, RowDataPacket } from 'mysql2/promise'

export type MysqlOptions = {
  max?: number
  connectTimeoutMs?: number
  /** Use verified TLS. Omit ca to trust the system certificate authorities. */
  tls?: true | { ca: string }
}

function poolOptions(url: string, options: MysqlOptions): PoolOptions {
  const invalid = () =>
    new Error('mysqlAdapter requires a mysql:// URL with a database name and no options, or KET_MYSQL_URL')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw invalid()
  }
  if (
    parsed.protocol !== 'mysql:' ||
    !parsed.hostname ||
    parsed.search ||
    parsed.hash ||
    !/^\/[^/]+$/.test(parsed.pathname)
  )
    throw invalid()
  for (const [key, value] of [
    ['max', options.max],
    ['connectTimeoutMs', options.connectTimeoutMs],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
      throw new Error(`mysqlAdapter ${key} must be a positive safe integer`)
  }

  let database: string
  let user: string
  let password: string
  try {
    database = decodeURIComponent(parsed.pathname.slice(1))
    user = decodeURIComponent(parsed.username)
    password = decodeURIComponent(parsed.password)
  } catch {
    throw invalid()
  }
  if (!user || database.includes('\0') || /[/\\]/.test(database)) throw invalid()
  mysqlDialect.quoteIdent(database)
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (options.tls && isIP(host))
    throw new Error('verified MySQL TLS requires a DNS hostname rather than an IP address')
  return {
    host,
    port: parsed.port ? Number(parsed.port) : 3306,
    user,
    password,
    database,
    connectionLimit: options.max ?? 10,
    connectTimeout: options.connectTimeoutMs ?? 10_000,
    charset: 'utf8mb4_0900_bin',
    timezone: 'Z',
    multipleStatements: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    dateStrings: ['DATE'],
    jsonStrings: false,
    typeCast(field, next) {
      if (field.type !== 'DATETIME' && field.type !== 'TIMESTAMP') return next()
      const held = field.string()
      return held == null ? null : new Date(held.replace(' ', 'T') + 'Z').toISOString()
    },
    ...(options.tls
      ? {
          ssl: {
            rejectUnauthorized: true,
            verifyIdentity: true,
            ...(options.tls === true ? {} : { ca: options.tls.ca }),
          },
        }
      : {}),
  }
}

function bind(value: unknown): ExecuteValues {
  if (value == null) return null
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    value instanceof Date ||
    Buffer.isBuffer(value)
  )
    return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  throw new TypeError('unsupported MySQL parameter: use finite scalars, Date, Buffer or encoded JSON')
}

// An InnoDB statement can be atomic without participating in the enclosing
// transaction. Reject implicit commits and transaction control before dispatch.
function assertTransactionalSql(sql: string): void {
  if (!/^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql))
    throw new Error('MySQL transaction adapters allow only SELECT, INSERT, UPDATE and DELETE')
}

const configure = async (connection: PoolConnection): Promise<void> => {
  await connection.query(`SET SESSION time_zone = '+00:00',
    SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,ONLY_FULL_GROUP_BY'`)
}

async function releaseConnection(connection: PoolConnection): Promise<void> {
  try {
    // Finish the reset before close() can end the pool with a reset in flight.
    await connection.reset()
    connection.release()
  } catch {
    connection.destroy()
  }
}

async function withConnection<T>(
  pool: Pool,
  operation: (connection: PoolConnection) => Promise<T>,
): Promise<T> {
  const connection = await pool.getConnection()
  try {
    await configure(connection)
    return await operation(connection)
  } finally {
    await releaseConnection(connection)
  }
}

async function all(connection: PoolConnection, sql: string, params: unknown[] = []): Promise<Row[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(sql, params.map(bind))
  if (!Array.isArray(rows) || rows.some(Array.isArray))
    throw new Error('MySQL adapter.all expects a single row set')
  return rows
}

async function run(
  connection: PoolConnection,
  sql: string,
  params: unknown[] = [],
): Promise<{ changes: number }> {
  const [result] = await connection.execute(sql, params.map(bind))
  if (Array.isArray(result) || !('affectedRows' in result))
    throw new Error('MySQL adapter.run expects a write result')
  return { changes: result.affectedRows }
}

async function introspect(connection: PoolConnection): Promise<Record<string, Record<string, string>>> {
  const rows = await all(
    connection,
    `SELECT c.TABLE_NAME AS tableName, c.COLUMN_NAME AS columnName, c.COLUMN_TYPE AS columnType
     FROM information_schema.COLUMNS c
     JOIN information_schema.TABLES t
       ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
     WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE'
     ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
  )
  const tables = new Map<string, Map<string, string>>()
  for (const { tableName, columnName, columnType } of rows) {
    const name = String(tableName)
    let columns = tables.get(name)
    if (!columns) tables.set(name, (columns = new Map()))
    columns.set(String(columnName), String(columnType))
  }
  return Object.fromEntries([...tables].map(([name, columns]) => [name, Object.fromEntries(columns)]))
}

/** The adapter opens the MySQL LTS lines that the verification gate runs, and no other server. */
export function isSupportedMysqlVersion(version: string): boolean {
  return /^(?:8\.4|9\.7)\.\d+(?:$|[-+])/.test(version) && !/mariadb/i.test(version)
}

/** A MySQL pool scoped to one database. Driver is loaded only on open. */
export function mysqlAdapter(url = process.env.KET_MYSQL_URL ?? '', options: MysqlOptions = {}): Adapter {
  let pool: Pool | undefined
  let identity: object | undefined
  let opening: Promise<void> | undefined
  const needPool = () => {
    if (!pool) throw new Error('mysql adapter is not open()')
    return pool
  }

  const adapter: Adapter = {
    ...mysqlDialect,
    name: 'mysql',
    get databaseIdentity() {
      return identity
    },
    async open() {
      if (pool) return
      opening ??= (async () => {
        const config = poolOptions(url, options)
        const { createPool } = await import('mysql2/promise')
        const next = createPool(config)
        try {
          const rows = await withConnection(next, (connection) =>
            all(connection, 'SELECT VERSION() AS version'),
          )
          const version = String(rows[0]?.version ?? '')
          if (!isSupportedMysqlVersion(version))
            throw new Error(
              `MySQL adapter requires MySQL 8.4 LTS or 9.7 LTS (server reported ${version || 'no version'})`,
            )
          pool = next
          identity = Object.freeze({})
        } catch (error) {
          await next.end().catch(() => {})
          throw error
        }
      })()
      try {
        await opening
      } finally {
        opening = undefined
      }
    },
    async close() {
      await opening?.catch(() => {})
      const current = pool
      pool = undefined
      identity = undefined
      await current?.end()
    },
    async exec(sql) {
      await withConnection(needPool(), (connection) => connection.execute(sql))
    },
    async all(sql, params) {
      return withConnection(needPool(), (connection) => all(connection, sql, params))
    },
    async run(sql, params) {
      return withConnection(needPool(), (connection) => run(connection, sql, params))
    },
    async introspect() {
      return withConnection(needPool(), introspect)
    },
    async tx<T>(operation: (tx: Adapter) => Promise<T>) {
      const current = needPool()
      const currentIdentity = identity
      const connection = await current.getConnection()
      let active = true
      let started = false
      let destroyed = false
      let poisoned: { error: unknown } | undefined
      const callbacks: Array<() => void> = []
      const needActive = (sql?: string) => {
        if (!active) throw new Error('transaction-scoped adapter used after its transaction ended')
        if (poisoned) throw poisoned.error
        if (sql !== undefined) assertTransactionalSql(sql)
        return connection
      }
      const use = async <R>(sql: string, fn: (lease: PoolConnection) => Promise<R>): Promise<R> => {
        const lease = needActive(sql)
        try {
          return await fn(lease)
        } catch (error) {
          // A duplicate-key statement is rolled back on its own. Other errors,
          // including a deadlock or disconnect, may end the server transaction.
          if ((error as { code?: string } | null)?.code !== 'ER_DUP_ENTRY') poisoned = { error }
          throw error
        }
      }
      const scoped: Adapter = {
        ...mysqlDialect,
        name: 'mysql',
        databaseIdentity: currentIdentity,
        transaction: true,
        afterCommit(callback) {
          needActive()
          callbacks.push(callback)
        },
        async open() {
          throw new Error('a transaction-scoped adapter is already open')
        },
        async close() {
          throw new Error('a transaction-scoped adapter cannot close its pool')
        },
        async tx() {
          throw new Error('nested transactions are not supported')
        },
        async exec(sql) {
          await use(sql, (lease) => lease.execute(sql))
        },
        async all(sql, params) {
          return use(sql, (lease) => all(lease, sql, params))
        },
        async run(sql, params) {
          return use(sql, (lease) => run(lease, sql, params))
        },
        async introspect() {
          return use('SELECT', introspect)
        },
      }
      let result: T
      try {
        await configure(connection)
        await connection.beginTransaction()
        started = true
        result = await operation(scoped)
        if (poisoned) throw poisoned.error
        active = false
        await connection.commit()
      } catch (error) {
        active = false
        if (started) {
          try {
            await connection.rollback()
          } catch {
            destroyed = true
            connection.destroy()
          }
        }
        throw error
      } finally {
        active = false
        if (!destroyed) await releaseConnection(connection)
      }
      for (const callback of callbacks) callback()
      return result
    },
  }
  return assertAdapter(adapter)
}
