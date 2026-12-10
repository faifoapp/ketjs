import { ScalarType } from '@bufbuild/protobuf'
import type { DescField, DescMessage, DescMethod, DescMethodUnary, Message } from '@bufbuild/protobuf'
import { reflect } from '@bufbuild/protobuf/reflect'
import type { ReflectMessage } from '@bufbuild/protobuf/reflect'
import { Edition, FeatureSet_FieldPresence } from '@bufbuild/protobuf/wkt'
import { serviceRpcOperationKey } from '../kernel/service-rpc.ts'
import type { ServiceRpcContract } from '../kernel/service-rpc.ts'
import { parseType } from '../kernel/types.ts'
import type { FieldBase } from '../types.ts'

/** @experimental Map one operation field to author-assigned Protobuf field numbers. */
export type ServiceRpcProtobufField = Readonly<{
  number: number
  /** For a nullable `T?`, a message with a two-case oneof. An absent wrapper means omitted. */
  nullable?: Readonly<{ value: number; null: number }>
  /** An exhaustive, reversible mapping from Protobuf enum numbers to Ket text. */
  enum?: Readonly<Record<number, string>>
}>

type Fields = Readonly<Record<string, ServiceRpcProtobufField>>

/** @experimental Bind one generated unary descriptor to one published operation version. */
export type ServiceRpcProtobufBinding = Readonly<{
  method: DescMethod
  name: string
  version: number
  input: Fields
  output:
    | Readonly<{ kind: 'none' }>
    | Readonly<{ kind: 'one'; fields: Fields }>
    | Readonly<{ kind: 'optional' | 'many'; row: number; fields: Fields }>
}>

const explicit = FeatureSet_FieldPresence.EXPLICIT
const signed64 = [ScalarType.INT64, ScalarType.SINT64, ScalarType.SFIXED64]
const minInt = BigInt(Number.MIN_SAFE_INTEGER)
const maxInt = BigInt(Number.MAX_SAFE_INTEGER)
const isUnary = (method: DescMethod): method is DescMethodUnary => method.methodKind === 'unary'

function noUnknown(row: ReflectMessage): void {
  if (row.getUnknown()?.length) throw new TypeError('Unknown Protobuf request field')
}

function fieldCodec(
  base: FieldBase,
  field: DescField,
  literals: ServiceRpcProtobufField['enum'],
  fail: (why: string) => never,
): { decode(value: unknown): unknown; encode(value: unknown): unknown } {
  if (field.fieldKind === 'enum') {
    if (base !== 'text' || !literals) return fail('an enum must explicitly map to text')
    const entries = Object.entries(literals)
    const numbers = new Set(field.enum.values.map(({ number }) => number))
    const from = new Map<number, string>()
    const to = new Map<string, number>()
    for (const [key, literal] of entries) {
      const number = Number(key)
      if (String(number) !== key || !numbers.has(number) || typeof literal !== 'string' || to.has(literal))
        return fail('enum mapping must be reversible and use declared numbers')
      from.set(number, literal)
      to.set(literal, number)
    }
    if (from.size !== numbers.size) return fail('enum mapping must account for every declared number')
    return {
      decode(value) {
        const literal = from.get(value as number)
        if (literal === undefined) throw new TypeError('Unknown Protobuf enum number')
        return literal
      },
      encode(value) {
        const number = to.get(value as string)
        if (number === undefined) throw new TypeError('Operation output is outside its Protobuf enum')
        return number
      },
    }
  }
  if (field.fieldKind !== 'scalar' || literals) return fail('incompatible field type')
  if (base === 'int') {
    if (!signed64.includes(field.scalar)) return fail('int requires a signed 64-bit scalar')
    return {
      decode(value) {
        if (typeof value !== 'bigint' || value < minInt || value > maxInt)
          throw new TypeError('Protobuf integer is outside the safe integer range')
        return Number(value)
      },
      encode: (value) => BigInt(value as number),
    }
  }
  const expected =
    base === 'float' ? ScalarType.DOUBLE : base === 'bool' ? ScalarType.BOOL : ScalarType.STRING
  if (field.scalar !== expected) return fail(`incompatible Protobuf scalar for ${base}`)
  if (base === 'json')
    return { decode: (value) => JSON.parse(value as string), encode: (value) => JSON.stringify(value) }
  return { decode: (value) => value, encode: (value) => value }
}

function compileRow(
  schema: DescMessage,
  fields: Readonly<Record<string, string>>,
  mapping: Fields,
  fail: (why: string) => never,
) {
  if (schema.file.edition !== Edition.EDITION_PROTO3) fail('row messages must use proto3')
  const keys = Object.keys(fields)
  if (keys.length !== Object.keys(mapping).length || keys.length !== schema.fields.length)
    fail('every operation field and every Protobuf field must be mapped')
  const used = new Set<number>()
  const slots = keys.map((key) => {
    const mapped = Object.hasOwn(mapping, key) ? mapping[key] : undefined
    const field = schema.fields.find(({ number }) => number === mapped?.number)
    const site = (why: string) => fail(`${schema.typeName}.${key}: ${why}`)
    if (!field || !mapped || used.has(field.number) || field.oneof || field.presence !== explicit)
      return site('expected a unique, explicitly present field')
    used.add(field.number)
    const type = parseType(fields[key]!)
    if (!type.ok) return site('invalid operation type')
    if (!type.optional) {
      if (mapped.nullable) return site('required fields cannot have a nullable wrapper')
      const codec = fieldCodec(type.base, field, mapped.enum, site)
      return {
        key,
        read(row: ReflectMessage) {
          if (!row.isSet(field)) throw new TypeError('Required Protobuf request field is absent')
          return codec.decode(row.get(field))
        },
        write(row: ReflectMessage, value: unknown) {
          row.set(field, codec.encode(value))
        },
      }
    }
    if (field.fieldKind !== 'message' || field.message.file.edition !== Edition.EDITION_PROTO3)
      return site('nullable fields require a proto3 message wrapper')
    const valueField = field.message.fields.find(({ number }) => number === mapped.nullable?.value)
    const nullField = field.message.fields.find(({ number }) => number === mapped.nullable?.null)
    if (
      field.message.fields.length !== 2 ||
      !valueField?.oneof ||
      nullField?.oneof !== valueField.oneof ||
      valueField === nullField ||
      nullField.fieldKind !== 'enum' ||
      nullField.enum.typeName !== 'google.protobuf.NullValue'
    )
      return site('nullable wrapper must have a value and google.protobuf.NullValue in one oneof')
    const codec = fieldCodec(type.base, valueField, mapped.enum, site)
    return {
      key,
      read(row: ReflectMessage) {
        if (!row.isSet(field)) return undefined
        const wrap = row.get(field)
        noUnknown(wrap)
        if (wrap.isSet(nullField) && wrap.get(nullField) === 0) return null
        if (wrap.isSet(valueField)) return codec.decode(wrap.get(valueField))
        throw new TypeError('Nullable wrapper has no valid value')
      },
      write(row: ReflectMessage, value: unknown) {
        if (value === undefined) return
        const wrap = reflect(field.message)
        if (value === null) wrap.set(nullField, 0)
        else wrap.set(valueField, codec.encode(value))
        row.set(field, wrap)
      },
    }
  })
  return {
    decode(message: Message) {
      const row = reflect(schema, message)
      noUnknown(row)
      const input: Record<string, unknown> = Object.create(null)
      for (const slot of slots) {
        const value = slot.read(row)
        if (value !== undefined) input[slot.key] = value
      }
      return input
    },
    encode(value: unknown) {
      const row = reflect(schema)
      const data = value as Record<string, unknown>
      for (const slot of slots) slot.write(row, data[slot.key])
      return row
    },
  }
}

function compileOutput(
  schema: DescMessage,
  fields: Readonly<Record<string, string>>,
  output: ServiceRpcProtobufBinding['output'],
  fail: (why: string) => never,
): (value: unknown) => Message {
  if (schema.file.edition !== Edition.EDITION_PROTO3) return fail('response messages must use proto3')
  if (output.kind === 'one') {
    const codec = compileRow(schema, fields, output.fields, fail)
    return (value) => codec.encode(value).message
  }
  if (output.kind === 'none') {
    if (schema.fields.length) return fail('none requires an empty response message')
    return () => reflect(schema).message
  }
  const field = schema.fields.find(({ number }) => number === output.row)
  if (schema.fields.length !== 1 || !field) return fail('expected exactly one mapped response wrapper field')
  if (output.kind === 'optional') {
    if (field.fieldKind !== 'message' || field.oneof) return fail('optional requires a singular row message')
    const codec = compileRow(field.message, fields, output.fields, fail)
    return (value) => {
      const response = reflect(schema)
      if (value !== null) response.set(field, codec.encode(value))
      return response.message
    }
  }
  if (field.fieldKind !== 'list' || field.listKind !== 'message')
    return fail('many requires a repeated row message')
  const codec = compileRow(field.message, fields, output.fields, fail)
  return (value) => {
    const response = reflect(schema)
    const rows = response.get(field)
    for (const row of value as unknown[]) rows.add(codec.encode(row))
    return response.message
  }
}

export function compileServiceRpcProtobuf(
  contracts: readonly ServiceRpcContract[],
  bindings: readonly ServiceRpcProtobufBinding[],
) {
  const methods = new Set<string>()
  const targets = new Set<string>()
  const published = new Map(contracts.map((c) => [serviceRpcOperationKey(c.name, c.version), c]))
  return bindings.map(({ method, name, version, input, output }) => {
    const key = serviceRpcOperationKey(name, version)
    const path = `/${method.parent.typeName}/${method.name}`
    const fail = (why: string): never => {
      throw new TypeError(`Service RPC Protobuf binding ${path} -> ${key}: ${why}`)
    }
    if (!isUnary(method)) return fail('only unary methods are supported')
    const contract = published.get(key)
    if (!contract) return fail('operation is not published in this deployment')
    if (!method.parent.typeName.split('.').slice(0, -1).join('.').endsWith(`.v${version}`))
      return fail('the Protobuf package must end in the operation version (for example, inventory.v1)')
    if (methods.has(path) || targets.has(key)) return fail('duplicate method or operation binding')
    if (contract.returns !== output.kind) return fail('response cardinality does not match the operation')
    methods.add(path)
    targets.add(key)
    return {
      method,
      path,
      name: contract.name,
      version: contract.version,
      decode: compileRow(method.input, contract.input, input, fail).decode,
      encode: compileOutput(method.output, contract.output, output, fail),
    }
  })
}
