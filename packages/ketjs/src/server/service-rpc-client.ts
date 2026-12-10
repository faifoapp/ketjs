import { randomUUID } from 'node:crypto'
import { SERVICE_RPC_NAME, SERVICE_RPC_PATH } from '../kernel/service-rpc.ts'
import { SERVICE_RPC_STATUS } from './service-rpc-http.ts'
import {
  isWireValue,
  serviceRpcFailure,
  validServiceRpcCredential,
  validServiceRpcId,
  validServiceRpcKey,
  type ServiceRpcCode,
  type ServiceRpcFailure,
} from './service-rpc.ts'
import { currentTraceparent, parseTraceparent } from './tracing.ts'

/** @experimental A trusted server-only destination. Never populate it from a request. */
export type ServiceRpcRemote = Readonly<{
  url: string | URL
  credential: string | ((signal: AbortSignal) => string | Promise<string>)
  /** Only for loopback or a network whose transport security is managed externally. */
  allowInsecureHttp?: true
  timeoutMs?: number
  maxResponseBytes?: number
}>

/** @experimental Per-call deadline and trace metadata, independent of the destination. */
export type ServiceRpcCallOptions = Readonly<{
  idempotencyKey?: string
  deadlineAt?: number
  correlationId?: string
  traceparent?: string
  signal?: AbortSignal
}>

type OperationsShape<Operations> = {
  [Key in keyof Operations]: { kind: 'query' | 'command'; input: Record<string, unknown>; output: unknown }
}

type CallOptions<Kind> = Kind extends 'command'
  ? [options: ServiceRpcCallOptions & { idempotencyKey: string }]
  : [options?: Omit<ServiceRpcCallOptions, 'idempotencyKey'>]

/** @experimental A typed server-side call surface from a generated operations type. */
export type ServiceRpcClient<Operations extends OperationsShape<Operations>> = Readonly<{
  call<Key extends Extract<keyof Operations, string>>(
    service: string,
    operation: Key,
    input: Operations[Key]['input'],
    ...options: CallOptions<Operations[Key]['kind']>
  ): Promise<{ ok: true; value: Operations[Key]['output'] } | ServiceRpcFailure>
}>

const boundedPositive = (value: number, maximum: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= maximum

function configuredRemote(spec: ServiceRpcRemote) {
  const url = new URL(spec.url)
  if (
    (url.protocol !== 'https:' && !(spec.allowInsecureHttp === true && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new TypeError(
      'Service RPC destination must be a bare HTTPS origin, or an explicitly allowed HTTP origin',
    )
  if (typeof spec.credential !== 'function' && !validServiceRpcCredential(spec.credential))
    throw new TypeError('Service RPC destination needs a credential provider or a valid credential')
  const timeoutMs = spec.timeoutMs ?? 10_000
  const maxResponseBytes = spec.maxResponseBytes ?? 1024 * 1024
  if (!boundedPositive(timeoutMs, 120_000) || !boundedPositive(maxResponseBytes, 16 * 1024 * 1024))
    throw new TypeError('Service RPC destination limits are outside the supported range')
  return Object.freeze({ origin: url.origin, credential: spec.credential, timeoutMs, maxResponseBytes })
}

async function responseBody(response: Response, maxBytes: number): Promise<unknown> {
  const body = response.body
  if (!body) throw new Error('Empty Service RPC response')
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await body.cancel()
    throw new Error('Service RPC response exceeds the configured limit')
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const held = await reader.read()
      if (held.done) break
      total += held.value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error('Service RPC response exceeds the configured limit')
      }
      chunks.push(held.value)
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)))
}

function signature(operation: string): boolean {
  const [name, version, extra] = operation.split('/')
  return (
    !!name &&
    name.length <= 100 &&
    SERVICE_RPC_NAME.test(name) &&
    extra === undefined &&
    /^v[1-9][0-9]*$/.test(version ?? '') &&
    Number.isSafeInteger(Number(version?.slice(1)))
  )
}

/** @experimental Construct a client from trusted server configuration. Commands are never retried. */
export function createServiceRpcClient<Operations extends OperationsShape<Operations>>(
  services: Readonly<Record<string, ServiceRpcRemote>>,
): ServiceRpcClient<Operations> {
  const remotes = new Map(
    Object.entries(services).map(([key, spec]) => {
      if (!validServiceRpcId(key)) throw new TypeError('Invalid Service RPC destination name')
      return [key, configuredRemote(spec)] as const
    }),
  )
  return Object.freeze({
    async call<Key extends Extract<keyof Operations, string>>(
      service: string,
      operation: Key,
      input: Operations[Key]['input'],
      ...args: CallOptions<Operations[Key]['kind']>
    ): Promise<{ ok: true; value: Operations[Key]['output'] } | ServiceRpcFailure> {
      const options: ServiceRpcCallOptions | undefined = args[0]
      const requestId = validServiceRpcId(options?.correlationId) ? options.correlationId : randomUUID()
      const fail = (code: ServiceRpcCode) => serviceRpcFailure(code, requestId)
      const remote = remotes.get(service)
      if (!remote) return fail('unavailable')
      const requestedDeadline = options?.deadlineAt
      const key = options?.idempotencyKey
      if (
        typeof operation !== 'string' ||
        !signature(operation) ||
        (requestedDeadline !== undefined && !Number.isSafeInteger(requestedDeadline)) ||
        (key !== undefined && !validServiceRpcKey(key))
      )
        return fail('invalid_argument')
      if (options?.signal?.aborted) return fail('cancelled')
      const now = Date.now()
      const deadlineAt = Math.min(now + remote.timeoutMs, requestedDeadline ?? Infinity)
      if (deadlineAt <= now) return fail('deadline_exceeded')
      let body: string
      try {
        if (!isWireValue(input)) return fail('invalid_argument')
        body = JSON.stringify(input)
      } catch {
        return fail('invalid_argument')
      }
      const timeout = AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()))
      const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      const aborted = () => fail(timeout.aborted ? 'deadline_exceeded' : 'cancelled')
      const run = async (): Promise<{ ok: true; value: Operations[Key]['output'] } | ServiceRpcFailure> => {
        try {
          if (signal.aborted) return aborted()
          const credential =
            typeof remote.credential === 'function' ? await remote.credential(signal) : remote.credential
          if (signal.aborted) return aborted()
          if (!validServiceRpcCredential(credential)) return fail('unauthenticated')
          const headers = new Headers({
            authorization: `Bearer ${credential}`,
            'content-type': 'application/json',
            'x-ket-correlation-id': requestId,
            'x-ket-rpc-deadline': String(deadlineAt),
          })
          if (key !== undefined) headers.set('idempotency-key', key)
          const traceparent = parseTraceparent(options?.traceparent ?? currentTraceparent())
          if (traceparent) headers.set('traceparent', traceparent)
          const response = await fetch(`${remote.origin}${SERVICE_RPC_PATH}/${operation}`, {
            method: 'POST',
            body,
            headers,
            signal,
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
          })
          if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
            await response.body?.cancel()
            return fail('unavailable')
          }
          const value = await responseBody(response, remote.maxResponseBytes)
          if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('unavailable')
          const envelope = value as Record<string, unknown>
          if (response.status === 200 && envelope['ok'] === true && Object.hasOwn(envelope, 'value'))
            return { ok: true, value: envelope['value'] as Operations[Key]['output'] }
          if (envelope['ok'] !== false || !envelope['error'] || typeof envelope['error'] !== 'object')
            return fail('unavailable')
          const details = envelope['error'] as Record<string, unknown>
          const code = details['code']
          if (
            typeof code !== 'string' ||
            !Object.hasOwn(SERVICE_RPC_STATUS, code) ||
            SERVICE_RPC_STATUS[code as ServiceRpcCode] !== response.status
          )
            return fail('unavailable')
          return fail(code as ServiceRpcCode)
        } catch {
          return signal.aborted ? aborted() : fail('unavailable')
        }
      }
      return new Promise((resolve) => {
        const onAbort = () => resolve(aborted())
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
        void run().then((result) => {
          signal.removeEventListener('abort', onAbort)
          resolve(result)
        })
      })
    },
  })
}
