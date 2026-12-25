import { batch, effect } from './signal.ts'
import { valuesFromFormData } from './form.ts'
import type { FormValues, ValidationIssue } from './form.ts'
import type { FormAttempt, FormSession } from './form-session.ts'

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement

const attribute = (element: Element, name: string, value: string | null) => {
  if (element.getAttribute(name) === value) return
  if (value === null) element.removeAttribute(name)
  else element.setAttribute(name, value)
}

const indexControls = (elements: Control[]) => {
  const index = new Map<string, Control>()
  for (const element of elements) if (!index.has(element.name)) index.set(element.name, element)
  return index
}

// What a control can submit for each boolean: the spellings the `bool` field type accepts.
const BOOLEANS = new Map([
  [true, ['true', '1', 'on']],
  [false, ['false', '0']],
])

/** Whether submitting `text` gives `held`: how a held value finds its radio, checkbox or option. */
const encodes = (text: string, held: unknown): boolean =>
  typeof held === 'boolean'
    ? (BOOLEANS.get(held) as string[]).includes(text)
    : held != null && String(held) === text

const idList = (value: string | null) => (value ?? '').split(/\s+/).filter(Boolean)

/** `aria-describedby` is shared with the view: what the adapter last wrote, and the ids it added. */
type Described = { written: string; ids: string[] }

// Tokens appended to or taken off the end leave the adapter's ids its own. Any other value was
// rendered by someone else, so every id in it is theirs.
const startsWith = (value: string, start: string) => value === start || value.startsWith(`${start} `)

const describe = (element: Element, held: Described | undefined, wanted: Set<string>) => {
  const value = element.getAttribute('aria-describedby') ?? ''
  const own = held && (startsWith(value, held.written) || startsWith(held.written, value)) ? held.ids : []
  const current = idList(value)
  const kept = current.filter((id) => wanted.has(id) || !own.includes(id))
  const added = [...wanted].filter((id) => !current.includes(id))
  const ids = [...kept.filter((id) => own.includes(id)), ...added]
  if (!added.length && kept.length === current.length)
    return ids.length ? { written: held!.written, ids } : undefined
  const written = [...kept, ...added].join(' ')
  attribute(element, 'aria-describedby', written || null)
  return ids.length ? { written, ids } : undefined
}

/**
 * Native controls are an adapter, not the source of truth for custom editors.
 *
 * @experimental
 */
export function attachForm<T extends FormValues, R>(
  form: HTMLFormElement,
  session: FormSession<T, R>,
  options: {
    signal?: AbortSignal
    read?: (form: HTMLFormElement, submitter: HTMLElement | null) => FormValues
    write?: (form: HTMLFormElement, values: Readonly<T>) => void
    control?: (issue: ValidationIssue) => HTMLElement | null
    formatIssue: (issue: ValidationIssue) => string
    onOutcome?: (outcome: FormAttempt<T, R>) => void
  },
): () => void {
  const lifetime = new AbortController()
  const original = new Map<Element, { disabled?: boolean; invalid: string | null }>()
  // Only the elements that currently carry an id the adapter added.
  const described = new Map<Element, Described>()
  const busy = form.getAttribute('aria-busy')
  const remember = (element: Element, disabled?: boolean) => {
    const held = original.get(element)
    if (held) return held
    const state = { disabled, invalid: element.getAttribute('aria-invalid') }
    original.set(element, state)
    return state
  }
  // Controls that options.control names outside form.elements, such as a custom combobox.
  const custom = new Set<Element>()
  let disposed = false
  const controls = () =>
    Array.from(form.elements).filter(
      (element): element is Control =>
        element instanceof HTMLInputElement ||
        element instanceof HTMLSelectElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLButtonElement,
    )
  const resolve = (issue: ValidationIssue, index: Map<string, Control>) =>
    options.control?.(issue) ?? (issue.field === null ? null : (index.get(issue.field) ?? null))
  const read = (submitter: HTMLElement | null): FormValues => {
    if (options.read) return options.read(form, submitter)
    const raw = valuesFromFormData(
      new FormData(
        form,
        submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement
          ? submitter
          : undefined,
      ),
    )
    for (const element of controls()) {
      if (!element.name || element.matches(':disabled')) continue
      const rule = session.contract.schema.fields[element.name]
      if (!rule) continue
      if (
        rule.type === 'bool' &&
        !rule.multiple &&
        element instanceof HTMLInputElement &&
        element.type === 'checkbox'
      )
        raw[element.name] = element.checked
      if (rule.multiple || rule.type === 'array')
        raw[element.name] = Object.hasOwn(raw, element.name)
          ? Array.isArray(raw[element.name])
            ? raw[element.name]
            : [raw[element.name]]
          : []
    }
    return raw
  }
  const capture = (submitter: HTMLElement | null) => {
    if (session.locked()) return
    const raw = read(submitter)
    batch(() => {
      for (const [name, value] of Object.entries(raw)) {
        if (Object.hasOwn(session.contract.schema.fields, name))
          session.set(name as Extract<keyof T, string>, value)
      }
    })
  }
  const stop = effect(() => {
    const locked = session.locked()
    const issues = session.issues()
    const submitted = session.submitted()
    const touched = new Set(session.touched())
    const values = session.values()
    // Snapshot current controls once per pass, including dynamically replaced/associated controls.
    const elements = controls()
    const index = indexControls(elements)
    const native = new Set<Element>(elements)
    const byControl = new Set<HTMLElement>()
    const byField = new Map<string, ValidationIssue[]>()
    const controlOf = new Map<ValidationIssue, HTMLElement>()
    const exposed = new Set<Element>()
    for (const issue of issues) {
      const control = resolve(issue, index)
      if (control) {
        byControl.add(control)
        controlOf.set(issue, control)
        if (!native.has(control)) {
          remember(control)
          custom.add(control)
          if (submitted || (issue.field !== null && touched.has(issue.field))) exposed.add(control)
        }
      }
      if (issue.field !== null) {
        const held = byField.get(issue.field) ?? []
        held.push(issue)
        byField.set(issue.field, held)
      }
    }
    const positions = new Map<string, number>()
    const submitting = session.status() === 'submitting'
    attribute(form, 'aria-busy', submitting ? 'true' : 'false')
    for (const element of elements) {
      const before = remember(element, element.disabled)
      const submit =
        (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) &&
        element.type === 'submit'
      const disabled = (submit ? submitting : locked) || before.disabled === true
      if (element.disabled !== disabled) element.disabled = disabled
      if (!options.write && Object.hasOwn(session.contract.schema.fields, element.name)) {
        const value = values[element.name]
        if (
          element instanceof HTMLInputElement &&
          (element.type === 'checkbox' || element.type === 'radio')
        ) {
          const checked = Array.isArray(value)
            ? value.some((held) => encodes(element.value, held))
            : typeof value === 'boolean' && element.type === 'checkbox'
              ? value
              : encodes(element.value, value)
          if (element.checked !== checked) element.checked = checked
        } else if (element instanceof HTMLSelectElement && element.multiple) {
          for (const option of element.options) {
            const selected = Array.isArray(value) && value.some((held) => encodes(option.value, held))
            if (option.selected !== selected) option.selected = selected
          }
        } else if (
          !(element instanceof HTMLButtonElement) &&
          !(
            element instanceof HTMLInputElement &&
            ['file', 'submit', 'reset', 'button', 'image'].includes(element.type)
          )
        ) {
          // Repeated scalar controls share a field, but each represents one array entry.
          const position = positions.get(element.name) ?? 0
          const held = Array.isArray(value) ? value[position] : value
          positions.set(element.name, position + 1)
          const option =
            typeof held === 'boolean' && element instanceof HTMLSelectElement
              ? [...element.options].find((candidate) => encodes(candidate.value, held))
              : undefined
          const next = option?.value ?? (held == null ? '' : String(held))
          if (element.value !== next) element.value = next
        }
      }
      const invalid = (submitted || touched.has(element.name)) && byControl.has(element)
      attribute(element, 'aria-invalid', invalid ? 'true' : before.invalid)
    }
    for (const element of custom)
      if (!native.has(element))
        attribute(element, 'aria-invalid', exposed.has(element) ? 'true' : original.get(element)!.invalid)
    const descriptions = new Map<Element, Set<string>>()
    for (const target of form.querySelectorAll<HTMLElement>('[data-form-error]')) {
      const field = target.dataset.formError ?? ''
      const held = submitted || touched.has(field) ? (byField.get(field) ?? []) : []
      const text = held.map(options.formatIssue).join(' ')
      if (target.textContent !== text) target.textContent = text
      if (!target.id) continue
      for (const issue of held) {
        const control = controlOf.get(issue)
        if (!control) continue
        const added = descriptions.get(control) ?? new Set()
        added.add(target.id)
        descriptions.set(control, added)
      }
    }
    const linked = new Set([...described.keys(), ...descriptions.keys()])
    for (const element of linked) {
      const next = describe(element, described.get(element), descriptions.get(element) ?? new Set())
      if (next) described.set(element, next)
      else described.delete(element)
    }
    const summary = form.querySelector<HTMLElement>('[data-form-summary]')
    if (summary) {
      const text = submitted ? issues.map(options.formatIssue).join(' ') : ''
      if (summary.textContent !== text) summary.textContent = text
    }
    options.write?.(form, values)
  })
  form.addEventListener('input', () => capture(null), { signal: lifetime.signal })
  form.addEventListener('change', () => capture(null), { signal: lifetime.signal })
  form.addEventListener(
    'focusout',
    (event) => {
      const element = event.target as HTMLInputElement | null
      if (element?.name) session.touch(element.name)
    },
    { signal: lifetime.signal },
  )
  form.addEventListener(
    'reset',
    (event) => {
      event.preventDefault()
      session.reset()
    },
    { signal: lifetime.signal },
  )
  form.addEventListener(
    'submit',
    (event) => {
      event.preventDefault()
      // The parent record controller must not submit this scope a second time.
      event.stopPropagation()
      capture(event.submitter)
      void session.submit().then((outcome) => {
        if (disposed) return
        if (outcome.status === 'invalid' || outcome.status === 'conflict') {
          const index = indexControls(controls())
          for (const issue of outcome.issues) {
            const target = resolve(issue, index)
            if (target) {
              target.focus()
              break
            }
          }
        }
        options.onOutcome?.(outcome)
      })
    },
    { signal: lifetime.signal },
  )
  const dispose = () => {
    if (disposed) return
    disposed = true
    lifetime.abort()
    stop()
    for (const [element, state] of original) {
      if (state.disabled !== undefined && (element as Control).disabled !== state.disabled)
        (element as Control).disabled = state.disabled
      attribute(element, 'aria-invalid', state.invalid)
    }
    for (const [element, held] of described) describe(element, held, new Set())
    attribute(form, 'aria-busy', busy)
    options.signal?.removeEventListener('abort', dispose)
  }
  if (options.signal?.aborted) dispose()
  else options.signal?.addEventListener('abort', dispose, { once: true })
  return dispose
}
