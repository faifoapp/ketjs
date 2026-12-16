// The one file permitted to import an external package (decision D4a).
//
// The driver is an optionalDependency, so it is imported dynamically: an app that
// only ever uses SQLite never loads it and never needs it installed.

import { setTimeout as delay } from 'node:timers/promises'
import { assertAdapter } from '@faifoapp/ketjs'
import type { Adapter, FieldBase, Row } from '@faifoapp/ketjs'

const SQL: Record<FieldBase, string> = {
  id: 'TEXT PRIMARY KEY',
  text: 'TEXT',
  int: 'BIGINT',
  float: 'DOUBLE PRECISION',
  // Unbounded numeric, as the domain contract uses for quantities and money. The driver hands it
  // back as a string, which is exactly what keeps it exact.
  decimal: 'NUMERIC',
  bool: 'BOOLEAN',
  json: 'JSONB',
  date: 'DATE',
  datetime: 'TIMESTAMPTZ',
  ref: 'TEXT',
}

/**
 * Dates come back as text, the way SQLite hands them back.
 *
 * The driver parses every date and timestamp column into a JS Date. That is a
 * reasonable default and the wrong one here, because it makes the same field a
 * different type depending on which datastore is underneath — and development and
 * test run on SQLite while production runs on Postgres. A `date` fared worse
 * still: `2026-08-22` arrived as an instant at UTC midnight, so it stopped being
 * a calendar date and started being a timestamp that formats to the day before
 * anywhere west of Greenwich.
 *
 * Only `parse` is overridden. Without a `serialize` the driver keeps its own, so
 * writing a Date still works exactly as before.
 */
const TEXT_DATES = {
  // 1082 DATE — already the calendar text the column holds.
  ketDate: { from: [1082], parse: (value: string) => value },
  // 1114 TIMESTAMP, 1184 TIMESTAMPTZ — normalised to the ISO-8601 SQLite stores.
  ketTimestamp: { from: [1114, 1184], parse: (value: string) => new Date(value).toISOString() },
}

/**
 * Postgres has real booleans and real json, so unlike SQLite there is almost
 * nothing to coerce.
 *
 * An object is handed to the driver as an object. Stringifying it first looks
 * like the SQLite path — where JSON really is text a column holds — but the
 * driver already encodes a parameter bound to JSONB, so the string was encoded a
 * second time and the column ended up holding a JSON *string* rather than the
 * object: `jsonb_typeof` said `string`, and every `json` field read back as text.
 * SQLite never showed it, because reads there parse the text back; the Postgres
 * read path does not, trusting the driver to have handed back an object.
 */
const bind =
  (sql: Sql) =>
  (v: unknown): unknown => {
    if (v === undefined) return null
    // The driver types an array by its first element, so it declared the JSON array
    // [true, false] a boolean and PostgreSQL refused it for a JSONB column. Type 0
    // asks the server, which knows whether the target is JSONB or a native array.
    return Array.isArray(v) && sql.typed ? sql.typed(v, 0) : v
  }

type Answer = unknown[] & { count?: number; command?: string }

type Session = {
  unsafe(
    text: string,
    params?: unknown[],
  ): Promise<Answer> & {
    /** The server session a statement was written to, or null while it was written to none. */
    readonly state?: unknown
  }
}

type Sql = Session & {
  /** A parameter with an explicit type; type 0 leaves the choice to the server. */
  typed?(value: unknown, type: number): unknown
  begin<T>(fn: (session: Session) => Promise<T>): Promise<T>
  end(opts?: { timeout?: number }): Promise<void>
  listen?(
    channel: string,
    onMessage: (payload: string) => void,
    onReady?: () => void,
  ): Promise<{ unlisten(): Promise<void> }>
}

/**
 * Plain errors rather than KetErrors: the caller did not cause any of these, so HTTP
 * must answer 500 and keep the detail in the server log.
 */
type CodedError = Error & { code: string }
const transactionError = (code: string, message: string, cause?: unknown): CodedError =>
  Object.assign(new Error(message, { cause }), { code })

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code

/** A socket failure, as opposed to an error the server or the driver's encoder reported. */
const isConnectionError = (error: unknown): boolean => {
  const code = codeOf(error)
  return (
    (error as { syscall?: unknown } | null)?.syscall !== undefined ||
    (typeof code === 'string' && /^(CONNECTION_|CONNECT_TIMEOUT)/.test(code))
  )
}

/**
 * How long new statements wait after a connection error.
 *
 * A failing socket emits `error` and, a loop turn later, `close`. In between the
 * driver still hands the connection out: it accepts a query, never sends or rejects
 * it, and after reconnecting waits for that query's answer forever. Every request
 * that retries at once would take a pool member with it, so the adapter lets the
 * close happen first. Nothing waits unless a connection has just failed.
 */
const CLOSE_WINDOW_MS = 10

/**
 * Seconds to wait before reconnecting. The driver's default triples with every failure
 * and counts them across the pool, so one restart that drops ten busy connections
 * makes requests wait up to 20 seconds after the server is back. Same curve, capped.
 */
const reconnectDelay = (failures: number): number =>
  (0.5 + Math.random() / 2) * Math.min(3 ** failures / 100, 1)

/**
 * How PostgreSQL announces that it ended a session: an administrator or a crash, then
 * the idle and transaction timeouts.
 *
 * When that happens during a statement, the driver keeps the notice and rejects the
 * next query that reconnects the same pool member with it. That query was never sent,
 * so it can be issued again instead of failing a request that has nothing to do with
 * the lost session.
 */
const SESSION_ENDED: ReadonlySet<unknown> = new Set(['57P01', '57P02', '57P05', '25P03', '25P04'])

/** Every pool member can hold one stale notice, so a pool's worth of retries clears them all. */
async function withoutStaleNotice<R extends Promise<unknown>>(
  max: number,
  issue: () => R,
  neverSent: (request: R) => boolean,
): Promise<Awaited<R>> {
  for (let retries = max; ; retries -= 1) {
    const request = issue()
    try {
      return await request
    } catch (error) {
      if (!retries || !SESSION_ENDED.has(codeOf(error)) || !neverSent(request)) throw error
    }
  }
}

/** True when the body itself ended the transaction; ROLLBACK TO a savepoint does not. */
function endedByBody(text: string, answer: Answer): boolean {
  // Several statements in one exec() answer with one result each.
  const answers = answer.command === undefined && Array.isArray(answer[0]) ? answer : [answer]
  const commands = answers.map((item) => (item as { command?: string }).command)
  const toSavepoint = text.match(/\brollback\s+(?:(?:work|transaction)\s+)?to\b/gi)?.length ?? 0
  return (
    commands.includes('COMMIT') || commands.filter((command) => command === 'ROLLBACK').length > toSavepoint
  )
}

/**
 * One transaction's hold on one server session.
 *
 * A reserved postgres.js connection is not a session. When the backend dies the
 * driver returns the connection to its pool and may reconnect it, and a reservation
 * is told nothing: its next statement would run outside any transaction on a new
 * session, or be written to a socket that no longer exists, which throws from a timer
 * and ends the process. `sql.begin` is the driver API that reports the close.
 *
 * Its own COMMIT and ROLLBACK are not used. It hides that COMMIT was answered with
 * ROLLBACK, refuses a body that recovered through a savepoint, and sends ROLLBACK to
 * a dead connection when the body fails after the loss. So the callback never
 * settles: it only holds the session, and the driver takes the connection back when
 * the server reports that the transaction is over.
 */
async function leaseSession(sql: Sql, onConnectionError: () => void) {
  let over: CodedError | undefined
  let reportEnd!: (error: Error) => void
  const ended = new Promise<never>((_, reject) => (reportEnd = reject))
  ended.catch(() => {})

  const end = (error: CodedError): CodedError => {
    over ??= error
    reportEnd(over)
    return over
  }
  const endLost = (cause: unknown) =>
    end(
      transactionError(
        'E_TRANSACTION_LOST',
        'the PostgreSQL session ended before its transaction committed; nothing it wrote is stored',
        cause,
      ),
    )

  const session = await new Promise<Session>((resolve, reject) => {
    sql
      .begin((held) => {
        resolve(held)
        return new Promise<never>(() => {})
      })
      .catch((error: unknown) => {
        if (isConnectionError(error)) onConnectionError()
        reject(error)
        endLost(error)
      })
  })

  const send = async (text: string, params?: unknown[]): Promise<Answer> => {
    if (over) throw over
    try {
      // The driver leaves a statement pending when the socket fails before it is
      // written, so the end of the session has to be able to settle it.
      return await Promise.race([session.unsafe(text, params), ended])
    } catch (error) {
      if (isConnectionError(error)) {
        onConnectionError()
        endLost(error)
      }
      throw over ?? error
    }
  }

  return {
    /** Why nothing more may be sent, once the transaction is no longer open. */
    get over() {
      return over
    },
    async statement(text: string, params?: unknown[]): Promise<Answer> {
      const answer = await send(text, params)
      // The driver has taken the connection back, so another request may own it now.
      if (endedByBody(text, answer))
        throw end(
          transactionError(
            'E_TRANSACTION_ENDED',
            'the transaction body sent COMMIT or ROLLBACK itself; return from the body to commit, or throw to roll back',
          ),
        )
      return answer
    },
    finish: (command: 'COMMIT' | 'ROLLBACK') => send(command),
  }
}

type Send = (text: string, params?: unknown[]) => Promise<Answer>

export type PostgresOptions = {
  url?: string
  max?: number
  /** Injected in tests; production resolves the real driver. */
  connect?: (url: string, opts: Record<string, unknown>) => Sql
}

export function postgresAdapter(url = process.env.DATABASE_URL ?? '', opts: PostgresOptions = {}): Adapter {
  let sql: Sql | null = null
  let databaseIdentity: object | undefined
  const max = opts.max ?? 10
  const need = (): Sql => {
    if (!sql) throw new Error('adapter is not open()')
    return sql
  }

  let closing: Promise<void> | undefined
  const onConnectionError = (): void => {
    const turn: Promise<void> = delay(CLOSE_WINDOW_MS).then(() => {
      if (closing === turn) closing = undefined
    })
    closing = turn
  }

  const send: Send = async (text, params = []) => {
    while (closing) await closing
    const sql = need()
    try {
      return await withoutStaleNotice(
        max,
        () => sql.unsafe(text, params.map(bind(sql))),
        (request) => request.state === null,
      )
    } catch (error) {
      if (isConnectionError(error)) onConnectionError()
      throw error
    }
  }

  const introspect = async (send: Send): Promise<Record<string, Record<string, string>>> => {
    const rows = (await send(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`,
    )) as Array<{ table_name: string; column_name: string; data_type: string }>
    const tables: Record<string, Record<string, string>> = {}
    for (const r of rows) (tables[r.table_name] ??= {})[r.column_name] = r.data_type
    return tables
  }

  const scopedAdapter = (statement: Send) => {
    let active = true
    let failure: unknown
    const needActive = (): void => {
      if (!active) throw new Error('transaction-scoped adapter used after its transaction ended')
    }
    const send: Send = async (text, params = []) => {
      needActive()
      try {
        return await statement(text, params.map(bind(need())))
      } catch (error) {
        // 25P02 only repeats that an earlier statement aborted the transaction.
        if (codeOf(error) !== '25P02') failure = error
        throw error
      }
    }
    const afterCommit: Array<() => void> = []
    return {
      adapter: {
        ...a,
        transaction: true,
        afterCommit(callback) {
          needActive()
          afterCommit.push(callback)
        },
        async open() {
          throw new Error('a transaction-scoped adapter is already open')
        },
        async close() {
          throw new Error('a transaction-scoped adapter cannot close its root connection')
        },
        notifications: {
          // pg_notify participates in the transaction on this session;
          // PostgreSQL delivers it only after COMMIT and drops it on ROLLBACK.
          async publish(channel, payload) {
            await send('SELECT pg_notify($1, $2)', [channel, payload])
          },
        },
        async exec(text) {
          await send(text)
        },
        async all(text, params = []) {
          return (await send(text, params)) as Row[]
        },
        async run(text, params = []) {
          const r = await send(text, params)
          return { changes: Number(r.count ?? r.length ?? 0) }
        },
        async tx() {
          needActive()
          throw new Error('nested transactions are not supported')
        },
        async introspect() {
          return introspect(send)
        },
      } satisfies Adapter,
      deactivate: () => {
        active = false
      },
      afterCommit,
      /** The statement error that aborted the transaction, when COMMIT reports a rollback. */
      get failure() {
        return failure
      },
    }
  }

  const a: Adapter = {
    name: 'postgres',
    get databaseIdentity() {
      return databaseIdentity
    },

    async open() {
      if (!url) throw new Error('postgresAdapter needs a connection URL (or DATABASE_URL)')
      const connect =
        opts.connect ??
        ((u, o) => {
          // Dynamic so the optional dependency is only required when actually used.
          throw new Error(
            `postgres driver not loaded; pass opts.connect or install "postgres" (${u}, ${JSON.stringify(o)})`,
          )
        })
      if (opts.connect) {
        sql = connect(url, { max })
        databaseIdentity = {}
        return
      }
      const mod = await import('postgres')
      const factory = (mod.default ?? mod) as unknown as (u: string, o: Record<string, unknown>) => Sql
      sql = factory(url, { max, onnotice: () => {}, types: TEXT_DATES, backoff: reconnectDelay })
      databaseIdentity = {}
    },

    async close() {
      await sql?.end({ timeout: 5 })
      sql = null
      databaseIdentity = undefined
    },
    async exec(text) {
      await send(text)
    },
    async all(text, params = []) {
      return (await send(text, params)) as Row[]
    },
    async run(text, params = []) {
      const r = await send(text, params)
      return { changes: Number(r.count ?? r.length ?? 0) }
    },
    notifications: {
      async publish(channel, payload) {
        await send('SELECT pg_notify($1, $2)', [channel, payload])
      },
      async subscribe(channel, onMessage, onReady) {
        const listen = need().listen
        if (!listen) throw new Error('this injected postgres handle does not support LISTEN')
        // postgres.js owns a dedicated listener connection and reconnects it. Its
        // onReady callback also runs after a reconnect, so the worker drains any
        // notifications missed during the gap.
        const request = await listen.call(need(), channel, onMessage, onReady)
        return () => request.unlisten()
      },
    },

    // BEGIN, the body and COMMIT share one session or the transaction rejects, and
    // success means COMMIT was answered with COMMIT.
    async tx<T>(fn: (tx: Adapter) => Promise<T>) {
      while (closing) await closing
      const sql = need()
      const lease = await withoutStaleNotice(
        max,
        () => leaseSession(sql, onConnectionError),
        () => true,
      )
      const scoped = scopedAdapter(lease.statement)
      let result: T
      try {
        result = await fn(scoped.adapter)
      } catch (e) {
        scoped.deactivate()
        await lease.finish('ROLLBACK').catch(() => {})
        throw e
      }
      scoped.deactivate()
      if (lease.over) throw lease.over
      const answer = await lease.finish('COMMIT').catch((error: unknown) => {
        if (!lease.over) throw error
        throw transactionError(
          'E_COMMIT_UNKNOWN',
          'the PostgreSQL session ended while COMMIT was in flight; the transaction may or may not be stored',
          lease.over.cause,
        )
      })
      // PostgreSQL answers COMMIT with ROLLBACK if a statement failed and the body caught it.
      if (answer.command === 'ROLLBACK')
        throw transactionError(
          'E_TRANSACTION_ROLLED_BACK',
          'PostgreSQL rolled the transaction back because a statement in it had failed; nothing it wrote is stored',
          scoped.failure,
        )
      for (const callback of scoped.afterCommit) callback()
      return result
    },

    quoteIdent(n) {
      return `"${String(n).replace(/"/g, '""')}"`
    },
    columnSql(c) {
      return SQL[c.base] ?? 'TEXT'
    },

    async introspect() {
      return introspect(send)
    },
  }

  return assertAdapter(a)
}
