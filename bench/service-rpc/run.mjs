import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { arch, availableParallelism, cpus, loadavg, platform, release, totalmem } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { matches, measure, summarize } from './measure.mjs'
import { collectPgCpu, disposablePostgres } from './postgres.mjs'
import { withTrial } from './trial.mjs'
import {
  fixture,
  maxInFlight,
  postgresPool,
  protocols,
  receiverTimeoutMs,
  seedCount,
  workloads,
} from './workload.mjs'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const defaults = {
  rates: '200,1500,12000',
  duration: '3000',
  repeats: '3',
  concurrency: '64',
  workloads: Object.keys(workloads).join(','),
  output: '.artifacts/benchmarks',
}
const { values } = parseArgs({
  options: Object.fromEntries(
    Object.entries(defaults).map(([key, value]) => [key, { type: 'string', default: value }]),
  ),
})
function integer(value, min, max) {
  const parsed = Number(value)
  assert(
    Number.isSafeInteger(parsed) && parsed >= min && parsed <= max,
    `Expected integer in [${min}, ${max}]`,
  )
  return parsed
}
const config = {
  rates: values.rates.split(',').map((value) => integer(value, 1, 100_000)),
  durationMs: integer(values.duration, 100, 60_000),
  repeats: integer(values.repeats, 1, 30),
  concurrency: integer(values.concurrency, 1, maxInFlight),
  workloads: values.workloads.split(','),
  warm: { rate: 200, durationMs: 1000 },
  timeoutMs: 1000,
  receiverTimeoutMs,
  maxInFlight,
  postgresPool,
  seedCount,
}
assert(
  config.workloads.every((workload) => Object.hasOwn(workloads, workload)),
  'Unknown benchmark workload',
)
assert(new Set(config.workloads).size === config.workloads.length, 'Duplicate workload')
assert(new Set(config.rates).size === config.rates.length, 'Duplicate rate')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const lock = JSON.parse(await readFile(new URL('../../package-lock.json', import.meta.url), 'utf8'))
const version = (name) => lock.packages[`node_modules/${name}`].version
const report = {
  schema: 1,
  startedAt: new Date().toISOString(),
  argv: process.argv.slice(2),
  config,
  workloadDefinitions: Object.fromEntries(config.workloads.map((key) => [key, workloads[key]])),
  environment: {
    ketjsVersion: JSON.parse(
      await readFile(new URL('../../packages/ketjs/package.json', import.meta.url), 'utf8'),
    ).version,
    head: git('rev-parse', 'HEAD'),
    cleanAtStart: !git('status', '--porcelain'),
    httpAdapter: git(
      'log',
      '-1',
      '--format=%H',
      '--',
      'packages/ketjs/src/server/service-rpc-http.ts',
      'packages/ketjs/src/server/service-rpc-client.ts',
    ),
    connectAdapter: git(
      'log',
      '-1',
      '--format=%H',
      '--',
      'packages/ketjs/src/server/service-rpc-connect.ts',
      'packages/ketjs/src/server/service-rpc-protobuf.ts',
    ),
    dependencies: Object.fromEntries(
      [
        '@bufbuild/protobuf',
        '@connectrpc/connect',
        '@connectrpc/connect-node',
        '@grpc/grpc-js',
        '@grpc/proto-loader',
        'postgres',
      ].map((name) => [name, version(name)]),
    ),
    node: process.version,
    undici: process.versions.undici,
    platform: platform(),
    arch: arch(),
    kernel: release(),
    hostCpu: cpus()[0].model,
    logicalCpus: cpus().length,
    availableParallelism: availableParallelism(),
    hostRamBytes: totalmem(),
    loadavgStart: loadavg(),
    topology:
      'Two Node processes and private PostgreSQL on the same host. RPC loopback, no TLS. PostgreSQL Unix socket.',
  },
  rawSampleColumns: ['outcome', 'dispatchLatenessUs', 'callLatencyUs'],
  trials: [],
}
const controller = new AbortController()
process.once('SIGINT', () => controller.abort(new Error('Interrupted by SIGINT')))
process.once('SIGTERM', () => controller.abort(new Error('Interrupted by SIGTERM')))
await mkdir(values.output, { recursive: true })
const output = await mkdtemp(join(values.output, 'service-rpc-'))
console.log(`Benchmark output: ${output}`)
let postgres
try {
  if (config.workloads.some((workload) => workloads[workload].postgres)) {
    postgres = await disposablePostgres()
    report.environment.postgres = { version: postgres.version, settings: JSON.parse(postgres.settings) }
  }
  for (let run = 0; run < config.repeats; run++) {
    for (const [workloadIndex, workload] of config.workloads.entries()) {
      for (const [loadIndex, rate] of config.rates.entries()) {
        const offset = (run + workloadIndex + loadIndex) % protocols.length
        for (let order = 0; order < protocols.length; order++) {
          controller.signal.throwIfAborted()
          const protocol = protocols[(offset + order) % protocols.length]
          const database = workloads[workload].postgres ? postgres : null
          const trial = await withTrial(
            {
              protocol,
              postgres: database,
              timeoutMs: config.timeoutMs,
              async afterClose(trial) {
                if (workload !== 'pg-command') return
                const writes = await database.auditWrites()
                assert.equal(writes.probe, config.concurrency)
                assert.equal(writes.warm, trial.warm.success)
                assert.equal(writes.receipts, writes.probe + writes.warm + writes.measured)
                const { success, submitted } = trial.summary
                assert(
                  writes.measured >= success && writes.measured <= submitted,
                  'Measured command acknowledgements and stored rows disagree',
                )
                trial.writes = writes
              },
            },
            async ({ caller, control }) => {
              const prime = await Promise.all(
                Array.from({ length: config.concurrency }, async (_, index) => {
                  const input = fixture(workload, index, 'probe')
                  return matches(await caller.call(input), input.expected)
                }),
              )
              assert(prime.every(Boolean), `${workload}/${protocol}: connection priming failed`)
              const phase = (phaseName, plan) =>
                measure({
                  ...plan,
                  concurrency: config.concurrency,
                  call: caller.call,
                  request: (index) => fixture(workload, index, phaseName),
                  signal: controller.signal,
                  completeSchedule: phaseName === 'warm',
                })
              const warm = await phase('warm', config.warm)
              const warmSummary = summarize(warm, config.warm.rate, config.warm.durationMs)
              assert.equal(
                warmSummary.success,
                warmSummary.offered,
                `Warm-up did not validate for ${workload}/${protocol}: ${JSON.stringify(warmSummary.counts)}`,
              )
              const httpConnectionsWarm = caller.connections?.() ?? null
              const pgCpu = database ? await collectPgCpu(database.pid) : null
              await control('start')
              const result = await phase('measured', { rate, durationMs: config.durationMs })
              const server = await control('stop')
              const pg = await pgCpu?.()
              const summary = summarize(result, rate, config.durationMs)
              assert(
                !summary.counts.response_mismatch && !summary.counts.client_exception,
                'A response mismatch or client exception invalidated this trial',
              )
              return {
                result,
                summary,
                server,
                pg,
                warm: { ...warmSummary, elapsedMs: warm.elapsedMs },
                connections: {
                  httpConnectionsWarm,
                  httpConnectionsTotal: caller.connections?.() ?? null,
                  h2ConnectionsTotal: server.h2Connections,
                },
              }
            },
          )
          const rawPath = `r${run + 1}-${workload}-${rate}-${protocol}.json.gz`
          const bytes = gzipSync(JSON.stringify(trial.result.samples))
          await writeFile(join(output, rawPath), bytes)
          report.trials.push({
            repeat: run + 1,
            workload,
            rate,
            order: order + 1,
            protocol,
            rawPath,
            rawSha256: sha256(bytes),
            warm: trial.warm,
            measurementMsWithDrain: trial.result.elapsedMs,
            concurrencyHighWater: trial.result.highWater,
            client: trial.result.client,
            summary: trial.summary,
            server: trial.server,
            pg: trial.pg,
            writes: trial.writes,
            connections: trial.connections,
          })
          console.log(
            `r${run + 1} ${workload} @ ${rate}/s ${protocol}: ${trial.summary.successPerSecond.toFixed(1)}/s, ` +
              `${trial.summary.notSubmitted} not sent, ${trial.summary.timeouts + trial.summary.otherCallErrors} call errors`,
          )
        }
      }
    }
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2))
  }
  report.completedAt = new Date().toISOString()
} finally {
  try {
    await postgres?.close()
    report.cleanupCompleted = true
  } finally {
    report.environment.loadavgEnd = loadavg()
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2))
  }
}
