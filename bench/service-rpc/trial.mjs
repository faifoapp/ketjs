import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createCaller } from './clients.mjs'
import { withoutPgEnv } from './postgres.mjs'

export async function withTrial({ protocol, postgres, timeoutMs, afterClose }, work) {
  if (postgres) await postgres.create()
  let child
  let caller
  let exited
  let outcome
  let finished = false
  try {
    child = fork(fileURLToPath(new URL('./server.mjs', import.meta.url)), postgres ? [postgres.url] : [], {
      env: { ...withoutPgEnv(), ...postgres?.env },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    exited = once(child, 'exit')
    // Attach a handler immediately, including for a spawn error before readiness.
    void exited.catch(() => {})
    const first = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(20_000) }).then(([message]) => message),
      exited.then(([code, signal]) => {
        throw new Error(`Receiver exited before ready (${code ?? signal})`)
      }),
    ])
    assert(first.ready, 'Receiver did not send readiness ports')
    const ports = first.ready
    caller = createCaller(protocol, ports, timeoutMs)
    let sequence = 0
    outcome = await work({
      caller,
      ports,
      pid: child.pid,
      control(op) {
        return new Promise((resolve, reject) => {
          const request = ++sequence
          const onExit = () => finish(new Error(`Receiver exited before ${op}`))
          const onMessage = (message) => {
            if (message.request === request)
              finish(message.error ? new Error(message.error) : null, message.result)
          }
          const timer = setTimeout(() => finish(new Error(`Receiver control call timed out (${op})`)), 10_000)
          function finish(error, result) {
            clearTimeout(timer)
            child.off('message', onMessage)
            child.off('exit', onExit)
            if (error) reject(error)
            else resolve(result)
          }
          child.once('exit', onExit)
          child.on('message', onMessage)
          child.send({ op, request }, (error) => {
            if (error) finish(error)
          })
        })
      },
    })
    finished = true
    return outcome
  } finally {
    caller?.close()
    try {
      if (child?.connected) child.disconnect()
      if (child) {
        const force = setTimeout(() => child.kill('SIGKILL'), 8000).unref()
        try {
          const [exitCode, signal] = await exited
          assert.equal(exitCode, 0, `Receiver did not shut down cleanly (${signal ?? exitCode})`)
        } finally {
          clearTimeout(force)
        }
      }
      if (finished) await afterClose?.(outcome)
    } finally {
      if (postgres) await postgres.drop()
    }
  }
}
