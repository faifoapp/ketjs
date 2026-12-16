// The live state of a form control. `value`, `checked` and `selected` attributes are only its
// defaults: once a user or a script has changed the control, the browser ignores them. A binding
// to one of these therefore also assigns the property, and only when it differs, because an
// assignment moves the caret and ends an IME composition even when the text is the same.

import type { HostNode } from './host.ts'

type Control = {
  nodeName?: string
  type?: string
  value?: string
  checked?: boolean
  selected?: boolean
  defaultValue?: string
  options?: ArrayLike<{ selected: boolean; defaultSelected: boolean; disabled: boolean }>
}

const VALUE = /^(?:input|textarea|select)$/i
/** Input types whose `value` property is the attribute itself. */
const REFLECTED = /^(?:button|checkbox|hidden|image|radio|reset|submit)$/

/** Whether a binding of this attribute also sets the state of the control. */
export const bindsControl = (tag: string, name: string): boolean =>
  name === 'value'
    ? VALUE.test(tag)
    : name === 'checked'
      ? /^input$/i.test(tag)
      : name === 'selected' && /^option$/i.test(tag)

/** A bound control and what its binding last saw. Only a real DOM has the state; a mock host has none. */
export type ControlPart = {
  node: HostNode
  name: string
  last: unknown
  /** Set by a changed binding and cleared once the control shows it. */
  due: boolean
  /** A select: the value it showed when its binding was last applied. */
  shown?: string | undefined
}

const absent = (value: unknown): boolean => value == null || value === false
const lines = (text: string): string => text.replace(/\r\n?/g, '\n')

function assignValue(el: Control, value: unknown): void {
  if (typeof el.value !== 'string' || REFLECTED.test(el.type ?? '')) return
  const next = absent(value) ? '' : String(value)
  if (el.value === lines(next)) return
  // Only a user can choose a file; a script may clear the choice.
  if (el.type === 'file' && next) return
  // "1.0" on the way to "1.05" already is the number 1.
  if (el.type === 'number' && el.value && next && Number(el.value) === Number(next)) return
  el.value = next
}

const isSelect = (el: Control): boolean => /^select$/i.test(el.nodeName ?? '')
const isTextarea = (el: Control): boolean => /^textarea$/i.test(el.nodeName ?? '')

/**
 * Before a render patches anything: a select still showing what its binding left takes that
 * binding again afterwards, since the options it names may only arrive now.
 */
export function beforeControls(controls: readonly ControlPart[]): void {
  for (const part of controls) {
    const el = part.node as Control
    if (part.shown !== undefined && !absent(part.last) && el.value === part.shown) part.due = true
  }
}

/**
 * After a render patched everything, because what a control accepts depends on it: a select on
 * its options, a range on its limits. `first` is the render that created the elements. There the
 * attributes still rule, except on a select and a textarea, where a `value` attribute means nothing,
 * and on a range, which cut the attribute to the default limits if its own came later.
 */
export function afterControls(controls: readonly ControlPart[], first: boolean): void {
  for (const part of controls) {
    const el = part.node as Control
    if (!part.due) continue
    part.due = false
    const on = !absent(part.last)
    if (!first || (on && (isSelect(el) || isTextarea(el) || el.type === 'range'))) {
      if (part.name === 'value') assignValue(el, part.last)
      else if (part.name === 'checked' && el.checked === !on) el.checked = on
      else if (part.name === 'selected' && el.selected === !on) el.selected = on
    }
    if (isSelect(el)) part.shown = el.value
  }
}

/**
 * After hydration: what the user changed before the script arrived stays. An untouched select or
 * textarea still takes its `value` binding, which the server markup could not show.
 */
export function adoptControls(controls: readonly ControlPart[]): void {
  for (const part of controls) {
    const el = part.node as Control
    if (part.name !== 'value' || !(isSelect(el) ? untouchedSelect(el) : isTextarea(el))) continue
    if (isTextarea(el) && el.value !== lines(el.defaultValue ?? '')) continue
    if (!absent(part.last)) assignValue(el, part.last)
    if (isSelect(el)) part.shown = el.value
  }
}

const untouchedSelect = (el: Control): boolean => {
  const options = Array.from(el.options ?? [])
  const usual = options.findLast((option) => option.defaultSelected) ?? options.find((o) => !o.disabled)
  return options.every((option) => option.selected === (option === usual))
}

/** A text hole of a textarea was patched: its text is the default, so the live value has to follow. */
export function patchedText(parent: HostNode): void {
  const el = parent as Control
  if (isTextarea(el) && el.defaultValue !== undefined) assignValue(el, el.defaultValue)
}
