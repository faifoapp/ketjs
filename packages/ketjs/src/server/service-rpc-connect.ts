import { randomUUID } from 'node:crypto'
import {
  Code,
  ConnectError,
  createConnectRouter,
  createContextKey,
  createContextValues,
} from '@connectrpc/connect'
import { universalRequestFromNodeRequest, universalResponseToNodeResponse } from '@connectrpc/connect-node'
import type { connectNodeAdapter } from '@connectrpc/connect-node'
import {
  serviceRpcAdmission,
  serviceRpcFailure,
  validServiceRpcCredential,
  validServiceRpcId,
  type ServiceRpcCode,
  type ServiceRpcDispatcher,
  type ServiceRpcFailure,
} from './service-rpc.ts'
import { compileServiceRpcProtobuf } from './service-rpc-protobuf.ts'
import type { ServiceRpcProtobufBinding } from './service-rpc-protobuf.ts'

export type { ServiceRpcProtobufBinding, ServiceRpcProtobufField } from './service-rpc-protobuf.ts'

/** @experimental A separate, deployment-owned listener for explicitly bound unary methods. */
export type ServiceRpcConnectOptions = Readonly<{
  experiment: true
  /** Use the dispatcher of the booted deployment, not a new receiver or a local function caller. */
  dispatcher: ServiceRpcDispatcher | undefined
  bindings: readonly ServiceRpcProtobufBinding[]
}>

const status = {
  unauthenticated: Code.Unauthenticated,
  permission_denied: Code.PermissionDenied,
  invalid_argument: Code.InvalidArgument,
  method_not_allowed: Code.Unimplemented,
  unsupported_media_type: Code.InvalidArgument,
  payload_too_large: Code.ResourceExhausted,
  resource_exhausted: Code.ResourceExhausted,
  idempotency_conflict: Code.AlreadyExists,
  idempotency_in_flight: Code.Aborted,
  deadline_exceeded: Code.DeadlineExceeded,
  cancelled: Code.Canceled,
  unavailable: Code.Unavailable,
  internal: Code.Internal,
} satisfies Record<ServiceRpcCode, Code>

const singleHeaders = new Set([
  'authorization',
  'content-type',
  'content-length',
  'content-encoding',
  'connect-protocol-version',
  'connect-timeout-ms',
  'grpc-encoding',
  'grpc-timeout',
  'idempotency-key',
  'traceparent',
  'x-ket-correlation-id',
])

type RequestState = {
  duplicate: boolean
  /** Takes a place until the response ends, or says why this call cannot have one. */
  admit: () => ServiceRpcCode | null
  upload?: { signal: AbortSignal; requestId: string }
}

const metadata = createContextKey<RequestState | undefined>(undefined)
const normalized = createContextKey<
  | {
      requestId: string
      credential: string
      deadlineAt: number
      caller: { id: string } | undefined
    }
  | undefined
>(undefined)

function wireError({ error }: ServiceRpcFailure): ConnectError {
  return new ConnectError(error.message, status[error.code], {
    'x-ket-rpc-code': error.code,
    'x-ket-correlation-id': error.requestId,
  })
}

function abortCode(signal: AbortSignal): ServiceRpcCode {
  const reason: unknown = signal.reason
  return (reason instanceof ConnectError && reason.code === Code.DeadlineExceeded) ||
    (reason instanceof DOMException && reason.name === 'TimeoutError')
    ? 'deadline_exceeded'
    : 'cancelled'
}

type NodeRequest = Parameters<ReturnType<typeof connectNodeAdapter>>[0]

function hasDuplicateHeaders(req: NodeRequest): boolean {
  const seen = new Set<string>()
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!.toLowerCase()
    if (!singleHeaders.has(name)) continue
    if (seen.has(name)) return true
    seen.add(name)
  }
  return false
}

async function* readUpload(req: NodeRequest, state: RequestState): AsyncIterable<Uint8Array> {
  // Both protocol handlers run the gate before pulling bytes. Stop a pending
  // read without destroying the Node request so the error can still be sent.
  if (!state.upload) throw new ConnectError('The operation failed', Code.Internal)
  const { signal, requestId } = state.upload
  for (;;) {
    const chunk = await new Promise<Uint8Array | null>((resolve, reject) => {
      const cleanup = () => {
        req.off('readable', readable)
        req.off('end', end)
        req.off('error', failed)
        signal.removeEventListener('abort', aborted)
      }
      const failed = () => {
        cleanup()
        reject(wireError(serviceRpcFailure('cancelled', requestId)))
      }
      const aborted = () => {
        cleanup()
        reject(wireError(serviceRpcFailure(abortCode(signal), requestId)))
      }
      const end = () => {
        cleanup()
        resolve(null)
      }
      const readable = () => {
        if (signal.aborted) return aborted()
        const bytes = req.read() as Buffer | null
        if (bytes !== null) {
          cleanup()
          resolve(bytes)
        } else if (req.readableEnded) end()
        else if (req.destroyed) failed()
      }
      req.on('readable', readable)
      req.once('end', end)
      req.once('error', failed)
      signal.addEventListener('abort', aborted, { once: true })
      readable()
    })
    if (chunk === null) return
    yield chunk
  }
}

/** @experimental Serve Connect and native gRPC without changing the regular ketjs listener. */
export function createServiceRpcConnect(
  options: ServiceRpcConnectOptions,
): ReturnType<typeof connectNodeAdapter> {
  const { dispatcher, bindings } = options
  if (options.experiment !== true || !dispatcher || !bindings.length)
    throw new TypeError(
      'Connect Service RPC requires explicit opt-in, a running Service RPC deployment and bindings',
    )
  const entries = compileServiceRpcProtobuf(dispatcher.contracts, bindings)
  const { maxBodyBytes, maxInFlight, maxTimeoutMs } = dispatcher.limits
  const admission = serviceRpcAdmission(dispatcher)
  let inFlight = 0
  // The serializers also accept a decoder, but the router types only expose
  // the underlying Protobuf JSON options. Use the same fatal UTF-8 as HTTP/JSON.
  const jsonOptions = { ignoreUnknownFields: false, textDecoder: new TextDecoder('utf-8', { fatal: true }) }
  const router = createConnectRouter({
    grpc: true,
    grpcWeb: false,
    connect: true,
    acceptCompression: [],
    readMaxBytes: maxBodyBytes,
    maxTimeoutMs,
    requireConnectProtocolHeader: true,
    binaryOptions: { readUnknownFields: true },
    jsonOptions,
    async requestGate(context) {
      const headers = context.requestHeader
      const correlation = headers.get('x-ket-correlation-id')
      const requestId = validServiceRpcId(correlation) ? correlation : randomUUID()
      const state = context.values.get(metadata)
      const fail = (code: ServiceRpcCode): never => {
        throw wireError(serviceRpcFailure(code, requestId))
      }
      if (!state || state.duplicate) return fail('invalid_argument')
      const credential = /^Bearer (.+)$/i.exec(headers.get('authorization') ?? '')?.[1]
      if (!validServiceRpcCredential(credential)) return fail('unauthenticated')
      if (context.signal.aborted) return fail(abortCode(context.signal))
      const wireRemaining = context.timeoutMs()
      const remaining = Math.min(maxTimeoutMs, wireRemaining ?? Infinity)
      if (remaining <= 0) return fail('deadline_exceeded')
      const deadlineAt = Date.now() + remaining
      const caller = await admission?.authenticate({
        credential,
        deadlineAt,
        correlationId: requestId,
        traceparent: headers.get('traceparent') ?? undefined,
        signal: context.signal,
      })
      if (caller && 'error' in caller)
        return fail(caller.error.code === 'cancelled' ? abortCode(context.signal) : caller.error.code)
      const refused = state.admit()
      if (refused) return fail(refused)
      context.values.set(normalized, { requestId, credential, deadlineAt, caller })
      state.upload = {
        signal:
          wireRemaining === undefined
            ? AbortSignal.any([context.signal, AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()))])
            : context.signal,
        requestId,
      }
    },
  })
  for (const { method, name, version, decode, encode } of entries) {
    router.rpc(method, async (request, context) => {
      const values = context.values.get(normalized)
      if (!values) throw new ConnectError('The operation failed', Code.Internal)
      const { requestId, credential, deadlineAt, caller } = values
      let input: unknown
      try {
        input = decode(request)
      } catch {
        throw wireError(serviceRpcFailure('invalid_argument', requestId))
      }
      if (Date.now() >= deadlineAt) throw wireError(serviceRpcFailure('deadline_exceeded', requestId))
      if (context.signal.aborted) throw wireError(serviceRpcFailure(abortCode(context.signal), requestId))
      const call = {
        name,
        version,
        input,
        credential,
        deadlineAt,
        correlationId: requestId,
        idempotencyKey: context.requestHeader.get('idempotency-key') ?? undefined,
        traceparent: context.requestHeader.get('traceparent') ?? undefined,
        signal: context.signal,
      }
      const result = await (admission && caller
        ? admission.dispatch(call, caller)
        : dispatcher.dispatch(call))
      if (!result.ok) {
        if (result.error.code === 'cancelled' && abortCode(context.signal) === 'deadline_exceeded')
          throw wireError(serviceRpcFailure('deadline_exceeded', requestId))
        throw wireError(result)
      }
      try {
        const output = encode(result.value)
        context.responseHeader.set('x-ket-correlation-id', requestId)
        return output
      } catch {
        throw wireError(serviceRpcFailure('internal', requestId))
      }
    })
  }
  const paths = new Map(router.handlers.map((handler) => [handler.requestPath, handler]))
  return (req, res) => {
    res.setHeader('cache-control', 'no-store')
    const reply = (code: number) => {
      res.statusCode = code
      res.end()
    }
    const handler = req.url && paths.get(req.url)
    if (!handler) return reply(404)
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      return reply(405)
    }
    if (req.httpVersionMajor !== 2 && /^application\/grpc(?:\+|;|$)/i.test(req.headers['content-type'] ?? ''))
      return reply(415)
    let over = false
    let admitted = false
    const ended = () => {
      over = true
      if (admitted) inFlight--
      admitted = false
    }
    res.once('finish', ended)
    res.once('close', ended)
    const state: RequestState = {
      duplicate: hasDuplicateHeaders(req),
      admit: () => {
        // Neither event comes again, so a place taken now would never be given back.
        if (over) return 'cancelled'
        if (inFlight >= maxInFlight) return 'resource_exhausted'
        inFlight++
        admitted = true
        return null
      },
    }
    try {
      const values = createContextValues().set(metadata, state)
      const call = universalRequestFromNodeRequest(req, res, undefined, values)
      call.body = readUpload(req, state)
      void handler(call)
        .then((output) => {
          // The Node writer otherwise drains unread HTTP/1 bodies before it
          // replies. Close this connection instead of waiting past a deadline.
          if (req.httpVersionMajor === 1 && !req.complete) {
            // Connect shares some responses across requests, including HTTP 415.
            const header = new Headers(output.header)
            header.set('connection', 'close')
            return universalResponseToNodeResponse({ ...output, header }, res)
          }
          return universalResponseToNodeResponse(output, res)
        })
        .catch(() => {
          if (res.destroyed || res.writableEnded) return
          if (res.headersSent) res.end()
          else reply(500)
        })
    } catch {
      // For example, a malformed HTTP authority can fail before Connect has a
      // request context. Do not expose the raw parser exception on the wire.
      reply(400)
    }
  }
}
