import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http2'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { bootDeployment } from '@faifoapp/ketjs'
import { createServiceRpcConnect } from '@faifoapp/ketjs/service-rpc-connect'
import { receiver, seed, tenant } from './workload.mjs'

assert(process.send, 'Start the benchmark with run.mjs')
const database = process.argv[2]
let db = { calls: 0, totalMs: 0, maxMs: 0 }
const { deployment, selected } = receiver(database, (elapsed) => {
  db.calls++
  db.totalMs += elapsed
  db.maxMs = Math.max(db.maxMs, elapsed)
})
const app = await bootDeployment(deployment, { port: 0, env: { KET_LOG: 'null', HOST: '127.0.0.1' } })
const h2 = createServer(
  createServiceRpcConnect({ experiment: true, dispatcher: app.serviceRpc, bindings: selected }),
)
const sessions = new Set()
let opened = 0
h2.on('session', (session) => {
  opened++
  sessions.add(session)
  session.on('error', () => {})
  session.once('close', () => sessions.delete(session))
})

let closing
const close = () => {
  closing ??= (async () => {
    for (const session of sessions) session.close()
    await Promise.all([new Promise((resolve) => h2.close(resolve)), app.close()])
    if (process.connected) process.disconnect()
  })()
  return closing
}
process.once('disconnect', () => void close())
process.once('SIGTERM', () => void close())
try {
  if (database) await seed(app)
  h2.listen(0, '127.0.0.1')
  await once(h2, 'listening')
} catch (error) {
  await close()
  throw error
}

const eventLoop = monitorEventLoopDelay({ resolution: 10 })
let initial
let rss
let rssTimer
const updateRss = () => {
  rss = Math.max(rss, process.memoryUsage.rss())
}
async function respond(op) {
  if (op === 'start') {
    db = { calls: 0, totalMs: 0, maxMs: 0 }
    rss = process.memoryUsage.rss()
    eventLoop.reset()
    eventLoop.enable()
    rssTimer = setInterval(updateRss, 100).unref()
    initial = { at: performance.now(), elu: performance.eventLoopUtilization(), cpu: process.cpuUsage() }
    return null
  }
  if (op === 'stop') {
    const elapsedMs = performance.now() - initial.at
    const cpu = process.cpuUsage(initial.cpu)
    const elu = performance.eventLoopUtilization(initial.elu)
    eventLoop.disable()
    clearInterval(rssTimer)
    updateRss()
    return {
      elapsedMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      rssPeakBytes: rss,
      elu: elu.utilization,
      eventLoopP99Ms: eventLoop.count ? eventLoop.percentile(99) / 1e6 : null,
      h2Connections: opened,
      dbHandler: db,
    }
  }
  if (op === 'audit') {
    return app.tenants.with(tenant, async ({ adapter }) => {
      const [stats] = await adapter.all(`
        SELECT count(*) FILTER (WHERE id LIKE 'measured-%')::int AS measured,
               count(*) FILTER (WHERE id LIKE 'warm-%')::int AS warm,
               count(*) FILTER (WHERE id LIKE 'probe-%')::int AS probe
        FROM catalogue_item
      `)
      return stats
    })
  }
  throw new Error('Unexpected benchmark control operation')
}
process.on('message', async ({ op, request }) => {
  try {
    if (op === 'close') return await close()
    const result = await respond(op)
    process.send?.({ request, result })
  } catch (error) {
    process.send?.({ request, error: String(error) })
  }
})
process.send({ ready: { http: app.port, h2: h2.address().port } })
