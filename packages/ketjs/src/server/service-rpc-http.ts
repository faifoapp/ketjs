import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SERVICE_RPC_NAME, SERVICE_RPC_PATH } from '../kernel/service-rpc.ts'
import {
  serviceRpcAdmission,
  serviceRpcFailure,
  validServiceRpcCredential,
  validServiceRpcId,
  type ServiceRpcCode,
  type ServiceRpcDispatcher,
  type ServiceRpcResult,
} from './service-rpc.ts'

export const SERVICE_RPC_STATUS = {
  unauthenticated: 401,
  permission_denied: 403,
  invalid_argument: 400,
  method_not_allowed: 405,
  unsupported_media_type: 415,
  payload_too_large: 413,
  resource_exhausted: 429,
  idempotency_conflict: 409,
  idempotency_in_flight: 409,
  deadline_exceeded: 504,
  cancelled: 408,
  unavailable: 503,
  internal: 500,
} satisfies Record<ServiceRpcCode, number>

export const isServiceRpcPath = (path: string): boolean =>
  path === SERVICE_RPC_PATH || path.startsWith(`${SERVICE_RPC_PATH}/`)

const HEADER_NAMES = [
  'authorization',
  'content-type',
  'content-encoding',
  'content-length',
  'idempotency-key',
  'traceparent',
  'x-ket-correlation-id',
  'x-ket-rpc-deadline',
] as const

type ReadResult = { body: Buffer } | { code: 'payload_too_large' | 'invalid_argument' | 'cancelled' }

// An async iterator destroys the request when its loop exits early. Use the
// stream events so an oversized chunked request can still receive HTTP 413.
function readRequest(req: IncomingMessage, signal: AbortSignal, maxBytes: number): Promise<ReadResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    const finish = (result: ReadResult) => {
      req.off('data', data)
      req.off('end', end)
      req.off('error', error)
      req.off('close', close)
      signal.removeEventListener('abort', abort)
      if (!req.complete) req.pause()
      resolve(result)
    }
    const data = (held: Buffer) => {
      size += held.byteLength
      if (size > maxBytes) finish({ code: 'payload_too_large' })
      else chunks.push(held)
    }
    const end = () => finish({ body: Buffer.concat(chunks, size) })
    const error = () => finish({ code: 'invalid_argument' })
    const close = () => finish({ code: 'cancelled' })
    const abort = () => finish({ code: 'cancelled' })
    if (signal.aborted || req.destroyed) return abort()
    req.on('data', data)
    req.once('end', end)
    req.once('error', error)
    req.once('close', close)
    signal.addEventListener('abort', abort, { once: true })
  })
}

const UTF8 = new TextDecoder('utf-8', { fatal: true })
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i

export function createServiceRpcHttp(
  dispatcher: ServiceRpcDispatcher,
  limits: { maxBodyBytes: number; maxInFlight: number; maxTimeoutMs: number },
) {
  let inFlight = 0
  const admission = serviceRpcAdmission(dispatcher)
  return async (url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let requestId: string = randomUUID()
    const reply = (result: ServiceRpcResult) => {
      if (res.destroyed || res.writableEnded) return
      const body = JSON.stringify(result)
      const code = result.ok ? null : result.error.code
      if (!req.readableEnded) res.setHeader('connection', 'close')
      if (code === 'unauthenticated') res.setHeader('www-authenticate', 'Bearer')
      if (code === 'method_not_allowed') res.setHeader('allow', 'POST')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('x-ket-correlation-id', requestId)
      res.writeHead(code === null ? 200 : SERVICE_RPC_STATUS[code], {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
    }
    const fail = (code: ServiceRpcCode) => reply(serviceRpcFailure(code, requestId))
    const headers = req.headersDistinct
    if (HEADER_NAMES.some((name) => (headers[name]?.length ?? 0) > 1)) return fail('invalid_argument')
    const correlation = headers['x-ket-correlation-id']?.[0]
    if (validServiceRpcId(correlation)) requestId = correlation
    if (req.method !== 'POST') return fail('method_not_allowed')
    const tail = url.pathname.slice(SERVICE_RPC_PATH.length + 1)
    const [name, wireVersion, extra] = tail.split('/')
    const version = Number(wireVersion?.slice(1))
    if (
      req.url !== url.pathname ||
      extra !== undefined ||
      !name ||
      name.length > 100 ||
      !SERVICE_RPC_NAME.test(name) ||
      !/^v[1-9][0-9]*$/.test(wireVersion ?? '') ||
      !Number.isSafeInteger(version)
    )
      return fail('invalid_argument')
    const credential = /^Bearer (.+)$/i.exec(headers['authorization']?.[0] ?? '')?.[1]
    if (!validServiceRpcCredential(credential)) return fail('unauthenticated')
    const contentType = headers['content-type']?.[0] ?? ''
    const contentEncoding = headers['content-encoding']?.[0]
    if (
      !JSON_CONTENT_TYPE.test(contentType) ||
      (contentEncoding !== undefined && contentEncoding.toLowerCase() !== 'identity')
    )
      return fail('unsupported_media_type')
    const declaredBytes = Number(headers['content-length']?.[0])
    if (declaredBytes > limits.maxBodyBytes) return fail('payload_too_large')
    const requestedDeadline = headers['x-ket-rpc-deadline']?.[0]
    const now = Date.now()
    let deadlineAt = now + limits.maxTimeoutMs
    if (requestedDeadline !== undefined) {
      const bound = Number(requestedDeadline)
      if (!/^[1-9][0-9]*$/.test(requestedDeadline) || !Number.isSafeInteger(bound))
        return fail('invalid_argument')
      deadlineAt = Math.min(deadlineAt, bound)
    }
    if (deadlineAt <= now) return fail('deadline_exceeded')
    const disconnect = new AbortController()
    const closed = () => {
      if (!res.writableFinished) disconnect.abort()
    }
    res.once('close', closed)
    let admitted = false
    try {
      const timeout = AbortSignal.timeout(deadlineAt - now)
      const call = {
        credential,
        correlationId: requestId,
        traceparent: headers['traceparent']?.[0],
        deadlineAt,
        signal: disconnect.signal,
      }
      const caller = await admission?.authenticate(call)
      if (caller && 'error' in caller) return reply(caller)
      if (inFlight >= limits.maxInFlight) return fail('resource_exhausted')
      inFlight++
      admitted = true
      const held = await readRequest(req, AbortSignal.any([disconnect.signal, timeout]), limits.maxBodyBytes)
      if ('code' in held) return fail(timeout.aborted ? 'deadline_exceeded' : held.code)
      let input: unknown
      try {
        input = JSON.parse(UTF8.decode(held.body))
      } catch {
        return fail('invalid_argument')
      }
      const request = { ...call, name, version, input, idempotencyKey: headers['idempotency-key']?.[0] }
      reply(await (admission && caller ? admission.dispatch(request, caller) : dispatcher.dispatch(request)))
    } catch {
      fail('internal')
    } finally {
      if (admitted) inFlight--
      res.off('close', closed)
    }
  }
}
