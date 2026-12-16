import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  asc,
  compileListFilter,
  compose,
  defineListSearch,
  defineModule,
  encodeListState,
  eq,
  from,
  migrateOne,
  parseListState,
  sqliteAdapter,
  table,
  tableNameFor,
} from '@faifoapp/ketjs'
import type { FilterNode, FilterOperator, ListState } from '@faifoapp/ketjs'

const model = defineModule({
  name: 'searchable',
  models: {
    Item: {
      scope: 'shared',
      fields: { id: 'id', name: 'text', kind: 'text', amount: 'int', active: 'bool', createdAt: 'datetime?' },
    },
  },
})
const manifest = compose([model])
const I = table(manifest, 'searchable.Item')
const spec = defineListSearch({
  key: 'items',
  searchable: [{ key: 'name', col: I.name! }],
  filterable: [
    { key: 'name', label: 'Name', col: I.name!, type: 'text' },
    { key: 'kind', label: 'Kind', col: I.kind!, type: 'selection', choices: ['a', 'b'] },
    { key: 'amount', label: 'Amount', col: I.amount!, type: 'number' },
    { key: 'active', label: 'Active', col: I.active!, type: 'boolean' },
  ],
  groupable: [
    { key: 'kind', label: 'Kind', col: I.kind! },
    { key: 'createdAt', label: 'Created', col: I.createdAt!, intervals: ['day', 'month', 'year'] },
  ],
  sortable: [{ key: 'name', label: 'Name', col: I.name! }],
  presets: [
    { key: 'a', label: 'A', group: 'kind', expr: eq(I.kind!, 'a') },
    { key: 'b', label: 'B', group: 'kind', expr: eq(I.kind!, 'b') },
    { key: 'active', label: 'Active', group: 'state', expr: eq(I.active!, true) },
  ],
  defaultSort: [{ key: 'name', dir: 'asc' }],
})

const state = (filters: FilterNode[] = []): ListState => ({
  q: '100%_safe',
  presets: ['a', 'b', 'active'],
  filters,
  groupBy: [{ key: 'createdAt', interval: 'month' }],
  sort: [{ key: 'name', dir: 'desc' }],
  openGroups: [['2026-08']],
  groupPages: { x: 2 },
  page: 3,
  includeArchived: true,
})

test('list search: canonical URL round-trips nested filters and group state', () => {
  const original = state([
    {
      kind: 'group',
      op: 'or',
      children: [
        { kind: 'rule', field: 'amount', operator: 'gte', value: 10 },
        { kind: 'rule', field: 'kind', operator: 'equals', value: 'b' },
      ],
    },
  ])
  const href = encodeListState(original, 'http://x/items?lang=vi&junk=kept')
  const parsed = parseListState(spec, new URL(href, 'http://x'))
  assert.deepEqual(parsed.state, original)
  assert.match(href, /lang=vi/)
  assert.match(href, /junk=kept/)
})

test('list search: same preset group is OR, other groups and custom rules are AND', () => {
  const expr = compileListFilter(
    spec,
    state([{ kind: 'rule', field: 'amount', operator: 'gte', value: 10 }]),
  )!
  assert.equal(expr.op, 'and')
  const json = JSON.stringify(expr)
  assert.match(json, /"op":"or".*"value":"a".*"value":"b"/)
  assert.match(json, /"value":true/)
  assert.match(json, /"value":10/)
})

test('list search: contains is case-insensitive and escapes SQL wildcard input', () => {
  const expr = compileListFilter(spec, state())!
  const json = JSON.stringify(expr)
  assert.match(json, /100\\\\%\\\\_safe/)
  assert.match(json, /"insensitive":true/)
  assert.match(json, /"escape":true/)
})

test('list search: a local datetime day compiles to a UTC half-open range across DST', () => {
  const withDatetime = defineListSearch({
    ...spec,
    key: 'items-datetime',
    filterable: [{ key: 'createdAt', label: 'Created', col: I.createdAt!, type: 'datetime' }],
  })
  const next = state([{ kind: 'rule', field: 'createdAt', operator: 'equals', value: '2026-03-08' }])
  next.q = undefined
  next.presets = []
  const expr = compileListFilter(withDatetime, next, { timezone: 'America/New_York' })!
  const json = JSON.stringify(expr)
  assert.match(json, /2026-03-08T05:00:00\.000Z/)
  assert.match(json, /2026-03-09T04:00:00\.000Z/)
})

test('list search: every datetime operator reads its value in the given timezone', async (t) => {
  const adapter = sqliteAdapter()
  await adapter.open()
  t.after(() => adapter.close())
  await migrateOne(adapter, manifest)
  // 22 August in Ho Chi Minh City runs from 17:00Z on the 21st to 17:00Z on the 22nd.
  const rows = {
    a: '2026-08-21T16:59:59.999Z',
    b: '2026-08-21T17:00:00.000Z',
    c: '2026-08-22T03:30:00.000Z',
    d: '2026-08-22T16:59:59.999Z',
    e: '2026-08-22T17:00:00.000Z',
  }
  for (const [id, at] of Object.entries(rows))
    await adapter.run(
      `INSERT INTO ${tableNameFor('searchable.Item')} (id, name, kind, amount, active, "createdAt") VALUES (?, ?, ?, ?, ?, ?)`,
      [id, id, 'x', 1, true, at],
    )
  const datetimes = defineListSearch({
    key: 'items-datetime',
    path: '/items',
    filterable: [
      {
        key: 'createdAt',
        label: 'Created',
        col: I.createdAt!,
        type: 'datetime',
        operators: ['equals', 'notEquals', 'gt', 'gte', 'lt', 'lte', 'between', 'anyOf', 'isSet', 'isNotSet'],
      },
    ],
  } as Parameters<typeof defineListSearch>[0])
  const matching = async (operator: FilterOperator, value?: unknown) => {
    const next = { ...state([{ kind: 'rule', field: 'createdAt', operator, value }]), presets: [] }
    next.q = undefined
    const expr = compileListFilter(datetimes, next, { timezone: 'Asia/Ho_Chi_Minh' })!
    const { text, params } = from(I).where(expr).orderBy(asc(I.id!)).toSQL()
    return (await adapter.all(text, params)).map((row) => row.id).join('')
  }
  // A date alone is the whole local day.
  const day = '2026-08-22'
  assert.equal(await matching('lt', day), 'a')
  assert.equal(await matching('equals', day), 'bcd')
  assert.equal(await matching('gt', day), 'e')
  assert.equal(await matching('gte', day), 'bcde')
  assert.equal(await matching('lte', day), 'abcd')
  assert.equal(await matching('notEquals', day), 'ae')
  assert.equal(await matching('between', [day, '2026-08-23']), 'bcd')
  assert.equal(await matching('anyOf', ['2026-08-21', '2026-08-23']), 'ae')
  // With a time it is one instant, as local wall time or with its own offset.
  for (const at of ['2026-08-22T10:30', '2026-08-22T03:30:00Z', '2026-08-22T05:30:00+02:00']) {
    assert.equal(await matching('equals', at), 'c', at)
    assert.equal(await matching('notEquals', at), 'abde')
    assert.equal(await matching('gt', at), 'de')
    assert.equal(await matching('gte', at), 'cde')
    assert.equal(await matching('lt', at), 'ab')
    assert.equal(await matching('lte', at), 'abc')
    assert.equal(await matching('between', [at, '2026-08-23']), 'cd')
  }
  assert.equal(await matching('isSet'), 'abcde')
  for (const [operator, value] of [
    ['gt', 'soon'],
    ['equals', '2026-02-30'],
    ['lte', null],
    ['between', [day]],
    ['between', [day, 'later']],
  ] as const)
    await assert.rejects(matching(operator, value), { code: 'E_LIST_FILTER' }, operator)
})

test('list search: stale URL fields are dropped while invalid custom filters are rejected', () => {
  const parsed = parseListState(spec, new URL('/items?group=ghost&preset=nope&sort=wat:up', 'http://x'))
  assert.deepEqual(parsed.state.groupBy, [])
  assert.deepEqual(parsed.state.presets, [])
  assert.equal(parsed.warnings.length, 3)
  assert.throws(
    () => compileListFilter(spec, state([{ kind: 'rule', field: 'ghost', operator: 'equals', value: 1 }])),
    (error: unknown) => (error as { code?: string }).code === 'E_LIST_FILTER',
  )
})

test('list search: a URL filter whose value cannot be read is dropped with a warning', () => {
  const dated = defineListSearch({
    key: 'dated',
    filterable: [
      { key: 'createdAt', label: 'Created', col: I.createdAt!, type: 'datetime' },
      { key: 'amount', label: 'Amount', col: I.amount!, type: 'number' },
    ],
  })
  const parse = (field: string, operator: FilterOperator, value?: unknown) => {
    const rule: FilterNode = { kind: 'rule', field, operator, ...(value === undefined ? {} : { value }) }
    const { state: parsed, warnings } = parseListState(
      dated,
      new URL(
        encodeListState({ ...state([rule]), presets: [], groupBy: [], sort: [] }, 'http://x/items'),
        'http://x',
      ),
    )
    if (parsed.filters.length) compileListFilter(dated, parsed, { timezone: 'Asia/Ho_Chi_Minh' })
    return { kept: parsed.filters.length, warnings }
  }
  for (const [field, operator, value] of [
    ['createdAt', 'gte', ''],
    ['createdAt', 'equals', 'soon'],
    ['createdAt', 'equals', '2026-02-30'],
    ['createdAt', 'lte', null],
    ['createdAt', 'between', ['2026-03-08', '']],
    ['createdAt', 'between', '2026-03-08'],
    ['amount', 'between', [1]],
  ] as const)
    assert.deepEqual(parse(field, operator, value), { kept: 0, warnings: ['invalid filter'] }, operator)
  for (const [field, operator, value] of [
    ['createdAt', 'gte', '2026-03-08'],
    ['createdAt', 'equals', '2026-03-08T09:30'],
    ['createdAt', 'between', ['2026-03-08', '2026-03-09T00:00:00Z']],
    ['createdAt', 'isSet', undefined],
    ['amount', 'between', [1, 2]],
  ] as const)
    assert.deepEqual(parse(field, operator, value), { kept: 1, warnings: [] }, operator)
})

test('list search: nesting and rule limits are enforced server-side', () => {
  let node: FilterNode = { kind: 'rule', field: 'active', operator: 'isTrue' }
  for (let i = 0; i < 4; i++) node = { kind: 'group', op: 'and', children: [node] }
  assert.throws(
    () => compileListFilter(spec, state([node])),
    (error: unknown) => (error as { code?: string }).code === 'E_LIST_FILTER',
  )
})
