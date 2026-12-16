import { randomUUID } from 'node:crypto'
import { KetError } from '../kernel/errors.ts'
import { validateJson } from '../kernel/json-schema-subset.ts'
import { SERVICE_RPC_NAME, serviceRpcLimits, serviceRpcOperationKey } from '../kernel/service-rpc.ts'
import type { CompiledServiceRpcBinding, ServiceRpcContract, ServiceRpcSpec } from '../kernel/service-rpc.ts'
import type { Scope } from '../types.ts'
import { globalScope } from './ctx.ts'
import { callServiceRpcFn } from './fn.ts'
import type { Logger } from './log/logger.ts'
import type { Tenants } from './tenants.ts'
import { atTraceBoundary, currentTraceparent, parseTraceparent } from './tracing.ts'

export const SERVICE_RPC_MESSAGES = {
  unauthenticated: 'Service credentials are required or invalid',
  permission_denied: 'This service cannot call that operation',
  invalid_argument: 'Request does not match the operation contract',
  method_not_allowed: 'Use POST for this operation',
  unsupported_media_type: 'Use application/json without content encoding',
  payload_too_large: 'Request body exceeds the configured limit',
  resource_exhausted: 'Service RPC has reached its concurrency limit',
  idempotency_conflict: 'This idempotency key was used with different input',
  idempotency_in_flight: 'A command with this idempotency key is still running',
  deadline_exceeded: 'The call deadline was exceeded',
  cancelled: 'The call was cancelled',
  unavailable: 'Service RPC is not accepting calls',
  internal: 'The operation failed',
} as const

/** @experimental Logical errors shared by the Service RPC wire adapters. */
export type ServiceRpcCode = keyof typeof SERVICE_RPC_MESSAGES

/** @experimental Error envelope. It never contains a raw deployment exception. */
export type ServiceRpcFailure = Readonly<{
  ok: false
  error: Readonly<{ code: ServiceRpcCode; message: string; requestId: string }>
}>

/** @experimental A projected result or a sanitized failure. */
export type ServiceRpcResult = Readonly<{ ok: true; value: unknown }> | ServiceRpcFailure

/** @experimental A normalized, transport-independent request to the shared dispatcher. */
export type ServiceRpcRequest = Readonly<{
  name: string
  version: number
  credential: string | null
  input: unknown
  idempotencyKey?: string
  correlationId?: string
  traceparent?: string
  /** Absolute Unix milliseconds. The receiver also enforces its own maximum. */
  deadlineAt?: number
  signal?: AbortSignal
}>

/** @experimental The authenticated dispatch seam for deployment-owned adapters. */
export type ServiceRpcDispatcher = Readonly<{
  contracts: readonly ServiceRpcContract[]
  limits: Readonly<{ maxBodyBytes: number; maxInFlight: number; maxTimeoutMs: number }>
  dispatch(request: ServiceRpcRequest): Promise<ServiceRpcResult>
}>

type ServiceRpcCaller = Readonly<{ id: string }>

/**
 * Dispatch in two steps, for the adapters in this package.
 *
 * An adapter that reads the body first lends one of its few places to a caller
 * nobody has identified yet, so a handful of slow anonymous uploads keeps every real
 * service out. These steps let it identify the caller before either.
 */
type ServiceRpcAdmission = Readonly<{
  authenticate(
    request: Omit<ServiceRpcRequest, 'name' | 'version' | 'input' | 'idempotencyKey'>,
  ): Promise<ServiceRpcCaller | ServiceRpcFailure>
  /** Dispatch for a caller `authenticate` returned, without asking for the credential again. */
  dispatch(request: ServiceRpcRequest, caller: ServiceRpcCaller): Promise<ServiceRpcResult>
}>

const admissions = new WeakMap<ServiceRpcDispatcher, ServiceRpcAdmission>()

/** Undefined for a dispatcher a deployment wrapped: its own `dispatch` then decides everything. */
export const serviceRpcAdmission = (dispatcher: ServiceRpcDispatcher): ServiceRpcAdmission | undefined =>
  admissions.get(dispatcher)

export const validServiceRpcId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,127}$/.test(value)

export const validServiceRpcCredential = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 4096 && /^[A-Za-z0-9._~+/-]+=*$/.test(value)

export const validServiceRpcKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value)

export const serviceRpcFailure = (code: ServiceRpcCode, requestId: string): ServiceRpcFailure => ({
  ok: false,
  error: { code, message: SERVICE_RPC_MESSAGES[code], requestId },
})

// Bound the depth before schema checking and the receipt's canonical walk. Only
// plain, JSON-representable values enter the dispatcher from any wire adapter.
export function isWireValue(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || depth >= 64 || seen.has(value)) return false
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false
  seen.add(value)
  for (const part of Array.isArray(value) ? value : Object.values(value)) {
    if (!isWireValue(part, depth + 1, seen)) return false
  }
  seen.delete(value)
  return true
}

function finalizeOutput(binding: CompiledServiceRpcBinding, value: unknown): unknown {
  // Project preserves explicit undefined for local calls. On the wire an
  // optional undefined field is absent, including in the persisted receipt.
  const normalizeRow = (row: unknown): unknown =>
    row === null || typeof row !== 'object'
      ? row
      : Object.fromEntries(
          Object.entries(row).filter(
            ([key, field]) => !(field === undefined && binding.contract.output[key]?.endsWith('?')),
          ),
        )
  const normalized = Array.isArray(value) ? value.map(normalizeRow) : normalizeRow(value)
  if (!isWireValue(normalized) || validateJson(binding.output, normalized))
    throw new KetError({
      code: 'E_OUTPUT_NOT_SHAPED',
      message: 'Service RPC result does not match the published output contract',
    })
  return normalized
}

export function startServiceRpc(o: {
  deployment: string
  spec: ServiceRpcSpec
  bindings: ReadonlyMap<string, CompiledServiceRpcBinding>
  tenants: Tenants
  fleet: boolean
  byCompany: boolean
  queueNotify: boolean
  timezone: string
  callLog: (tenant: string, scope: Scope, actor: string, correlationId: string) => Logger
  logger: Logger
}) {
  const limits = Object.freeze(serviceRpcLimits(o.spec))
  const { maxInFlight, maxTimeoutMs } = limits
  const active = new Set<Promise<unknown>>()
  const authenticating = new Set<Promise<unknown>>()
  let draining = false
  const { authenticate, authorize } = o.spec

  type Call = Readonly<{
    requestId: string
    signal: AbortSignal
    fail: (code: ServiceRpcCode) => ServiceRpcFailure
    aborted: () => ServiceRpcFailure
  }>

  const run = async <T>(
    request: Omit<ServiceRpcRequest, 'name' | 'version' | 'input' | 'idempotencyKey'>,
    running: Set<Promise<unknown>>,
    capacity: number,
    execute: (call: Call) => Promise<T | ServiceRpcFailure>,
  ): Promise<T | ServiceRpcFailure> => {
    const requestId = validServiceRpcId(request.correlationId) ? request.correlationId : randomUUID()
    const fail = (code: ServiceRpcCode) => serviceRpcFailure(code, requestId)
    if (draining) return fail('unavailable')
    if (request.signal?.aborted) return fail('cancelled')
    if (request.deadlineAt !== undefined && !Number.isSafeInteger(request.deadlineAt))
      return fail('invalid_argument')
    const remaining = Math.min(maxTimeoutMs, (request.deadlineAt ?? Infinity) - Date.now())
    if (remaining <= 0) return fail('deadline_exceeded')
    if (!validServiceRpcCredential(request.credential)) return fail('unauthenticated')
    if (running.size >= capacity) return fail('resource_exhausted')
    const deadline = AbortSignal.timeout(remaining)
    const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline
    const aborted = () => fail(deadline.aborted ? 'deadline_exceeded' : 'cancelled')
    const traceparent = parseTraceparent(request.traceparent)
    const start = () => execute({ requestId, signal, fail, aborted })
    const work = Promise.resolve()
      .then(() => (traceparent === currentTraceparent() ? start() : atTraceBoundary(traceparent, start)))
      .catch(() => {
        // The hook may throw an exception containing a credential. Neither the
        // client nor the log should receive that exception from this boundary.
        o.logger.error('service_rpc_failed', undefined, { code: 'internal' })
        return fail('internal')
      })
    running.add(work)
    void work.then(() => running.delete(work))
    // Stop waiting promptly. Do not end a datastore lease or lose a command's
    // slot because its caller disconnected after the handler had already started.
    return new Promise((resolve) => {
      const onAbort = () => resolve(aborted())
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      void work.then((result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      })
    })
  }

  const identify = async (
    credential: string,
    { signal, fail, aborted }: Call,
  ): Promise<ServiceRpcCaller | ServiceRpcFailure> => {
    const identity = await authenticate(credential, signal)
    if (signal.aborted) return aborted()
    if (!identity || !validServiceRpcId(identity.id)) return fail('unauthenticated')
    return { id: identity.id }
  }

  const invoke = (request: ServiceRpcRequest, known?: ServiceRpcCaller): Promise<ServiceRpcResult> =>
    run<Extract<ServiceRpcResult, { ok: true }>>(request, active, maxInFlight, async (call) => {
      const { requestId, signal, fail, aborted } = call
      const deny = () => {
        o.logger.warn('service_rpc_denied', { code: 'permission_denied' })
        return fail('permission_denied')
      }
      const caller = known ?? (await identify(request.credential!, call))
      if ('error' in caller) return caller
      const actor = caller.id
      if (
        typeof request.name !== 'string' ||
        request.name.length > 100 ||
        !SERVICE_RPC_NAME.test(request.name) ||
        !Number.isSafeInteger(request.version) ||
        request.version < 1
      )
        return fail('invalid_argument')
      const binding = o.bindings.get(serviceRpcOperationKey(request.name, request.version))
      if (!binding) return deny()
      const grant = await authorize(
        Object.freeze({ id: actor }),
        { name: request.name, version: request.version },
        signal,
      )
      if (signal.aborted) return aborted()
      if (!grant || !Array.isArray(grant.allow) || !grant.allow.includes(binding.fn)) return deny()
      const { tenant, company } = grant
      const branch = grant.branch ?? null
      if (o.fleet ? !validServiceRpcId(tenant) : tenant !== null) return deny()
      if (o.byCompany ? !validServiceRpcId(company) : company !== null || branch !== null) return deny()
      if (branch !== null && !validServiceRpcId(branch)) return deny()
      const key = tenant ?? ''
      // TenantSpec.list is the authoritative registry. Never lease an invented
      // key, even when a deployment auth hook returns an obsolete grant.
      if (o.fleet && !(await o.tenants.keys()).includes(key)) return deny()
      if (signal.aborted) return aborted()
      if (
        (binding.contract.kind === 'command'
          ? !validServiceRpcKey(request.idempotencyKey)
          : request.idempotencyKey !== undefined) ||
        !isWireValue(request.input) ||
        validateJson(binding.input, request.input)
      )
        return fail('invalid_argument')
      const scope: Scope =
        company === null
          ? globalScope()
          : { company, companies: [company], branch, branches: branch === null ? null : [branch] }
      try {
        return await o.tenants.with(key, async (tenant) => {
          if (signal.aborted) return aborted()
          const { value } = await callServiceRpcFn(
            binding.fn,
            request.input as Record<string, unknown>,
            {
              adapter: tenant.adapter,
              manifest: tenant.live,
              scope,
              allow: [binding.fn],
              actor,
              correlationId: requestId,
              ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
              queueNotify: o.queueNotify,
              timezone: o.timezone,
              log: o.callLog(key, scope, actor, requestId),
            },
            {
              operation: JSON.stringify([
                'service-rpc',
                o.deployment,
                key,
                binding.contract.name,
                binding.contract.version,
              ]),
              readOnly: binding.contract.kind === 'query',
              finalizeOutput: (value) => finalizeOutput(binding, value),
            },
          )
          return { ok: true as const, value }
        })
      } catch (error) {
        if (error instanceof KetError) {
          if (error.code === 'E_INVALID_INPUT') return fail('invalid_argument')
          if (error.code === 'E_FN_NOT_PERMITTED') return deny()
          if (error.code === 'E_IDEMPOTENCY_CONFLICT') return fail('idempotency_conflict')
          if (error.code === 'E_IDEMPOTENCY_IN_FLIGHT') return fail('idempotency_in_flight')
        }
        throw error
      }
    })

  const dispatcher: ServiceRpcDispatcher = Object.freeze({
    contracts: Object.freeze([...o.bindings.values()].map(({ contract }) => contract)),
    limits,
    dispatch: (request: ServiceRpcRequest) => invoke(request),
  })
  admissions.set(dispatcher, {
    authenticate: (request) =>
      run<ServiceRpcCaller>(request, authenticating, Infinity, (call) => identify(request.credential!, call)),
    dispatch: invoke,
  })
  return {
    dispatcher,
    async close(): Promise<void> {
      draining = true
      await Promise.all([...authenticating, ...active])
    },
  }
}
