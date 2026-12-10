import { randomUUID } from 'node:crypto'
import { Code, ConnectError, createContextKey, createContextValues } from '@connectrpc/connect'
import type { HandlerContext } from '@connectrpc/connect'
import { connectNodeAdapter } from '@connectrpc/connect-node'
import {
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

const metadata = createContextKey<{ duplicate: boolean; saturated: boolean } | undefined>(undefined)
const normalized = createContextKey<
  | {
      requestId: string
      credential: string
      deadlineAt: number
    }
  | undefined
>(undefined)

function wireError({ error }: ServiceRpcFailure): ConnectError {
  return new ConnectError(error.message, status[error.code], {
    'x-ket-rpc-code': error.code,
    'x-ket-correlation-id': error.requestId,
  })
}

function abortCode(context: HandlerContext): ServiceRpcCode {
  return context.signal.reason instanceof ConnectError && context.signal.reason.code === Code.DeadlineExceeded
    ? 'deadline_exceeded'
    : 'cancelled'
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
  let inFlight = 0
  const saturatedRequests = new WeakSet<object>()
  const handler = connectNodeAdapter({
    grpc: true,
    grpcWeb: false,
    connect: true,
    acceptCompression: [],
    readMaxBytes: maxBodyBytes,
    maxTimeoutMs,
    requireConnectProtocolHeader: true,
    binaryOptions: { readUnknownFields: true },
    jsonOptions: { ignoreUnknownFields: false },
    contextValues(req) {
      const seen = new Set<string>()
      let duplicate = false
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]!.toLowerCase()
        if (!singleHeaders.has(name)) continue
        if (seen.has(name)) duplicate = true
        seen.add(name)
      }
      return createContextValues().set(metadata, { duplicate, saturated: saturatedRequests.has(req) })
    },
    requestGate(context) {
      const headers = context.requestHeader
      const correlation = headers.get('x-ket-correlation-id')
      const requestId = validServiceRpcId(correlation) ? correlation : randomUUID()
      const state = context.values.get(metadata)
      const fail = (code: ServiceRpcCode): never => {
        throw wireError(serviceRpcFailure(code, requestId))
      }
      if (!state || state.duplicate) return fail('invalid_argument')
      if (state.saturated) return fail('resource_exhausted')
      const credential = /^Bearer (.+)$/i.exec(headers.get('authorization') ?? '')?.[1]
      if (!validServiceRpcCredential(credential)) return fail('unauthenticated')
      if (context.signal.aborted) return fail(abortCode(context))
      const remaining = Math.min(maxTimeoutMs, context.timeoutMs() ?? Infinity)
      if (remaining <= 0) return fail('deadline_exceeded')
      context.values.set(normalized, { requestId, credential, deadlineAt: Date.now() + remaining })
      context.responseHeader.set('x-ket-correlation-id', requestId)
    },
    routes(router) {
      for (const { method, name, version, decode, encode } of entries) {
        router.rpc(method, async (request, context) => {
          const values = context.values.get(normalized)
          if (!values) throw new ConnectError('The operation failed', Code.Internal)
          const { requestId, credential, deadlineAt } = values
          let input: unknown
          try {
            input = decode(request)
          } catch {
            throw wireError(serviceRpcFailure('invalid_argument', requestId))
          }
          const result = await dispatcher.dispatch({
            name,
            version,
            input,
            credential,
            deadlineAt,
            correlationId: requestId,
            idempotencyKey: context.requestHeader.get('idempotency-key') ?? undefined,
            traceparent: context.requestHeader.get('traceparent') ?? undefined,
            signal: context.signal,
          })
          if (!result.ok) {
            if (result.error.code === 'cancelled' && abortCode(context) === 'deadline_exceeded')
              throw wireError(serviceRpcFailure('deadline_exceeded', requestId))
            throw wireError(result)
          }
          try {
            return encode(result.value)
          } catch {
            throw wireError(serviceRpcFailure('internal', requestId))
          }
        })
      }
    },
  })
  const paths = new Set(entries.map(({ path }) => path))
  return (req, res) => {
    res.setHeader('cache-control', 'no-store')
    const reply = (code: number) => {
      res.statusCode = code
      res.end()
    }
    if (!req.url || !paths.has(req.url)) return reply(404)
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      return reply(405)
    }
    if (req.httpVersionMajor !== 2 && /^application\/grpc(?:\+|;|$)/i.test(req.headers['content-type'] ?? ''))
      return reply(415)
    if (inFlight >= maxInFlight) saturatedRequests.add(req)
    else {
      inFlight++
      const release = () => {
        res.off('finish', release)
        res.off('close', release)
        inFlight--
      }
      res.once('finish', release)
      res.once('close', release)
    }
    try {
      handler(req, res)
    } catch {
      // For example, a malformed HTTP authority can fail before Connect has a
      // request context. Do not expose the raw parser exception on the wire.
      reply(400)
    }
  }
}
