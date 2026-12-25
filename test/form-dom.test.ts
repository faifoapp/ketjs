// attachForm over stand-ins for the few DOM classes it checks. The same scenarios were run in
// Chromium; here they guard how a held value finds its radio, checkbox and option again.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { attachForm, createFormSession, defineFormContract } from '@faifoapp/ketjs-view'
import type { FormValues } from '@faifoapp/ketjs-view'

class Control extends EventTarget {
  name = ''
  type = 'text'
  value = ''
  checked = false
  disabled = false
  multiple = false
  options: { value: string; selected: boolean }[] = []
  attributes = new Map<string, string>()
  constructor(state: Partial<Control> = {}) {
    super()
    Object.assign(this, state)
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
  }
  removeAttribute(name: string) {
    this.attributes.delete(name)
  }
  matches() {
    return this.disabled
  }
  focus() {}
}
class Input extends Control {}
class Select extends Control {}
class Textarea extends Control {}
class Button extends Control {}
class Form extends Control {
  elements: Control[]
  errors: { id: string; dataset: { formError: string }; textContent: string }[]
  constructor(elements: Control[], errors: string[] = []) {
    super()
    this.elements = elements
    this.errors = errors.map((field) => ({
      id: `${field}-error`,
      dataset: { formError: field },
      textContent: '',
    }))
  }
  querySelector() {
    return null
  }
  querySelectorAll() {
    return this.errors
  }
}
class Data {
  list: [string, string][] = []
  constructor(form: Form) {
    for (const element of form.elements) {
      if (element instanceof Select)
        for (const option of element.options)
          if (option.selected) this.list.push([element.name, option.value])
      if (element instanceof Input && (!/^(?:radio|checkbox)$/.test(element.type) || element.checked))
        this.list.push([element.name, element.value])
    }
  }
  entries() {
    return this.list[Symbol.iterator]()
  }
  [Symbol.iterator]() {
    return this.entries()
  }
}

const stand = { HTMLInputElement: Input, HTMLSelectElement: Select, HTMLTextAreaElement: Textarea }
const globals = { ...stand, HTMLButtonElement: Button, FormData: Data }
const held = new Map(Object.keys(globals).map((name) => [name, Reflect.get(globalThis, name)]))
Object.assign(globalThis, globals)
after(() => {
  for (const [name, value] of held) Reflect.set(globalThis, name, value)
})

const contract = defineFormContract<FormValues>('settings.v1', {
  fields: {
    active: { type: 'bool', required: true },
    size: { type: 'int' },
    days: { type: 'int', multiple: true },
    tags: { type: 'int', multiple: true },
    open: { type: 'bool' },
    terms: { type: 'bool' },
  },
})
const radios = (name: string, values: string[]) =>
  values.map((value) => new Input({ name, type: 'radio', value }))
const checked = (controls: Control[]) => controls.filter((control) => control.checked).map((c) => c.value)

const open = (initial: FormValues, yesNo = ['true', 'false']) => {
  const sent: FormValues[] = []
  const session = createFormSession(contract, {
    recordId: 'r1',
    revision: '1',
    initial,
    transport: async (submission) => {
      sent.push(submission.values)
      return { status: 'committed', accepted: submission.values, revision: '2', value: null }
    },
  })
  const active = radios('active', yesNo)
  const size = radios('size', ['1', '2'])
  const days = ['1', '2', '3'].map((value) => new Input({ name: 'days', type: 'checkbox', value }))
  const tags = new Select({
    name: 'tags',
    multiple: true,
    options: ['7', '8', '9'].map((value) => ({ value, selected: false })),
  })
  const shown = new Select({
    name: 'open',
    options: ['1', '0'].map((value) => ({ value, selected: false })),
  })
  const terms = new Input({ name: 'terms', type: 'checkbox', value: 'yes' })
  const form = new Form([...active, ...size, ...days, tags, shown, terms])
  const detach = attachForm(form as unknown as HTMLFormElement, session, { formatIssue: (i) => i.code })
  const choose = (radio: Control) => {
    for (const other of active) other.checked = other === radio
    form.dispatchEvent(new Event('change'))
  }
  return { session, sent, active, size, days, tags, shown, terms, detach, choose }
}

const initial = { active: true, size: 2, days: [1, 3], tags: [8], open: false, terms: true }

test('attachForm: radios, groups and lists show the values they encode', () => {
  const form = open(initial)
  assert.deepEqual(checked(form.active), ['true'], 'a boolean picks one radio, not all of them')
  assert.deepEqual(checked(form.size), ['2'])
  assert.deepEqual(checked(form.days), ['1', '3'])
  assert.deepEqual(
    form.tags.options.filter((option) => option.selected).map((option) => option.value),
    ['8'],
  )
  assert.equal(form.shown.value, '0')
  assert.equal(form.terms.checked, true, 'a single checkbox shows the boolean whatever its value')
  form.detach()

  const other = open({ ...initial, active: false }, ['1', '0'])
  assert.deepEqual(checked(other.active), ['0'], 'every spelling the schema accepts is recognised')
  other.detach()
  const none = open({ ...initial, active: null, size: null })
  assert.deepEqual([...checked(none.active), ...checked(none.size)], [])
  none.detach()
})

test('attachForm: submitting again after a save sends what the form shows', async () => {
  const form = open({ ...initial, active: false })
  form.choose(form.active[0] as Control)
  assert.equal((await form.session.submit()).status, 'committed')
  assert.deepEqual(checked(form.active), ['true'])

  form.choose(form.active[0] as Control)
  await form.session.submit()
  assert.deepEqual(
    form.sent.map((values) => [values.active, values.size, values.days]),
    [
      [true, 2, [1, 3]],
      [true, 2, [1, 3]],
    ],
  )
  form.detach()
})

const linked = (control: Control) => [
  control.getAttribute('aria-describedby'),
  control.getAttribute('aria-invalid'),
]

test('attachForm: an error describes the control options.control names', () => {
  const nested = defineFormContract<FormValues>('nested.v1', {
    fields: {
      name: { required: true },
      rows: { type: 'array', items: { type: 'object', fields: { weight: { required: true } } } },
    },
  })
  const session = createFormSession(nested, {
    recordId: 'r1',
    revision: '1',
    initial: { name: '', rows: [{ weight: '' }] },
    transport: async () => ({ status: 'refused', httpStatus: 403, code: null }),
  })
  // `name` is a hidden mirror of a combobox outside form.elements; the row control has no name.
  const hidden = new Input({ name: 'name', type: 'hidden' })
  const combobox = new Control()
  combobox.setAttribute('aria-describedby', 'hint')
  const weight = new Input()
  const form = new Form([hidden, weight], ['name', 'rows.0.weight'])
  const detach = attachForm(form as unknown as HTMLFormElement, session, {
    formatIssue: (issue) => issue.code,
    control: (issue) => (issue.field === 'name' ? combobox : weight) as unknown as HTMLElement,
  })
  assert.deepEqual([combobox, weight, hidden].map(linked), [
    ['hint', null],
    [null, null],
    [null, null],
  ])
  void session.submit()
  assert.deepEqual([combobox, weight, hidden].map(linked), [
    ['hint name-error', 'true'],
    ['rows.0.weight-error', 'true'],
    [null, null],
  ])
  session.set('rows', [{ weight: '2' }])
  assert.deepEqual([combobox, weight].map(linked), [
    ['hint name-error', 'true'],
    [null, null],
  ])
  session.set('name', 'Tea')
  assert.deepEqual(linked(combobox), ['hint', null])
  session.set('name', '')
  assert.deepEqual(linked(combobox), ['hint name-error', 'true'])
  detach()
  assert.deepEqual([combobox, weight, hidden].map(linked), [
    ['hint', null],
    [null, null],
    [null, null],
  ])
  assert.equal(combobox.disabled, false)
  session.dispose()
})

test('attachForm: a refused submission gives the controls back with the draft', async () => {
  const outcomes: string[] = []
  const session = createFormSession(contract, {
    recordId: 'r1',
    revision: '1',
    initial,
    transport: async () => ({ status: 'refused', httpStatus: 401, code: null }),
  })
  const size = new Input({ name: 'size', value: '2' })
  const form = new Form([size])
  const detach = attachForm(form as unknown as HTMLFormElement, session, {
    formatIssue: (issue) => issue.code,
    onOutcome: (outcome) => outcomes.push(outcome.status),
  })
  size.value = '7'
  form.dispatchEvent(Object.assign(new Event('submit'), { submitter: null }))
  assert.equal(size.disabled, true)
  await session.submit()
  await Promise.resolve()
  assert.equal(size.disabled, false)
  assert.equal(size.value, '7')
  assert.deepEqual(outcomes, ['refused'])
  detach()
  session.dispose()
})

/** A required `name` field with a native control and its error element, refused locally on submit. */
const described = (before: string | null) => {
  const session = createFormSession(
    defineFormContract<FormValues>('described.v1', { fields: { name: { required: true } } }),
    {
      recordId: 'r1',
      revision: '1',
      initial: { name: '' },
      transport: async () => ({ status: 'refused', httpStatus: 403, code: null }),
    },
  )
  const control = new Input({ name: 'name' })
  if (before !== null) control.setAttribute('aria-describedby', before)
  const form = new Form([control], ['name'])
  const attach = () =>
    attachForm(form as unknown as HTMLFormElement, session, { formatIssue: (issue) => issue.code })
  return { session, control, attach, ids: () => control.getAttribute('aria-describedby') }
}

test('attachForm: leaves a description the view renders after attaching', async () => {
  const { session, control, attach, ids } = described(null)
  const detach = attach()
  control.setAttribute('aria-describedby', 'name-hint')
  // A pass with no error to add must not rewrite what the view rendered.
  session.touch('other')
  assert.equal(ids(), 'name-hint')
  await session.submit()
  assert.equal(ids(), 'name-hint name-error')
  control.setAttribute('aria-describedby', 'name-help name-error')
  session.set('name', 'Tea')
  // The view wrote `name-error` itself this time, so it is no longer the adapter's to remove.
  assert.equal(ids(), 'name-help name-error')
  detach()
  assert.equal(ids(), 'name-help name-error')
  session.dispose()
})

test('attachForm: removes only the ids it added, when the error clears and on detach', async () => {
  const { session, control, attach, ids } = described('name-hint')
  const detach = attach()
  await session.submit()
  assert.equal(ids(), 'name-hint name-error')
  // Another script appends its own id and keeps the adapter's in place.
  control.setAttribute('aria-describedby', 'name-hint name-error tip')
  session.set('name', 'Tea')
  assert.equal(ids(), 'name-hint tip')
  session.set('name', '')
  assert.equal(ids(), 'name-hint tip name-error')
  detach()
  assert.equal(ids(), 'name-hint tip')
  session.dispose()
})

test('attachForm: detaching keeps a description rendered after attaching', () => {
  const { session, control, attach, ids } = described(null)
  const detach = attach()
  control.setAttribute('aria-describedby', 'name-error')
  detach()
  assert.equal(ids(), 'name-error')
  session.dispose()
})
