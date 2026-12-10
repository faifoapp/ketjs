import type { Adapter } from '../types.ts'
import { invalidArtifact } from './migration-artifacts.ts'

const statements = new Set(['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'TRUNCATE'])

const badSql = (): never =>
  invalidArtifact(
    'manual migration requires one ordinary DDL or data statement; the runner owns the transaction',
  )

/**
 * Frame one statement without mistaking quoted or commented semicolons for
 * separators. This is not a SQL parser. Refuse forms that can change sessions,
 * execute script bodies, or make lexical rules depend on PostgreSQL settings.
 */
function checkStatement(sql: string, postgres: boolean) {
  if (sql.includes('\0')) badSql()
  const first: string[] = []
  let terminated = false
  let pos = 0
  while (pos < sql.length) {
    const char = sql[pos]!
    if (/^[ \t\r\n\f\v]$/.test(char)) {
      pos++
      continue
    }
    if (sql.startsWith('--', pos)) {
      pos += 2
      while (pos < sql.length && sql[pos] !== '\n' && (!postgres || sql[pos] !== '\r')) pos++
      continue
    }
    if (sql.startsWith('/*', pos)) {
      let depth = 1
      pos += 2
      while (pos < sql.length && depth > 0) {
        if (postgres && sql.startsWith('/*', pos)) {
          depth++
          pos += 2
        } else if (sql.startsWith('*/', pos)) {
          depth--
          pos += 2
        } else pos++
      }
      if (depth) badSql()
      continue
    }
    if (terminated) badSql()
    if (char === ';') {
      terminated = true
      pos++
      continue
    }
    if (char === "'" || char === '"' || (!postgres && (char === '`' || char === '['))) {
      const close = char === '[' ? ']' : char
      let closed = false
      pos++
      while (pos < sql.length) {
        const next = sql[pos++]!
        if (postgres && next === '\\') badSql()
        if (next !== close) continue
        if (char !== '[' && sql[pos] === close) {
          pos++
          continue
        }
        closed = true
        break
      }
      if (!closed) badSql()
      if (first.length < 3) first.push('')
      continue
    }
    const word = /^[A-Za-z_][A-Za-z_0-9]*/.exec(sql.slice(pos))?.[0]
    if (word) {
      if (first.length < 3) first.push(word.toUpperCase())
      pos += word.length
    } else {
      // PostgreSQL placeholders are safe. Dollar-quoted bodies are not part of
      // this interface. Pass values with backslashes or dollar quoting as binds.
      if (postgres && char === '$' && !/^[0-9]/.test(sql[pos + 1] ?? '')) badSql()
      if (first.length < 3) first.push('')
      pos++
    }
  }
  const [command, object, next] = first
  const allowed =
    (command && statements.has(command)) ||
    (command === 'ALTER' && object === 'TABLE') ||
    (command === 'DROP' && (object === 'TABLE' || object === 'INDEX')) ||
    (command === 'CREATE' &&
      (object === 'TABLE' || object === 'INDEX' || (object === 'UNIQUE' && next === 'INDEX')))
  if (!allowed) badSql()
}

/** A failed SQL operation poisons the callback even if the application catches it.
 * SQLite can automatically roll back after a statement error. Serializing and
 * refusing subsequent work prevents such a callback from writing in autocommit.
 */
export async function runManualMigration(tx: Adapter, change: (tx: Adapter) => Promise<void>) {
  let active = true
  let pending = Promise.resolve()
  let failure: { error: unknown } | undefined
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    if (!active) return Promise.reject(new Error('manual migration callback has ended'))
    const operation = pending.then(() => {
      if (failure) throw failure.error
      return work()
    })
    pending = operation.then(
      () => undefined,
      (error: unknown) => {
        failure ??= { error }
      },
    )
    return operation
  }
  const statement = <T>(sql: string, work: () => Promise<T>) =>
    enqueue(() => {
      checkStatement(sql, tx.name === 'postgres')
      return work()
    })
  const lifecycle = () =>
    enqueue(async () => invalidArtifact('the manual migration runner owns the transaction and connection'))
  const scoped: Adapter = {
    name: tx.name,
    transaction: true,
    ...(tx.databaseIdentity ? { databaseIdentity: tx.databaseIdentity } : {}),
    open: lifecycle,
    close: lifecycle,
    tx: lifecycle,
    exec: (sql) => statement(sql, () => tx.exec(sql)),
    all: (sql, params) => statement(sql, () => tx.all(sql, params)),
    run: (sql, params) => statement(sql, () => tx.run(sql, params)),
    quoteIdent: (name) => tx.quoteIdent(name),
    columnSql: (column) => tx.columnSql(column),
    introspect: () => enqueue(() => tx.introspect()),
  }
  try {
    await change(scoped)
  } finally {
    active = false
    await pending
  }
  if (failure) throw failure.error
}
