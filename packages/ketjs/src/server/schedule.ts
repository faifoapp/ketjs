// Claiming a due tick, which is the one part a queue cannot help with.
//
// A schedule does not run anything: it decides that a tick is due and enqueues the
// ordinary job, which then goes through the machinery that already exists — leases,
// retries, timeouts, abort signals, records. That reuse is why this file is short.
//
// Several worker replicas looking at one schedule at the same moment must still
// produce exactly one run. The queue's `uniqueKey` is not enough: it holds only
// while a job is live and is released the moment one completes, so a tick that
// finished an hour ago would be enqueued again. The claim is therefore durable and
// monotonic — one row per job per tenant database holding the last tick anybody
// enqueued, moved forward with a compare-and-set. Whoever's update changes a row
// won, and there is no leader to elect.

import { prepareMysqlSchedules } from '../data/mysql-migrations.ts'
import { tickAt, ticksBetween } from '../kernel/schedule.ts'
import type { Adapter, JobSchedule, Manifest } from '../types.ts'
import { oncePerDatabase } from './system-schema.ts'

// Text columns and no types either adapter spells differently, so one statement
// serves SQLite and PostgreSQL — the same reason ket_job stores its timestamps as
// ISO text. MySQL creates its typed table outside any transaction instead.
const DDL = `
CREATE TABLE IF NOT EXISTS ket_schedule (
  job        TEXT PRIMARY KEY,
  last_tick  TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`

const preparePortable = oncePerDatabase(async (target) => {
  await target.run(DDL, [])
})

const prepare = (adapter: Adapter): Promise<void> =>
  adapter.name === 'mysql' ? prepareMysqlSchedules(adapter) : preparePortable(adapter)

type Clock = { now: Date; timezone: string }

const scheduledJobs = (manifest: Manifest) =>
  Object.entries(manifest.jobs).filter(([, meta]) => meta.schedule)

export type ScheduleClaim = { job: string; tick: string; skipped: number }

/**
 * The scheduled jobs that claimDue would move. One read and no lock, so a sweep
 * with nothing due opens no transaction; claimDue still decides who wins.
 */
export async function dueSchedules(adapter: Adapter, manifest: Manifest, o: Clock): Promise<string[]> {
  const scheduled = scheduledJobs(manifest)
  if (!scheduled.length) return []
  await prepare(adapter)
  const rows = await adapter.all('SELECT job, last_tick FROM ket_schedule', [])
  const last = new Map(rows.map((row) => [String(row.job), String(row.last_tick)]))
  return scheduled
    .filter(([job, meta]) => (last.get(job) ?? '') < tickAt(meta.schedule as JobSchedule, o.now, o.timezone))
    .map(([job]) => job)
}

/**
 * Move every due schedule forward in one tenant database, and say which moved.
 *
 * The caller enqueues what comes back, and passes a transaction so that the claim
 * and the enqueue commit together: claimed on its own, a tick whose enqueue then
 * fails is lost.
 */
export async function claimDue(adapter: Adapter, manifest: Manifest, o: Clock): Promise<ScheduleClaim[]> {
  const scheduled = scheduledJobs(manifest)
  if (!scheduled.length) return []
  await prepare(adapter)

  const claims: ScheduleClaim[] = []
  const pg = adapter.name === 'postgres'
  const mysql = adapter.name === 'mysql'
  const p = (n: number) => (pg ? `$${n}` : '?')
  // The first sight of a schedule. MySQL has no ON CONFLICT; its primary key
  // rejects the second replica's row, which counts as "someone got there first".
  const insert = async (job: string, tick: string, at: string): Promise<number> => {
    if (!mysql)
      return (
        await adapter.run(
          `INSERT INTO ket_schedule (job, last_tick, updated_at) VALUES (${p(1)}, ${p(2)}, ${p(3)})
           ON CONFLICT DO NOTHING`,
          [job, tick, at],
        )
      ).changes
    try {
      return (
        await adapter.run('INSERT INTO ket_schedule (job, last_tick, updated_at) VALUES (?, ?, ?)', [
          job,
          tick,
          new Date(at),
        ])
      ).changes
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'ER_DUP_ENTRY') return 0
      throw error
    }
  }
  for (const [job, meta] of scheduled) {
    const schedule = meta.schedule as JobSchedule
    const tick = tickAt(schedule, o.now, o.timezone)
    const at = o.now.toISOString()

    const rows = await adapter.all(`SELECT last_tick FROM ket_schedule WHERE job = ${p(1)}`, [job])
    // A schedule seen for the first time does not fire for the tick it happened to
    // start inside: nobody asked for a run at deploy time, and a nightly job that
    // fires the moment it is installed is a surprise at the worst moment.
    if (rows[0] === undefined) {
      await insert(job, tick, at)
      continue
    }
    const last = String(rows[0].last_tick)
    if (last >= tick) continue

    const moved = await adapter.run(
      `UPDATE ket_schedule SET last_tick = ${p(1)}, updated_at = ${p(2)}
       WHERE job = ${p(3)} AND last_tick = ${p(4)}`,
      [tick, mysql ? new Date(at) : at, job, last],
    )
    // Lost the compare-and-set: another replica claimed this tick. That is the
    // whole mutual exclusion, and losing it is the normal case rather than a fault.
    if (moved.changes === 0) continue
    claims.push({ job, tick, skipped: ticksBetween(schedule, last, tick) })
  }
  return claims
}
