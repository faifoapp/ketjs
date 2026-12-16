// Idempotency records: durable, shared between instances, and cold. This is the one
// use that genuinely belongs in the database and always did — it is a keyed lookup,
// not a log, so it gets a keyed table.

import { prepareMysqlIdempotency, requireMysqlIdempotency } from '../data/mysql-migrations.ts'
import { mysqlStoreValue } from '../data/mysql-dialect.ts'
import type { Adapter } from '../types.ts'
import { oncePerDatabase } from './system-schema.ts'

export const IDEM_DDL = `
CREATE TABLE IF NOT EXISTS ket_idem (
  key        TEXT PRIMARY KEY,
  fn         TEXT NOT NULL,
  state      TEXT NOT NULL,
  result     TEXT,
  digest     TEXT,
  created_at TEXT NOT NULL
);
`

export const IDEM_DDL_PG = IDEM_DDL.replace('created_at TEXT NOT NULL', 'created_at TIMESTAMPTZ NOT NULL')

export type IdemRecord = { state: 'pending' | 'done'; result: unknown; digest: string | null }

const ensureSqlIdempotencySchema = oncePerDatabase(async (adapter) => {
  const pg = adapter.name === 'postgres'
  await adapter.exec(pg ? IDEM_DDL_PG : IDEM_DDL)
  const table = (await adapter.introspect()).ket_idem ?? {}
  if (!('digest' in table)) await adapter.exec('ALTER TABLE ket_idem ADD COLUMN digest TEXT')
})

/** MySQL creates its table outside any transaction; a cold transaction is refused. */
export const ensureIdempotencySchema = (adapter: Adapter): Promise<void> =>
  adapter.name === 'mysql' ? prepareMysqlIdempotency(adapter) : ensureSqlIdempotencySchema(adapter)

export async function createIdempotency(adapter: Adapter, o: { now?: () => string } = {}) {
  await ensureIdempotencySchema(adapter)
  return idempotencyStore(adapter, o)
}

/** Bind an initialized table to a transaction; never perform DDL inside the transaction. */
export function idempotencyStore(adapter: Adapter, o: { now?: () => string } = {}) {
  const mysql = adapter.name === 'mysql'
  if (mysql) requireMysqlIdempotency(adapter)
  const clock = o.now ?? (() => new Date().toISOString())
  // MySQL keeps UTC instants in DATETIME(3); the others keep ISO text or timestamptz.
  const at = (instant: string): string =>
    mysql ? (mysqlStoreValue('datetime', instant, 'ket_idem.created_at') as string) : instant
  const now = () => at(clock())
  const before = (ms: number) => at(new Date(Date.parse(clock()) - ms).toISOString())
  const p = (n: number) => (adapter.name === 'postgres' ? `$${n}` : '?')
  const k = mysql ? '`key`' : 'key'
  const keyOf = (key: string): string =>
    mysql ? (mysqlStoreValue('ref', key, 'ket_idem.key') as string) : key

  // A claim can be taken over while its call is still running. The new claim always
  // has a later created_at, so that column already says whose claim a row is, and a
  // caller that lost it must not complete or delete the one that replaced it. An
  // entry goes only with the row it changed: a lost claim stays known as lost.
  const claims = new Map<string, string>()
  const owned = (id: string, from: number): { sql: string; values: string[] } => {
    const claimedAt = claims.get(id)
    return claimedAt === undefined
      ? { sql: '', values: [] }
      : { sql: ` AND created_at = ${p(from)}`, values: [claimedAt] }
  }

  return {
    /**
     * Claim a key. False means somebody else holds it; the primary key decides.
     *
     * A caller that dies between claiming and finishing would otherwise block the
     * key forever, so a claim older than `staleMs` is treated as abandoned and
     * taken over. This is a liveness/safety trade made explicit: too short and a
     * slow call gets run twice, too long and a stuck key blocks retries.
     */
    async claim(
      key: string,
      fn: string,
      staleMs = 5 * 60_000,
      digest: string | null = null,
    ): Promise<boolean> {
      const id = keyOf(key)
      const insert = `INSERT INTO ket_idem (${k}, fn, state, digest, created_at) VALUES (${p(1)}, ${p(2)}, 'pending', ${p(3)}, ${p(4)})`
      const claimedAt = now()
      const values = [id, fn, digest, claimedAt]
      if (mysql) {
        // InnoDB rolls back only the duplicate statement; the caller's transaction stays usable.
        try {
          await adapter.run(insert, values)
          claims.set(id, claimedAt)
          return true
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code !== 'ER_DUP_ENTRY') throw error
        }
      } else if ((await adapter.run(`${insert} ON CONFLICT DO NOTHING`, values)).changes === 1) {
        claims.set(id, claimedAt)
        return true
      }

      const existing = await adapter.all(`SELECT digest FROM ket_idem WHERE ${k} = ${p(1)}`, [id])
      if (digest && existing[0]?.digest && String(existing[0].digest) !== digest) return false
      const takenAt = now()
      const taken = await adapter.run(
        `UPDATE ket_idem SET created_at = ${p(1)}, digest = ${p(2)} WHERE ${k} = ${p(3)} AND state = 'pending' AND created_at < ${p(4)}`,
        [takenAt, digest, id, before(staleMs)],
      )
      if (taken.changes !== 1) return false
      claims.set(id, takenAt)
      return true
    },
    async read(key: string): Promise<IdemRecord | null> {
      const rows = await adapter.all(`SELECT state, result, digest FROM ket_idem WHERE ${k} = ${p(1)}`, [
        keyOf(key),
      ])
      const r = rows[0]
      if (!r) return null
      return {
        state: String(r.state) as IdemRecord['state'],
        result: r.result == null ? null : JSON.parse(String(r.result)),
        digest: r.digest == null ? null : String(r.digest),
      }
    },
    /** Store the result. Does nothing when this store's claim was taken over meanwhile. */
    async complete(key: string, result: unknown): Promise<void> {
      const id = keyOf(key)
      const owner = owned(id, 3)
      const done = await adapter.run(
        `UPDATE ket_idem SET state = 'done', result = ${p(1)} WHERE ${k} = ${p(2)}${owner.sql}`,
        [JSON.stringify(result), id, ...owner.values],
      )
      if (done.changes) claims.delete(id)
    },
    /** Drop a claim whose call then failed, so a retry is not locked out. */
    async release(key: string): Promise<void> {
      const id = keyOf(key)
      const owner = owned(id, 2)
      const dropped = await adapter.run(
        `DELETE FROM ket_idem WHERE ${k} = ${p(1)} AND state = 'pending'${owner.sql}`,
        [id, ...owner.values],
      )
      if (dropped.changes) claims.delete(id)
    },

    /**
     * Records are only useful for as long as a client might retry. Without this the
     * table grows forever, which is the quiet way a correctness feature becomes an
     * operational problem.
     */
    async sweep(olderThanMs = 24 * 60 * 60_000): Promise<number> {
      const r = await adapter.run(`DELETE FROM ket_idem WHERE created_at < ${p(1)}`, [before(olderThanMs)])
      return r.changes
    },
  }
}
