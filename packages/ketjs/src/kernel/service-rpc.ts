import type { FnReturns, JsonSchema, Manifest } from '../types.ts'
import { mutates } from './effects.ts'
import { Diagnostics } from './errors.ts'
import { nullable, scalarSchema } from './http-binding.ts'
import { parseType, tsTypeOf } from './types.ts'

/** @experimental A named unary operation published by one deployment. */
export type ServiceRpcBinding = Readonly<{
  name: string
  version: number
  fn: string
  kind: 'query' | 'command'
}>

/** @experimental Data-only public contract. It contains no handler or module references. */
export type ServiceRpcContract = Readonly<{
  name: string
  version: number
  kind: ServiceRpcBinding['kind']
  input: Readonly<Record<string, string>>
  output: Readonly<Record<string, string>>
  returns: FnReturns
}>

export type CompiledServiceRpcBinding = {
  contract: ServiceRpcContract
  fn: string
  input: JsonSchema
  output: JsonSchema
}

export const serviceRpcOperationKey = (name: string, version: number): string => `${name}/v${version}`
export const SERVICE_RPC_PATH = '/_ket/service-rpc'
export const SERVICE_RPC_NAME = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/

function rowSchema(fields: Readonly<Record<string, string>>, side: 'input' | 'output'): JsonSchema {
  const properties: Record<string, JsonSchema> = Object.create(null)
  const required: string[] = []
  for (const [name, spec] of Object.entries(fields)) {
    const type = parseType(spec)
    if (!type.ok) continue
    const schema = scalarSchema(type.base, side)
    if (type.base === 'int') {
      schema['minimum'] = Number.MIN_SAFE_INTEGER
      schema['maximum'] = Number.MAX_SAFE_INTEGER
    }
    properties[name] = type.optional ? nullable(schema) : schema
    if (!type.optional) required.push(name)
  }
  return { type: 'object', additionalProperties: false, properties, required }
}

export function compileServiceRpc(
  bindings: readonly ServiceRpcBinding[],
  manifest: Manifest,
  deployment: string,
  diag: Diagnostics,
): ReadonlyMap<string, CompiledServiceRpcBinding> {
  const compiled = new Map<string, CompiledServiceRpcBinding>()
  const seen = new Set<string>()
  const identityBound = new Set<string>()
  for (const route of Object.values(manifest.routes)) {
    const binding = route.binding
    if (binding && Object.values(binding.inputs).some((input) => input.from === 'identity'))
      identityBound.add(binding.fn)
  }
  const fail = (code: string, message: string) => diag.add({ code, module: deployment, message })
  for (const binding of bindings) {
    if (
      !binding ||
      typeof binding.name !== 'string' ||
      binding.name.length > 100 ||
      !SERVICE_RPC_NAME.test(binding.name) ||
      !Number.isSafeInteger(binding.version) ||
      binding.version < 1
    ) {
      fail(
        'E_SERVICE_RPC_BINDING',
        'Service RPC requires a lowercase operation name and a positive integer version',
      )
      continue
    }
    const key = serviceRpcOperationKey(binding.name, binding.version)
    if (seen.has(key)) {
      fail('E_SERVICE_RPC_DUPLICATE', `Service RPC operation "${key}" is declared more than once`)
      continue
    }
    seen.add(key)
    const meta = Object.hasOwn(manifest.functions, binding.fn) ? manifest.functions[binding.fn] : undefined
    if (!meta || meta.provision || meta.crossCompany) {
      fail(
        'E_SERVICE_RPC_FUNCTION',
        `Service RPC operation "${key}" must bind a function in this deployment that neither provisions nor reads across companies`,
      )
      continue
    }
    if (identityBound.has(binding.fn)) {
      fail(
        'E_SERVICE_RPC_IDENTITY_INPUT',
        `Service RPC operation "${key}" cannot publish a function with inputs supplied by an HTTP binding's verified identity`,
      )
      continue
    }
    if (
      (binding.kind !== 'query' && binding.kind !== 'command') ||
      (binding.kind === 'query' && (meta.transactional || mutates(meta.effects))) ||
      (binding.kind === 'command' && (!meta.transactional || !meta.idempotent))
    ) {
      fail(
        'E_SERVICE_RPC_KIND',
        `Service RPC operation "${key}" requires a read-only query or a transactional, idempotent command`,
      )
      continue
    }
    if (
      !meta.returns ||
      (meta.returns !== 'none' && Object.keys(meta.output).length === 0) ||
      [...Object.keys(meta.input), ...Object.keys(meta.output)].some((key) =>
        ['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key),
      )
    ) {
      fail(
        'E_SERVICE_RPC_OUTPUT',
        `Service RPC operation "${key}" requires explicit return cardinality and a safe projected row unless it returns none`,
      )
      continue
    }
    const contract = Object.freeze({
      name: binding.name,
      version: binding.version,
      kind: binding.kind,
      input: Object.freeze({ ...meta.input }),
      output: Object.freeze(meta.returns === 'none' ? {} : { ...meta.output }),
      returns: meta.returns,
    })
    const row = rowSchema(contract.output, 'output')
    compiled.set(key, {
      contract,
      fn: binding.fn,
      input: rowSchema(contract.input, 'input'),
      output:
        contract.returns === 'none'
          ? { type: 'null' }
          : contract.returns === 'many'
            ? { type: 'array', items: row }
            : contract.returns === 'optional'
              ? nullable(row)
              : row,
    })
  }
  return compiled
}

const rowType = (fields: Readonly<Record<string, string>>): string => {
  const entries = Object.entries(fields).map(([name, spec]) => {
    const type = parseType(spec)
    return `${JSON.stringify(name)}${type.ok && type.optional ? '?' : ''}: ${type.ok ? tsTypeOf(type) : 'never'}`
  })
  return entries.length ? `{ ${entries.join('; ')} }` : 'Record<string, never>'
}

/** @experimental Emit dependency-free types from published contracts. */
export function serviceRpcContractSource(contracts: readonly ServiceRpcContract[]): string {
  const lines = [
    '// Generated Service RPC contract. Do not edit.',
    '/** @experimental */',
    'export type ServiceRpcOperations = {',
  ]
  for (const operation of contracts) {
    const input = rowType(operation.input)
    const row = rowType(operation.output)
    const output =
      operation.returns === 'many'
        ? `${row}[]`
        : operation.returns === 'optional'
          ? `${row} | null`
          : operation.returns === 'none'
            ? 'null'
            : row
    lines.push(
      `  ${JSON.stringify(serviceRpcOperationKey(operation.name, operation.version))}: { kind: ${JSON.stringify(operation.kind)}; input: ${input}; output: ${output} }`,
    )
  }
  return `${lines.join('\n')}\n}\n`
}

/** @experimental Identity asserted by deployment-owned credential verification. */
export type ServiceRpcIdentity = Readonly<{ id: string }>

/** @experimental One verified datastore and company scope, with an explicit function allow-list. */
export type ServiceRpcGrant = Readonly<{
  tenant: string | null
  company: string | null
  branch?: string | null
  allow: readonly string[]
}>

/** @experimental Opt in explicitly to a deployment's Service RPC experiment. */
export type ServiceRpcSpec = Readonly<{
  experiment: true
  operations: readonly ServiceRpcBinding[]
  authenticate: (
    credential: string,
    signal: AbortSignal,
  ) => ServiceRpcIdentity | null | Promise<ServiceRpcIdentity | null>
  authorize: (
    identity: ServiceRpcIdentity,
    operation: Pick<ServiceRpcContract, 'name' | 'version'>,
    signal: AbortSignal,
  ) => ServiceRpcGrant | null | Promise<ServiceRpcGrant | null>
  maxInFlight?: number
  maxTimeoutMs?: number
  maxBodyBytes?: number
}>

export const serviceRpcLimits = (spec: ServiceRpcSpec) => ({
  maxInFlight: spec.maxInFlight ?? 32,
  maxTimeoutMs: spec.maxTimeoutMs ?? 30_000,
  maxBodyBytes: spec.maxBodyBytes ?? 1024 * 1024,
})

export function checkServiceRpc(
  specification: ServiceRpcSpec | undefined,
  manifest: Manifest,
  deployment: string,
  diag: Diagnostics,
): ReadonlyMap<string, CompiledServiceRpcBinding> | null {
  if (specification === undefined) return null
  const invalid = (message: string) =>
    diag.add({ code: 'E_SERVICE_RPC_CONFIGURATION', module: deployment, message })
  if (
    specification?.experiment !== true ||
    typeof specification.authenticate !== 'function' ||
    typeof specification.authorize !== 'function' ||
    !Array.isArray(specification.operations) ||
    !specification.operations.length
  ) {
    invalid(
      'Service RPC is an experiment and requires explicit opt-in, operations, authentication, and authorization',
    )
    return null
  }
  const limits = serviceRpcLimits(specification)
  for (const [name, value, max] of [
    ['maxInFlight', limits.maxInFlight, 1024],
    ['maxTimeoutMs', limits.maxTimeoutMs, 120_000],
    ['maxBodyBytes', limits.maxBodyBytes, 16 * 1024 * 1024],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max)
      invalid(`Service RPC ${name} must be an integer between 1 and ${max}`)
  }
  return compileServiceRpc(specification.operations, manifest, deployment, diag)
}

/** @experimental Derive the portable public contracts from the composed deployment. */
export function serviceRpcContracts(
  spec: { name: string; serviceRpc?: ServiceRpcSpec },
  manifest: Manifest,
): readonly ServiceRpcContract[] {
  const diag = new Diagnostics()
  const bindings = checkServiceRpc(spec.serviceRpc, manifest, spec.name, diag)
  diag.throwIfAny()
  return [...(bindings?.values() ?? [])].map(({ contract }) => contract)
}
