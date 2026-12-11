import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
export const withoutPgEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')))

export async function disposablePostgres() {
  const directory = await mkdtemp('/tmp/ket-rpc-')
  const data = join(directory, 'data')
  const run = (name, ...args) =>
    exec(process.env.PG_BIN ? join(process.env.PG_BIN, name) : name, args, {
      env: withoutPgEnv(),
      timeout: 40_000,
    })
  const ctl = (...args) => run('pg_ctl', '-D', data, '-w', '-t', '30', ...args)
  const close = async () => {
    if (existsSync(join(data, 'postmaster.pid'))) await ctl('stop', '-m', 'fast')
    await rm(directory, { recursive: true, force: true })
  }
  try {
    await run('initdb', '-D', data, '--auth=trust', '--username=bench', '--locale=C', '--encoding=UTF8')
    await ctl(
      'start',
      '-l',
      join(directory, 'postgres.log'),
      '-o',
      `-c listen_addresses='' -c unix_socket_directories=${directory} -c unix_socket_permissions=0700`,
    )
    const pid = Number((await readFile(join(data, 'postmaster.pid'), 'utf8')).split('\n')[0])
    const sql = (statement, database = 'postgres') =>
      run(
        'psql',
        '-X',
        '-v',
        'ON_ERROR_STOP=1',
        '-qAt',
        '-h',
        directory,
        '-p',
        '5432',
        '-U',
        'bench',
        '-d',
        database,
        '-c',
        statement,
      )
    return {
      directory,
      pid,
      url: 'postgres:///trial?application_name=ket-rpc-benchmark&connect_timeout=3',
      env: { PGHOST: directory, PGUSER: 'bench', PGPORT: '5432' },
      version: (await sql('SHOW server_version')).stdout.trim(),
      settings: (
        await sql(
          "SELECT json_object_agg(name,setting) FROM pg_settings WHERE name IN ('fsync','synchronous_commit','shared_buffers','max_connections')",
        )
      ).stdout.trim(),
      create: () => sql('CREATE DATABASE trial'),
      drop: () => sql('DROP DATABASE trial'),
      async auditWrites() {
        const { stdout } = await sql(
          `
          SELECT json_build_object(
            'measured', count(*) FILTER (WHERE id LIKE 'measured-%'),
            'warm', count(*) FILTER (WHERE id LIKE 'warm-%'),
            'probe', count(*) FILTER (WHERE id LIKE 'probe-%'),
            'receipts', (SELECT count(*) FROM ket_idem WHERE state = 'done')
          ) FROM catalogue_item
        `,
          'trial',
        )
        return JSON.parse(stdout)
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

// Process CPU clocks, not instantaneous percentages. Backends must survive both samples.
async function pgCpuSnapshot(postmaster) {
  const { stdout } = await exec('ps', ['-ax', '-o', 'pid=,ppid=,time='], { timeout: 5000 })
  const times = new Map()
  for (const line of stdout.trim().split('\n')) {
    const [pid, parent, time] = line.trim().split(/\s+/)
    if (Number(pid) !== postmaster && Number(parent) !== postmaster) continue
    const seconds = time
      .replace('-', ':')
      .split(':')
      .reverse()
      .reduce((sum, part, i) => sum + Number(part) * [1, 60, 3600, 86400][i], 0)
    times.set(pid, seconds * 1000)
  }
  return times
}

export async function collectPgCpu(pid) {
  const before = await pgCpuSnapshot(pid)
  return async () => {
    const after = await pgCpuSnapshot(pid)
    let cpuMs = 0
    for (const [processId, end] of after) cpuMs += end - (before.get(processId) ?? 0)
    return {
      cpuMs,
      exitedProcesses: [...before.keys()].filter((key) => !after.has(key)).length,
      processes: after.size,
    }
  }
}
