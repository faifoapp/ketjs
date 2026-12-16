// A form control has two layers: the attribute, which is its default, and the live state a user
// or a script sets. Once a user touches a control its attribute no longer reaches the screen, so
// a binding that writes only the attribute works until the first keystroke and never after it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { document, parseFragment } from './helpers/dom.ts'
import type { TControl, TNode } from './helpers/dom.ts'
import {
  createRoot,
  domHost,
  each,
  html,
  hydrateRoot,
  mount,
  renderToString,
  signal,
} from '@faifoapp/ketjs-view'
import type { HostNode, TemplateResult } from '@faifoapp/ketjs-view'

const client = (view: () => TemplateResult) => {
  const container = document.createElement('div')
  mount(domHost(document), container as unknown as HostNode, view)
  return container
}
const all = (root: TNode, selector: string) => root.querySelectorAll(selector) as TControl[]
const one = (root: TNode, selector: string) => all(root, selector)[0] as TControl

test('controls: clearing the state clears an input the user typed in', () => {
  const draft = signal('')
  const container = client(
    () => html`<input value=${draft()} on:input=${(e: { target: TControl }) => draft.set(e.target.value)}>`,
  )
  const input = one(container, 'input')
  for (const typed of ['a', 'ab', 'abc']) {
    input.user({ value: typed })
    input.fire('input', { target: input })
  }
  assert.equal(draft(), 'abc')
  assert.equal(input.writes, 0, 'typing into a bound field never assigns it, so the caret stays')

  draft.set('')
  assert.equal(input.value, '')
  assert.equal(input.getAttribute('value'), '', 'the attribute still follows, as SSR writes it')
  draft.set('seeded')
  assert.equal(input.value, 'seeded')
  assert.equal(input.writes, 2)
})

test('controls: a render that does not change the binding leaves what the user typed', () => {
  const other = signal(0)
  const container = client(() => html`<input value=${'initial'}><p>${other()}</p>`)
  const input = one(container, 'input')
  input.user({ value: 'typed' })
  other.set(1)
  assert.equal(input.value, 'typed')
  assert.equal(input.writes, 0)
})

test('controls: null and false clear the live value', () => {
  const value = signal<string | null | false>('a')
  const container = client(() => html`<input value=${value()}><textarea value=${value()}></textarea>`)
  for (const control of [one(container, 'input'), one(container, 'textarea')])
    control.user({ value: 'typed' })
  value.set(null)
  assert.equal(one(container, 'input').value, '')
  assert.equal(one(container, 'textarea').value, '')
  assert.equal(one(container, 'input').getAttribute('value'), null)
})

test('controls: limits bound beside a range are in place before its value is', () => {
  const state = signal({ value: 50, max: 100 })
  const container = client(() => html`<input type="range" value=${state().value} max=${state().max}>`)
  const input = one(container, 'input')
  input.user({ value: '70' })
  state.set({ value: 150, max: 200 })
  assert.equal(input.value, '150', 'assigned first, it would have been clamped to the old limit')

  const created = client(() => html`<input type="range" value=${150} max=${200}>`)
  assert.equal(one(created, 'input').value, '150', 'nor does the first render lose it to the default limit')
})

test('controls: a number field keeps the spelling of the number the user is typing', () => {
  const quantity = signal(0)
  const container = client(() => html`<input type="number" value=${quantity()}>`)
  const input = one(container, 'input')
  input.user({ value: '1.0' })
  quantity.set(1)
  assert.equal(input.value, '1.0')
  quantity.set(2)
  assert.equal(input.value, '2')
})

test('controls: types whose value is their attribute are written through the attribute only', () => {
  const value = signal<string | null>('a')
  const container = client(
    () => html`<input type="checkbox" value=${value()}><input type="hidden" value=${value()}>`,
  )
  value.set(null)
  for (const input of all(container, 'input')) {
    assert.equal(input.getAttribute('value'), null, 'an absent value stays absent')
    assert.equal(input.writes, 0)
  }
})

test('controls: a checkbox follows its signal after the user clicked it', () => {
  const done = signal(false)
  const container = client(() => html`<input type="checkbox" checked=${done()}>`)
  const box = one(container, 'input')
  assert.equal(box.checked, false)
  box.user({ checked: true })
  done.set(true)
  assert.equal(box.writes, 0)
  done.set(false)
  assert.equal(box.checked, false)
  assert.equal(box.getAttribute('checked'), null)
  done.set(true)
  assert.equal(box.checked, true)
})

test('controls: a radio group follows its signal in either direction', () => {
  const choice = signal('a')
  const container = client(
    () =>
      html`<form>${each(
        ['a', 'b'],
        (key) => key,
        (key) => html`<input type="radio" name="choice" value=${key} checked=${choice() === key}>`,
      )}</form>`,
  )
  const checked = () => all(container, 'input').map((radio) => radio.checked)
  assert.deepEqual(checked(), [true, false])
  one(container, 'input').user({ checked: true })
  choice.set('b')
  assert.deepEqual(checked(), [false, true])
  all(container, 'input')[1]!.user({ checked: true })
  choice.set('a')
  assert.deepEqual(checked(), [true, false])
})

test('controls: option[selected] follows its signal after the user chose another', () => {
  const choice = signal('b')
  const container = client(
    () =>
      html`<select>${each(
        ['a', 'b', 'c'],
        (key) => key,
        (key) => html`<option value=${key} selected=${choice() === key}>${key}</option>`,
      )}</select>`,
  )
  const select = one(container, 'select')
  assert.equal(select.value, 'b')
  select.user({ value: 'a' })
  choice.set('c')
  assert.equal(select.value, 'c')
  select.user({ value: 'a' })
  choice.set('b')
  assert.equal(select.value, 'b')
})

test('controls: select[value] selects the option, also one that arrives later', () => {
  const choice = signal<string | null>('b')
  const keys = signal<string[]>([])
  const container = client(
    () =>
      html`<select value=${choice()}>${each(
        keys(),
        (key) => key,
        (key) => html`<option value=${key}>${key}</option>`,
      )}</select>`,
  )
  const select = one(container, 'select')
  assert.equal(select.value, '')
  keys.set(['', 'a', 'b'])
  assert.equal(select.value, 'b', 'the options were loaded after the value')

  select.user({ value: 'a' })
  for (const more of [
    ['', 'a', 'b', 'c'],
    ['', 'a', 'b', 'c', 'd'],
  ]) {
    keys.set(more)
    assert.equal(select.value, 'a', 'an unchanged binding does not take the choice back')
  }
  choice.set('c')
  assert.equal(select.value, 'c')
  choice.set(null)
  assert.equal(select.value, '')
})

test('controls: a textarea follows its text hole after the user typed', () => {
  const draft = signal('')
  const container = client(() => html`<textarea>${draft()}</textarea>`)
  const area = one(container, 'textarea')
  area.user({ value: 'line 1\nline 2' })
  draft.set('line 1\r\nline 2')
  assert.equal(area.writes, 0, 'the same text with other line ends is not a change')
  draft.set('')
  assert.equal(area.value, '')
})

test('controls: textarea[value] shows its value although the attribute means nothing there', () => {
  const draft = signal('first')
  const container = client(() => html`<textarea value=${draft()}></textarea>`)
  const area = one(container, 'textarea')
  assert.equal(area.value, 'first')
  area.user({ value: 'typed' })
  draft.set('second')
  assert.equal(area.value, 'second')
})

test('controls: hydration keeps what the user changed before it, and later changes still win', () => {
  type State = { text: string; done: boolean; pick: string; note: string }
  const view = (s: State) =>
    html`<input value=${s.text}><input type="checkbox" checked=${s.done}><select value=${s.pick}><option value="a">A</option><option value="b">B</option></select><textarea>${s.note}</textarea><textarea value=${s.note}></textarea>`
  const read = (root: TNode) => {
    const [text, box] = all(root, 'input') as [TControl, TControl]
    const [note, bound] = all(root, 'textarea') as [TControl, TControl]
    return [text.value, box.checked, one(root, 'select').value, note.value, bound.value]
  }
  const state: State = { text: 'server', done: false, pick: 'b', note: 'n' }

  const untouched = parseFragment(renderToString(view(state)))
  hydrateRoot(domHost(document), untouched as unknown as HostNode, view(state))
  assert.deepEqual(
    read(untouched),
    ['server', false, 'b', 'n', 'n'],
    'select and textarea take their binding',
  )

  const container = parseFragment(renderToString(view({ ...state, pick: 'a' })))
  const [text, box] = all(container, 'input') as [TControl, TControl]
  text.user({ value: 'typed' })
  box.user({ checked: true })
  one(container, 'select').user({ value: 'b' })
  for (const area of all(container, 'textarea')) area.user({ value: 'typed' })
  const root = hydrateRoot(domHost(document), container as unknown as HostNode, view({ ...state, pick: 'a' }))
  assert.deepEqual(read(container), ['typed', true, 'b', 'typed', 'typed'])

  root.render(view({ ...state, pick: 'a' }))
  assert.deepEqual(read(container), ['typed', true, 'b', 'typed', 'typed'], 'nor does an unchanged render')

  root.render(view({ text: 'x', done: true, pick: 'a', note: 'm' }))
  assert.deepEqual(read(container).slice(0, 2), ['x', true])
  assert.deepEqual(read(container).slice(3), ['m', 'm'])
  root.render(view({ text: '', done: false, pick: 'b', note: '' }))
  assert.deepEqual(read(container), ['', false, 'b', '', ''])
})

test('controls: a custom element or a progress bar keeps attribute bindings only', () => {
  const container = document.createElement('div')
  const root = createRoot(domHost(document), container as unknown as HostNode)
  root.render(html`<progress value=${1} max="2"></progress><li value=${3}></li>`)
  assert.equal(container.innerHTML, '<progress max="2" value="1"></progress><li value="3"></li>')
})
