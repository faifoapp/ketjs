import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const path = process.argv[2]
assert(path, 'Usage: node bench/service-rpc/summary.mjs path/to/report.json')
const report = JSON.parse(await readFile(path, 'utf8'))
assert(
  report.completedAt && report.cleanupCompleted,
  'Expected a completed benchmark report and successful cleanup',
)
const rows = new Map()
for (const trial of report.trials) {
  const key = [trial.workload, trial.rate, trial.protocol].join('|')
  if (!rows.has(key)) rows.set(key, [])
  rows.get(key).push(trial)
}

const p99TargetMs = 25
const lossTarget = 0.01
const fmt = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(1))
function spread(items, select) {
  const values = items
    .map(select)
    .filter((value) => value !== null && value !== undefined)
    .sort((a, b) => a - b)
  if (!values.length) return '—'
  const midpoint = (values.length - 1) / 2
  const median = (values[Math.floor(midpoint)] + values[Math.ceil(midpoint)]) / 2
  return `${fmt(median)} [${fmt(values[0])}–${fmt(values.at(-1))}]`
}
console.log(
  `Illustrative SLO: p99 ≤ ${p99TargetMs} ms and loss ≤ ${lossTarget * 100}% in every repeat. ` +
    'Loss includes unsent slots, RPC errors and replies outside the offered window. Cells show median [min–max].\n',
)
console.log(
  '| Workload | Offered/s | Transport | Good/s | E2E p99 ms | Loss % | RPC errors | Receiver CPU % of one core | SLO |',
)
console.log('| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |')
for (const group of rows.values()) {
  const { workload, rate, protocol } = group[0]
  const loss = ({ summary }) => 1 - summary.successInWindow / summary.offered
  const enough = group.every(({ summary }) => !summary.p99InsufficientSamples)
  const tests = group.some((trial) => loss(trial) > lossTarget)
    ? 'miss (loss)'
    : !enough
      ? 'weak p99'
      : group.some(({ summary }) => summary.endToEndMs.p99 > p99TargetMs)
        ? 'miss (latency)'
        : 'met'
  console.log(
    `| ${workload} | ${rate} | ${protocol} | ${spread(group, ({ summary }) => summary.successPerSecond)} | ` +
      `${spread(group, ({ summary }) => summary.endToEndMs.p99)}${enough ? '' : ' *'} | ` +
      `${spread(group, (trial) => loss(trial) * 100)} | ` +
      `${spread(group, ({ summary }) => summary.timeouts + summary.otherCallErrors)} | ` +
      `${spread(group, ({ server }) => (100 * server.cpuMs) / server.elapsedMs)} | ${tests} |`,
  )
}
console.log(
  '\n* At least one repeat had fewer than 1,000 successful samples. Never pool short repeats to hide this flag.',
)
