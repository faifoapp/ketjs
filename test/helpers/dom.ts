// A DOM small enough to fit in a test file, so hydration can be checked without a
// browser and without a dependency. It parses exactly what renderToString emits —
// tags, attributes, text and comments — and nothing more.
//
// It is a stand-in, not a browser: test/ssr-browser.md records the same scenarios
// run against a real one.

export type TNode = {
  nodeType: number
  nodeName: string
  data: string
  attrs: Map<string, string>
  childNodes: TNode[]
  parentNode: TNode | null
  readonly firstChild: TNode | null
  readonly nextSibling: TNode | null
  setAttribute(n: string, v: string): void
  removeAttribute(n: string): void
  getAttribute(n: string): string | null
  insertBefore(node: TNode, before: TNode | null): TNode
  remove(): void
  addEventListener(e: string, h: (ev: unknown) => void): void
  removeEventListener(e: string, h: (ev: unknown) => void): void
  fire(e: string, payload?: unknown): void
  querySelectorAll(sel: string): TNode[]
  readonly outerHTML: string
  readonly innerHTML: string
}

/** What a form control adds: live state a script or a user changes apart from the attributes. */
export type TControl = TNode & {
  type: string
  value: string
  checked: boolean
  selected: boolean
  /** Assignments a script made to the live state, the ones that can move a caret. */
  writes: number
  /** Change the state the way a user does, without counting a script write. */
  user(state: { value?: string; checked?: boolean }): void
}

export const ELEMENT = 1,
  TEXT = 3,
  COMMENT = 8

const ESC = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
const UNESC = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')

export function makeNode(nodeType: number, nodeName: string, data = ''): TNode {
  const listeners = new Map<string, Set<(ev: unknown) => void>>()
  const n: TNode = {
    addEventListener(e, h) {
      ;(listeners.get(e) ?? listeners.set(e, new Set()).get(e)!).add(h)
    },
    removeEventListener(e, h) {
      listeners.get(e)?.delete(h)
    },
    fire(e, payload) {
      for (const h of listeners.get(e) ?? []) h(payload ?? { type: e })
    },
    nodeType,
    nodeName,
    data,
    attrs: new Map(),
    childNodes: [],
    parentNode: null,
    get firstChild() {
      return n.childNodes[0] ?? null
    },
    get nextSibling() {
      const p = n.parentNode
      if (!p) return null
      return p.childNodes[p.childNodes.indexOf(n) + 1] ?? null
    },
    setAttribute(k, v) {
      n.attrs.set(k, v)
    },
    removeAttribute(k) {
      n.attrs.delete(k)
    },
    getAttribute(k) {
      return n.attrs.get(k) ?? null
    },
    insertBefore(node, before) {
      if (node.parentNode) {
        const sibs = node.parentNode.childNodes
        const at = sibs.indexOf(node)
        if (at >= 0) sibs.splice(at, 1)
      }
      const i = before ? n.childNodes.indexOf(before) : -1
      if (i >= 0) n.childNodes.splice(i, 0, node)
      else n.childNodes.push(node)
      node.parentNode = n
      return node
    },
    remove() {
      const p = n.parentNode
      if (!p) return
      const i = p.childNodes.indexOf(n)
      if (i >= 0) p.childNodes.splice(i, 1)
      n.parentNode = null
    },
    querySelectorAll(sel) {
      const out: TNode[] = []
      const selectors = sel.split(',').map((part) => part.trim())
      const matches = (x: TNode, selector: string): boolean => {
        const withAttribute = /^([a-z][a-z0-9-]*)?\[([^\]]+)\]$/i.exec(selector)
        if (withAttribute) {
          const [, tag, attribute] = withAttribute
          return (
            (!tag || x.nodeName.toLowerCase() === tag.toLowerCase()) &&
            x.getAttribute(attribute as string) !== null
          )
        }
        return x.nodeName.toLowerCase() === selector.toLowerCase()
      }
      const walk = (x: TNode) => {
        if (x.nodeType === ELEMENT && selectors.some((selector) => matches(x, selector))) out.push(x)
        for (const c of x.childNodes) walk(c)
      }
      for (const c of n.childNodes) walk(c)
      return out
    },
    get innerHTML() {
      return n.childNodes.map((c) => c.outerHTML).join('')
    },
    get outerHTML() {
      if (n.nodeType === TEXT) return ESC(n.data)
      if (n.nodeType === COMMENT) return `<!--${n.data}-->`
      const a = [...n.attrs].map(([k, v]) => ` ${k}="${ESC(v)}"`).join('')
      return `<${n.nodeName.toLowerCase()}${a}>${n.innerHTML}</${n.nodeName.toLowerCase()}>`
    },
  }
  if (nodeType === ELEMENT && /^(?:INPUT|TEXTAREA|SELECT|OPTION)$/.test(nodeName))
    addControlState(n as TControl)
  return n
}

const textOf = (n: TNode): string =>
  n.nodeType === TEXT ? n.data : n.childNodes.map((child) => textOf(child)).join('')

/**
 * The dirty flags of the HTML specification: once a user or a script sets the state of a
 * control, its attribute no longer does. That split is what a binding has to survive.
 */
function addControlState(n: TControl): void {
  const tag = n.nodeName
  const attribute = (name: string) => n.getAttribute(name)
  const reflected = () => /^(?:button|checkbox|hidden|image|radio|reset|submit)$/.test(n.type)
  let value: string | null = null
  let on: boolean | null = null
  const options = () => n.querySelectorAll('option') as TControl[]
  const own = (name: string, get: () => unknown, set?: (next: never) => void) =>
    Object.defineProperty(n, name, { configurable: true, get, set })
  const select = (): TControl | null => {
    for (let at = n.parentNode; at; at = at.parentNode) if (at.nodeName === 'SELECT') return at as TControl
    return null
  }
  const group = (): TControl[] => {
    let top: TNode = n
    while (top.parentNode) top = top.parentNode
    return (top.querySelectorAll('input') as TControl[]).filter(
      (other) => other !== n && other.type === 'radio' && other.getAttribute('name') === attribute('name'),
    )
  }
  const sanitize = (raw: string): string => {
    if (tag === 'TEXTAREA') return raw.replace(/\r\n?/g, '\n')
    if (n.type === 'number') return raw.trim() !== '' && Number.isFinite(Number(raw)) ? raw : ''
    if (n.type !== 'range') return raw.replace(/[\r\n]/g, '')
    const [min, max] = [Number(attribute('min') ?? 0), Number(attribute('max') ?? 100)]
    return String(Math.min(max, Math.max(min, raw === '' ? (min + max) / 2 : Number(raw))))
  }
  n.writes = 0
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    own('type', () => (tag === 'TEXTAREA' ? 'textarea' : (attribute('type') ?? 'text')))
    own('defaultValue', () => (tag === 'TEXTAREA' ? textOf(n) : (attribute('value') ?? '')))
    const set = (next: string) => {
      if (reflected()) n.setAttribute('value', next)
      else value = sanitize(next)
    }
    // A range is held to its limits as each attribute arrives, so a value set before its limit
    // is lost to the default one.
    let limited: string | null = null
    const setAttribute = n.setAttribute
    n.setAttribute = (name, next) => {
      setAttribute.call(n, name, next)
      if (n.type !== 'range' || !/^(?:value|min|max)$/.test(name)) return
      limited = sanitize(name === 'value' ? String(next) : (limited ?? attribute('value') ?? ''))
    }
    own(
      'value',
      () =>
        reflected()
          ? (attribute('value') ?? (/^(?:checkbox|radio)$/.test(n.type) ? 'on' : ''))
          : (value ?? limited ?? sanitize((n as unknown as { defaultValue: string }).defaultValue)),
      (next: never) => {
        n.writes++
        set(String(next))
      },
    )
    const check = (next: boolean) => {
      on = next
      if (next && n.type === 'radio')
        for (const other of group()) (other as unknown as { clear(): void }).clear()
    }
    own('clear', () => () => {
      on = false
    })
    own(
      'checked',
      () => on ?? attribute('checked') !== null,
      (next: never) => {
        n.writes++
        check(Boolean(next))
      },
    )
    n.user = (state) => {
      if (state.value !== undefined) set(state.value)
      if (state.checked !== undefined) check(state.checked)
    }
  } else if (tag === 'OPTION') {
    own('value', () => attribute('value') ?? textOf(n))
    own('defaultSelected', () => attribute('selected') !== null)
    own('disabled', () => attribute('disabled') !== null)
    own('state', () => on ?? attribute('selected') !== null)
    own('put', () => (next: boolean) => {
      on = next
    })
    own(
      'selected',
      () => {
        const parent = select() as unknown as { current(): TNode | null } | null
        return parent ? parent.current() === n : Boolean(on)
      },
      (next: never) => {
        n.writes++
        if (next) (select() as unknown as { pick(option: TNode): void } | null)?.pick(n)
        else on = false
      },
    )
  } else {
    type Option = TControl & { state: boolean; disabled: boolean; put(next: boolean): void }
    let blank = false
    const pick = (option: TNode | null) => {
      blank = option === null
      for (const each of options() as Option[]) each.put(each === option)
    }
    const current = (): Option | null => {
      const all = options() as Option[]
      const chosen = all.filter((option) => option.state).pop()
      return chosen ?? (blank ? null : (all.find((option) => !option.disabled) ?? null))
    }
    own('type', () => 'select-one')
    own('options', options)
    own('current', () => current)
    own('pick', () => pick)
    own('selectedIndex', () => options().indexOf(current() as TControl))
    const choose = (next: string) => pick(options().find((option) => option.value === next) ?? null)
    own(
      'value',
      () => current()?.value ?? '',
      (next: never) => {
        n.writes++
        choose(String(next))
      },
    )
    n.user = (state) => choose(String(state.value))
  }
}

export const document = {
  createElement: (tag: string) => makeNode(ELEMENT, tag.toUpperCase()),
  createTextNode: (data: string) => makeNode(TEXT, '#text', data),
  createComment: (data: string) => makeNode(COMMENT, '#comment', data),
  parseHTML: (html: string) => parseFragment(html),
}

const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
])

// Where scripts run, a parser reads these elements' content as text up to the end
// tag: a comment or a tag inside one is characters, not a node. Only textarea and
// title decode character references.
const RAW_TEXT = new Set(['script', 'style', 'noscript'])
const RCDATA = new Set(['textarea', 'title'])

/** Parse an HTML fragment into the tree above. Handles what renderToString emits. */
export function parseFragment(html: string): TNode {
  const root = makeNode(ELEMENT, 'DIV')
  const stack: TNode[] = [root]
  const top = () => stack[stack.length - 1] as TNode
  let i = 0
  const pushText = (s: string) => {
    if (s) top().insertBefore(makeNode(TEXT, '#text', UNESC(s)), null)
  }

  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt === -1) {
      pushText(html.slice(i))
      break
    }
    pushText(html.slice(i, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt)
      top().insertBefore(makeNode(COMMENT, '#comment', html.slice(lt + 4, end)), null)
      i = end + 3
      continue
    }
    if (html[lt + 1] === '/') {
      stack.pop()
      i = html.indexOf('>', lt) + 1
      continue
    }
    let j = lt + 1
    while (j < html.length && /[^\s/>]/.test(html[j] as string)) j++
    const tag = html.slice(lt + 1, j)
    const el = makeNode(ELEMENT, tag.toUpperCase())
    const gt = html.indexOf('>', j)
    const attrSrc = html.slice(j, gt)
    for (const m of attrSrc.matchAll(/([^\s=]+)="([^"]*)"/g))
      el.setAttribute(m[1] as string, UNESC(m[2] as string))
    top().insertBefore(el, null)
    i = gt + 1
    const name = tag.toLowerCase()
    if (RAW_TEXT.has(name) || RCDATA.has(name)) {
      const close = html.toLowerCase().indexOf(`</${name}`, i)
      const content = html.slice(i, close)
      if (content) el.insertBefore(makeNode(TEXT, '#text', RCDATA.has(name) ? UNESC(content) : content), null)
      i = html.indexOf('>', close) + 1
      continue
    }
    if (!VOID.has(tag) && !attrSrc.trimEnd().endsWith('/')) stack.push(el)
  }
  return root
}
