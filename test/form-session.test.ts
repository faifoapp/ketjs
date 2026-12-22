import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KetError } from '@faifoapp/ketjs'
import {
  createFormSession,
  defineFormContract,
  formActionTransport,
  formIssuePath,
  signal,
  validateForm,
  validationIssue,
} from '@faifoapp/ketjs-view'
import type { FormOutcome, FormSubmission, FormTransport } from '@faifoapp/ketjs-view'

type Setup = {
  name: string
  note: string | null
  active: boolean
  variants: Array<{
    rowKey: string
    id: string | null
    barcode: string | null
    weight: string
    valueIds: Record<string, string>
  }>
}
const contract = defineFormContract<Setup>('example.variant-setup.v1', {
  fields: {
    name: { required: true, trim: true },
    note: { nullable: true, empty: 'null', required: true },
    active: { type: 'bool', default: false },
    variants: {
      type: 'array',
      required: true,
      maxItems: 4,
      key: 'rowKey',
      items: {
        type: 'object',
        fields: {
          rowKey: { type: 'id', required: true },
          id: { type: 'id', required: true, nullable: true },
          barcode: { nullable: true, empty: 'null', required: true },
          weight: { type: 'decimal', required: true, min: 0 },
          valueIds: { type: 'record', required: true, entries: { type: 'id', required: true } },
        },
      },
    },
  },
})
const initial = (): Setup => ({
  name: 'Tea',
  note: null,
  active: true,
  variants: [{ rowKey: 'draft-1', id: null, barcode: null, weight: '1', valueIds: { color: 'red' } }],
})

test('nested forms reject malformed replacement lists, foreign fields, limits and duplicate keys', () => {
  for (const variants of [
    {},
    null,
    '[]',
    [null],
    [{ ...initial().variants[0], weight: 'bad' }],
    Array(5).fill(initial().variants[0]),
    [initial().variants[0], initial().variants[0]],
  ]) {
    assert.equal(validateForm(contract.schema, { ...initial(), variants }).valid, false)
  }
  assert.equal(validateForm(contract.schema, { ...initial(), variants: [] }).valid, true)
  assert.equal(
    validateForm(contract.schema, { ...initial(), variants: [{ ...initial().variants[0], admin: true }] })
      .valid,
    false,
  )
  const invalid = validateForm(contract.schema, {
    ...initial(),
    variants: [{ ...initial().variants[0], weight: 'bad' }],
  })
  assert.deepEqual(invalid.issues[0].path, ['variants', { key: 'draft-1' }, 'weight'])
  assert.equal(invalid.issues[0].field, 'variants.0.weight')
})

test('explicit null, blank clearing, unchecked false and empty arrays survive normalization', () => {
  assert.equal(validateForm(contract.schema, { ...initial(), name: '   ' }).valid, false)
  const result = validateForm(contract.schema, { ...initial(), note: '', active: false, variants: [] })
  assert.equal(result.valid, true)
  assert.deepEqual(result.values, { name: 'Tea', note: null, active: false, variants: [] })
  const absent = { ...initial() } as Record<string, unknown>
  delete absent.note
  assert.equal(validateForm(contract.schema, absent).valid, false)
  const raw = JSON.parse('{"__proto__":"safe"}')
  const safe = validateForm({ fields: { ['__proto__']: { required: true } } }, raw)
  assert.equal(Object.getPrototypeOf(safe.values), Object.prototype)
  assert.equal(Object.hasOwn(safe.values, '__proto__'), true)
})

test('native blank and boolean representations do not make an unchanged draft dirty', () => {
  const session = createFormSession(contract, {
    initial: initial(),
    recordId: 'p1',
    revision: 'r0',
    transport: async () => ({ status: 'conflict', issues: [] }),
  })
  session.set('note', '')
  session.set('active', 'true')
  assert.equal(session.dirty(), false)
  assert.equal('set' in session.values, false)
  session.dispose()
})

test('dirty comparison caches baseline validation while draft constraints and new baselines stay fresh', async () => {
  let checks = 0
  const contract = defineFormContract<{ quantity: number; limit: number }>('cached-baseline', {
    fields: { quantity: { type: 'int', required: true }, limit: { type: 'int', required: true } },
    validate: (values) => {
      checks++
      return values.quantity !== undefined && values.limit !== undefined && values.quantity > values.limit
        ? validationIssue('quantity', 'limit')
        : true
    },
  })
  const session = createFormSession(contract, {
    recordId: 'p1',
    revision: 'r0',
    initial: { quantity: 1, limit: 5 },
    transport: async (request) => ({
      status: 'committed',
      accepted: { ...request.values, limit: 9 },
      revision: 'r3',
      value: null,
    }),
  })
  assert.equal(checks, 2)
  session.set('quantity', 2)
  session.set('quantity', 3)
  assert.equal(checks, 4)
  assert.equal(session.dirty(), true)
  session.set('limit', 2)
  assert.equal(checks, 5)
  assert.equal(session.errors('quantity', false)[0].code, 'limit')
  assert.equal(session.reset(), true)
  assert.equal(checks, 6)
  assert.equal(session.dirty(), false)
  assert.equal(session.receive({ values: { quantity: 4, limit: 8 }, revision: 'r2' }), true)
  assert.equal(checks, 8)
  assert.equal(session.dirty(), false)
  session.set('quantity', 5)
  assert.equal(checks, 9)
  assert.equal((await session.submit()).status, 'committed')
  assert.equal(checks, 12)
  assert.deepEqual(session.values(), { quantity: 5, limit: 9 })
  assert.equal(session.dirty(), false)
  session.set('quantity', 6)
  assert.equal(checks, 13)
  assert.equal(session.dirty(), true)
  session.dispose()
})

test('cached baseline validation tracks reactive rule dependencies and disposes them', () => {
  const maximum = signal(5)
  let checks = 0
  const contract = defineFormContract<{ quantity: number }>('reactive-baseline', {
    fields: { quantity: { type: 'int', required: true } },
    validate: (values) => {
      checks++
      const limit = maximum()
      return values.quantity !== undefined && values.quantity > limit
        ? validationIssue('quantity', 'limit')
        : true
    },
  })
  const session = createFormSession(contract, {
    recordId: 'p1',
    revision: null,
    initial: { quantity: 2 },
    transport: async (request) => ({
      status: 'committed',
      accepted: request.values,
      revision: 'r1',
      value: null,
    }),
  })
  maximum.set(1)
  assert.equal(checks, 4)
  assert.equal(session.errors('quantity', false)[0].code, 'limit')
  assert.equal(session.dirty(), false)
  maximum.set(5)
  assert.equal(checks, 6)
  assert.equal(session.valid(), true)
  session.dispose()
  maximum.set(0)
  assert.equal(checks, 6)
})

test('a server index is mapped with the submitted row keys', () => {
  assert.deepEqual(formIssuePath(contract, initial(), 'variants.0.valueIds.color'), [
    'variants',
    { key: 'draft-1' },
    'valueIds',
    'color',
  ])
})

test('session owns immutable snapshots, single-flight submit and the accepted baseline', async () => {
  let finish!: (outcome: FormOutcome<Setup>) => void
  let received!: Readonly<FormSubmission<Setup>>
  const input = initial()
  const session = createFormSession(contract, {
    initial: input,
    recordId: 'p1',
    revision: 'r0',
    transport: (submission) => {
      received = submission
      return new Promise<FormOutcome<Setup>>((resolve) => {
        finish = resolve
      })
    },
  })
  input.variants[0].weight = '99'
  assert.equal(session.values().variants[0].weight, '1')
  session.set('name', '  Coffee  ')
  const one = session.submit()
  assert.equal(session.submit(), one)
  assert.equal(session.set('name', 'lost'), false)
  assert.equal(session.reset(), false)
  await Promise.resolve()
  assert.equal(received.values.name, 'Coffee')
  finish({
    status: 'committed',
    accepted: { ...received.values, variants: [{ ...received.values.variants[0], id: 'v1' }] },
    revision: 'r1',
    value: {},
  })
  assert.equal((await one).status, 'committed')
  assert.equal(session.values().variants[0].id, 'v1')
  assert.equal(session.dirty(), false)
  assert.equal(session.revision(), 'r1')
  session.dispose()
})

test('an unknown outcome retains the exact intent until retry resolves it', async () => {
  const calls: Readonly<FormSubmission<Setup>>[] = []
  const session = createFormSession(contract, {
    initial: initial(),
    recordId: 'p1',
    revision: 'r0',
    transport: async (input) => {
      calls.push(input)
      if (calls.length === 1) throw new Error('response lost after commit')
      return { status: 'committed', accepted: input.values, revision: 'r1', value: {} }
    },
  })
  session.set('name', 'Coffee')
  assert.equal((await session.submit()).status, 'unknown')
  assert.equal(session.dirty(), true)
  assert.equal(session.receive({ values: initial(), revision: 'r1' }), false)
  assert.equal(session.set('name', 'other'), false)
  await session.retry()
  assert.equal(calls[0], calls[1])
  assert.equal(session.locked(), false)
  session.dispose()
})

test('refusals retain drafts and unrelated server issues; dirty scopes refuse background refresh', async () => {
  const session = createFormSession(contract, {
    initial: initial(),
    recordId: 'p1',
    revision: 'r0',
    transport: async () => ({
      status: 'invalid',
      issues: [validationIssue('name', 'taken'), validationIssue('variants.0.barcode', 'taken')],
    }),
  })
  session.set('name', 'Coffee')
  await session.submit()
  session.set('name', 'Green tea')
  assert.equal(session.errors('variants.0.barcode').length, 1)
  assert.equal(session.errors('name').length, 0)
  assert.equal(session.receive({ values: initial(), revision: 'r2' }), false)
  assert.equal(session.revision(), 'r0')
  assert.equal(session.reset(), true)
  assert.equal(session.receive({ values: initial(), revision: 'r2' }), true)
  session.dispose()
})

test('transport sends one intent through the existing function boundary and refuses non-outcomes', async () => {
  let body: Record<string, unknown> = {}
  const transport = formActionTransport<Setup>('product.save', {
    fetch: async (url, options) => {
      assert.equal(url, '/_ket/fn/product.save')
      assert.equal((options!.headers as Record<string, string>)['idempotency-key'], 'intent-1')
      body = JSON.parse(String(options!.body))
      return Response.json({
        ok: true,
        value: { status: 'committed', accepted: initial(), revision: 'r1', value: {} },
      })
    },
  })
  const result = await transport(
    {
      contractId: contract.id,
      recordId: 'p1',
      mutationId: 'intent-1',
      expectedRevision: 'r0',
      values: initial(),
    },
    new AbortController().signal,
  )
  assert.equal(result.status, 'committed')
  assert.equal(Object.hasOwn(body, 'mutationId'), false)
})

test('nested attribute values keep two stable keys and bound cross-field validation', () => {
  let refinements = 0
  const schema = {
    fields: {
      lines: {
        type: 'array' as const,
        required: true,
        key: 'attributeId',
        items: {
          type: 'object' as const,
          fields: {
            attributeId: { required: true },
            values: {
              type: 'array' as const,
              required: true,
              key: 'valueId',
              items: {
                type: 'object' as const,
                fields: {
                  valueId: { required: true },
                  priceExtra: { type: 'decimal' as const, required: true },
                },
              },
            },
          },
        },
      },
    },
    validate: () => {
      refinements++
      return true as const
    },
  }
  const invalid = validateForm(schema, {
    lines: [{ attributeId: 'size', values: [{ valueId: 'large', priceExtra: 'bad' }] }],
  })
  assert.equal(invalid.valid, false)
  assert.deepEqual(invalid.issues[0].path, [
    'lines',
    { key: 'size' },
    'values',
    { key: 'large' },
    'priceExtra',
  ])
  assert.equal(invalid.issues[0].field, 'lines.0.values.0.priceExtra')
  assert.equal(refinements, 0)
  assert.equal(validateForm(schema, { lines: [] }).valid, true)
  assert.equal(refinements, 1)
})

test('array keys stay unique after normalization', () => {
  const result = validateForm(
    {
      fields: {
        rows: {
          type: 'array',
          key: 'key',
          items: { type: 'object', fields: { key: { required: true, trim: true } } },
        },
      },
    },
    { rows: [{ key: 'one' }, { key: ' one ' }] },
  )
  assert.equal(result.valid, false)
  assert.ok(result.issues.some((issue) => issue.code === 'row_key'))
})

test('a malformed refusal is an uncertain result, not a corrupted issue signal', async () => {
  const session = createFormSession(contract, {
    initial: initial(),
    recordId: 'p1',
    revision: 'r0',
    transport: async () => ({ status: 'invalid', issues: null }) as unknown as FormOutcome<Setup>,
  })
  assert.equal((await session.submit()).status, 'unknown')
  assert.deepEqual(session.issues(), [])
  assert.equal(session.locked(), true)
  session.dispose()
})

const submission = (): FormSubmission<Setup> => ({
  contractId: contract.id,
  recordId: 'p1',
  mutationId: 'intent-1',
  expectedRevision: 'r0',
  values: initial(),
})
const answering = (response: () => Response | Promise<Response>) =>
  formActionTransport<Setup>('product.save', { fetch: async () => response() })
const signalled = () => new AbortController().signal
// The body the function endpoint sends for a KetError.
const refusing = (status: number, code: string | null = null): FormTransport<Setup> =>
  answering(() =>
    code
      ? Response.json(new KetError({ code, message: 'refused' }).toJSON(), { status })
      : new Response('<html>', { status }),
  )

test('the function transport reports an answer that proves nothing ran as refused', async () => {
  for (const status of [401, 403, 404, 405, 413, 415, 429])
    assert.deepEqual(await refusing(status)(submission(), signalled()), {
      status: 'refused',
      httpStatus: status,
      code: null,
    })
  assert.deepEqual(await refusing(403, 'E_FN_NOT_PERMITTED')(submission(), signalled()), {
    status: 'refused',
    httpStatus: 403,
    code: 'E_FN_NOT_PERMITTED',
  })
  // ketjs rolls the transaction back before it answers with one of its own codes.
  for (const [status, code] of [
    [400, 'E_ATOMIC_KEY_REQUIRED'],
    [409, 'E_CONFLICT'],
    [409, 'conflict'],
    [400, 'out_of_stock'],
  ] as const)
    assert.equal((await refusing(status, code)(submission(), signalled())).status, 'refused')
})

test('a 400 or 409 that ketjs did not write keeps the intent and its mutation ID', async () => {
  for (const status of [400, 409])
    for (const body of [
      { code: '' },
      { code: 'upstream_pending' },
      { code: 'E_CONFLICT' },
      { code: 'upstream_pending', message: 'still running' },
      new KetError({ code: '', message: 'refused' }).toJSON(),
      { ...new KetError({ code: 'E_CONFLICT', message: '' }).toJSON(), code: 409 },
      ['E_CONFLICT'],
      'E_CONFLICT',
    ]) {
      const sent: string[] = []
      let next = 0
      const transport = answering(() => Response.json(body, { status }))
      const session = createFormSession(contract, {
        recordId: 'p1',
        revision: 'r0',
        initial: initial(),
        mutationId: () => String(++next),
        transport: (submission, signal) => {
          sent.push(submission.mutationId)
          return transport(submission, signal)
        },
      })
      session.set('name', 'Changed')
      const label = `${status} ${JSON.stringify(body)}`
      assert.equal((await session.submit()).status, 'unknown', label)
      assert.equal(session.locked(), true, label)
      await session.retry()
      assert.deepEqual(sent, ['1', '1'], label)
      session.dispose()
    }
})

test('the function transport never calls an ambiguous answer refused', async () => {
  for (const [status, code] of [
    [400, null],
    [400, 'E_IDEMPOTENCY_IN_FLIGHT'],
    [400, 'E_IDEMPOTENCY_CONFLICT'],
    [408, null],
    [409, null],
    [422, null],
    [500, 'E_INTERNAL'],
    [502, null],
    [503, null],
    [504, null],
  ] as const)
    await assert.rejects(refusing(status, code)(submission(), signalled()), `${status} ${code}`)
  await assert.rejects(answering(() => Promise.reject(new TypeError('offline')))(submission(), signalled()))
  await assert.rejects(answering(() => new Response('<html>sign in'))(submission(), signalled()))
})

test('a refusal keeps the draft, unlocks it and submits again as a new intent', async () => {
  for (const status of [401, 403]) {
    const calls: Readonly<FormSubmission<Setup>>[] = []
    const session = createFormSession(contract, {
      initial: initial(),
      recordId: 'p1',
      revision: 'r0',
      transport: async (input, signal) => {
        calls.push(input)
        if (calls.length === 1) return refusing(status)(input, signal)
        return { status: 'committed', accepted: input.values, revision: 'r1', value: {} }
      },
    })
    session.set('name', 'Coffee')
    const refusal = { status: 'refused', httpStatus: status, code: null }
    assert.deepEqual(await session.submit(), refusal)
    assert.equal(session.status(), 'refused')
    assert.deepEqual(session.refusal(), refusal)
    assert.equal(session.locked(), false)
    assert.equal(session.dirty(), true)
    assert.equal(session.values().name, 'Coffee')
    assert.equal(session.revision(), 'r0')
    assert.equal(session.set('name', 'Green tea'), true)
    assert.equal(session.refusal(), null)
    assert.equal((await session.submit()).status, 'committed')
    assert.equal(calls[1]!.values.name, 'Green tea')
    assert.notEqual(calls[1]!.mutationId, calls[0]!.mutationId)
    session.dispose()
  }
})

test('a refused retry cannot prove what the lost attempt did, so the intent stays', async () => {
  const calls: Readonly<FormSubmission<Setup>>[] = []
  const session = createFormSession(contract, {
    initial: initial(),
    recordId: 'p1',
    revision: 'r0',
    transport: async (input, signal) => {
      calls.push(input)
      if (calls.length === 1) throw new TypeError('offline')
      if (calls.length === 2) return refusing(401)(input, signal)
      return { status: 'committed', accepted: input.values, revision: 'r1', value: {} }
    },
  })
  session.set('name', 'Coffee')
  assert.deepEqual(await session.submit(), { status: 'unknown' })
  assert.equal(session.refusal(), null)
  const refusal = { status: 'refused', httpStatus: 401, code: null }
  assert.deepEqual(await session.retry(), { status: 'unknown', refusal })
  assert.equal(session.status(), 'unknown')
  assert.deepEqual(session.refusal(), refusal)
  assert.equal(session.locked(), true)
  assert.equal(session.set('name', 'other'), false)
  assert.equal((await session.retry()).status, 'committed')
  assert.equal(calls[1], calls[0])
  assert.equal(calls[2], calls[0])
  assert.equal(session.refusal(), null)
  session.dispose()
})
