import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

test('summary accepts exactly 1% loss and rejects the next lost call', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ket-rpc-summary-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'report.json')
  const trials = [1980, 1979].map((successInWindow) => ({
    workload: `in-window-${successInWindow}`,
    rate: 2000,
    protocol: 'http-json',
    summary: {
      offered: 2000,
      successInWindow,
      successPerSecond: successInWindow,
      endToEndMs: { p99: 10 },
      p99InsufficientSamples: false,
      timeouts: 0,
      otherCallErrors: 0,
    },
    server: { cpuMs: 100, elapsedMs: 1000 },
  }))
  await writeFile(path, JSON.stringify({ completedAt: '2026-12-10', cleanupCompleted: true, trials }))
  const script = fileURLToPath(new URL('./summary.mjs', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [script, path])
  assert.match(stdout, /^\| in-window-1980 .* \| met \|$/m)
  assert.match(stdout, /^\| in-window-1979 .* \| miss \(loss\) \|$/m)
})
