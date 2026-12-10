import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

const microseconds = (ms) => Math.round(ms * 1000)
export const matches = (result, expected) =>
  result?.id === expected.id && result?.payload === expected.payload
const nearest = (sorted, p) => (sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] / 1000 : null)
const percentiles = (values) => {
  const sorted = values.sort((a, b) => a - b)
  return { p50: nearest(sorted, 0.5), p95: nearest(sorted, 0.95), p99: nearest(sorted, 0.99) }
}

// Sample i is scheduled at i / rate. Each slot yields one raw row, even when never sent.
export async function measure({
  rate,
  durationMs,
  concurrency,
  call,
  request,
  signal,
  completeSchedule = false,
}) {
  const samples = new Array(Math.ceil((rate * durationMs) / 1000))
  const cpuBefore = process.cpuUsage()
  const eluBefore = performance.eventLoopUtilization()
  const start = performance.now()
  const pending = new Set()
  let highWater = 0
  let next = 0
  const schedule = (index) => (index * 1000) / rate
  const send = (index) => {
    const input = request(index)
    const sent = performance.now()
    const lateness = microseconds(sent - start - schedule(index))
    const pendingCall = (async () => {
      const result = await call(input)
      const elapsed = microseconds(performance.now() - sent)
      const code = result?.code ?? (matches(result, input.expected) ? 'ok' : 'response_mismatch')
      samples[index] = [code, lateness, elapsed]
    })().catch(() => {
      samples[index] = ['client_exception', lateness, microseconds(performance.now() - sent)]
    })
    pending.add(pendingCall)
    highWater = Math.max(highWater, pending.size)
    void pendingCall.then(() => pending.delete(pendingCall))
  }
  try {
    while (next < samples.length) {
      signal?.throwIfAborted()
      // Warm-up has no measured window. Preserve the same number of unique warm-up
      // calls even if the window slips, and drain them before starting measurement.
      if (completeSchedule && pending.size >= concurrency) {
        await Promise.race(pending)
        continue
      }
      const elapsed = performance.now() - start
      if (elapsed < schedule(next)) {
        await sleep(Math.max(1, Math.min(10, schedule(next) - elapsed)), undefined, { signal })
        continue
      }
      const latestDue = Math.min(samples.length - 1, Math.floor((elapsed * rate) / 1000))
      while (next <= latestDue) {
        if (completeSchedule && pending.size >= concurrency) break
        const index = next++
        if (!completeSchedule && performance.now() - start >= durationMs)
          samples[index] = ['missed_window', null, null]
        else if (pending.size >= concurrency) samples[index] = ['client_cap', null, null]
        else send(index)
      }
    }
    await sleep(Math.max(0, durationMs - (performance.now() - start)), undefined, { signal })
  } finally {
    await Promise.all(pending)
  }
  const elapsedMs = performance.now() - start
  const cpu = process.cpuUsage(cpuBefore)
  const elu = performance.eventLoopUtilization(eluBefore)
  return {
    samples,
    highWater,
    elapsedMs,
    client: {
      cpuMs: (cpu.user + cpu.system) / 1000,
      elu: elu.utilization,
      rssBytes: process.memoryUsage.rss(),
    },
  }
}

export function summarize(result, rate, durationMs) {
  const counts = {}
  const endToEnd = []
  const wire = []
  const late = []
  let successInWindow = 0
  for (const [index, [status, dispatchUs, wireUs]] of result.samples.entries()) {
    counts[status] = (counts[status] ?? 0) + 1
    if (dispatchUs === null) continue
    late.push(dispatchUs)
    if (status !== 'ok') continue
    wire.push(wireUs)
    const e2e = dispatchUs + wireUs
    if (e2e + (index * 1e6) / rate < durationMs * 1000) successInWindow++
    endToEnd.push(e2e)
  }
  const offered = result.samples.length
  const submitted = late.length
  const success = wire.length
  return {
    offered,
    offeredPerSecond: offered / (durationMs / 1000),
    submitted,
    submittedPerSecond: submitted / (durationMs / 1000),
    success,
    successInWindow,
    successPerSecond: successInWindow / (durationMs / 1000),
    drainedSuccessPerSecond: success / (result.elapsedMs / 1000),
    lossFraction: (offered - success) / offered,
    notSubmitted: offered - submitted,
    timeouts: counts.deadline_exceeded ?? 0,
    otherCallErrors: submitted - success - (counts.deadline_exceeded ?? 0),
    counts,
    endToEndMs: percentiles(endToEnd),
    wireMs: percentiles(wire),
    dispatchLatenessMs: percentiles(late),
    p99InsufficientSamples: success < 1000,
  }
}
