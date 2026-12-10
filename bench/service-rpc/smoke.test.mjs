import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createCaller } from './clients.mjs'
import { matches, measure, summarize } from './measure.mjs'
import { disposablePostgres } from './postgres.mjs'
import { withTrial } from './trial.mjs'
import { fixture, protocols } from './workload.mjs'

const connectionError = (port) =>
  new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('error', resolve)
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error('Trial receiver still accepting connections'))
    })
  })

test('recorder keeps validated success, RPC errors and unsent slots separate', async () => {
  const request = (index) => fixture('echo-small', index, 'smoke')
  let calls = 0
  const result = await measure({
    rate: 2000,
    durationMs: 150,
    concurrency: 1,
    request,
    async call({ expected }) {
      await delay(10)
      calls++
      if (calls === 2) return { code: 'deadline_exceeded' }
      if (calls === 3) return { code: 'permission_denied' }
      if (calls === 4) return { ...expected, payload: 'invalid' }
      return expected
    },
  })
  const summary = summarize(result, 2000, 150)
  assert.equal(summary.offered, 300)
  assert.equal(summary.submitted, calls)
  assert.equal(summary.success, calls - 3)
  assert.equal(summary.timeouts, 1)
  assert.equal(summary.otherCallErrors, 2)
  assert.equal(summary.counts.response_mismatch, 1)
  assert(summary.counts.client_cap > 0)
  assert(summary.p99InsufficientSamples)
  assert(summary.endToEndMs.p99 >= summary.wireMs.p99)
})

test('warm-up drains every planned request once even when pacing overruns', async () => {
  const ids = new Set()
  const result = await measure({
    rate: 1000,
    durationMs: 5,
    concurrency: 1,
    completeSchedule: true,
    request: (index) => fixture('pg-command', index, 'warm'),
    async call({ expected }) {
      assert(!ids.has(expected.id))
      ids.add(expected.id)
      await delay(6)
      return expected
    },
  })
  assert.deepEqual(summarize(result, 1000, 5).counts, { ok: 5 })
  assert.equal(result.highWater, 1)
  assert.equal(ids.size, 5)
})

test('three real wire clients preserve projection and scope; replay is not a second write; trial resources close', async () => {
  const postgres = await disposablePostgres()
  try {
    for (const protocol of protocols) {
      const ports = await withTrial(
        {
          protocol,
          postgres,
          timeoutMs: 1000,
          async afterClose() {
            assert.deepEqual(await postgres.auditWrites(), { probe: 2, measured: 0, warm: 0, receipts: 2 })
          },
        },
        async ({ caller, ports }) => {
          const command = fixture('pg-command', 0, 'probe')
          const denied = createCaller(protocol, ports, 1000, 'invalid-fixture-token')
          try {
            assert.deepEqual(await denied.call(command), { code: 'unauthenticated' })
          } finally {
            denied.close()
          }
          assert(matches(await caller.call(command), command.expected))
          assert(matches(await caller.call(command), command.expected))
          const final = fixture('pg-command', 1, 'probe')
          assert(matches(await caller.call(final), final.expected))
          for (const workload of ['echo-small', 'echo-representative', 'pg-read']) {
            const sample = fixture(workload, 0, 'smoke')
            assert(matches(await caller.call(sample), sample.expected))
          }
          const foreignCompany = { ...fixture('pg-read', 0, 'smoke'), input: { id: 'shadow-item' } }
          assert(
            (await caller.call(foreignCompany)).code,
            'Cross-company row must not escape in the projection',
          )
          return ports
        },
      )
      assert.equal((await connectionError(ports.h2)).code, 'ECONNREFUSED')
      assert.equal((await connectionError(ports.http)).code, 'ECONNREFUSED')
    }
  } finally {
    await postgres.close()
  }
  await assert.rejects(access(postgres.directory), { code: 'ENOENT' })
})
