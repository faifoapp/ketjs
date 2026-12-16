// Where a render writes, and where in the HTML it stands.
//
// A browser follows the whole value of a URL attribute, while a template writes it in pieces: a
// block, a loop, two outputs side by side, a partial. Looking at one output, or at the text before
// it, misses `href="{% if u %}{{ u }}{% endif %}"` and `href="{{ a }}{{ b }}"`. So the output
// follows the HTML as it is written and checks the value of a URL attribute as a whole, until what
// is written fixes the scheme.

import { isUrlAttribute, safeUrl } from '@faifoapp/ketjs-view'

type Place = {
  in:
    | 'data'
    | 'lt'
    | 'end'
    | 'bang'
    | 'comment'
    | 'raw'
    | 'tag'
    | 'gap'
    | 'name'
    | 'named'
    | 'equals'
    | 'value'
  tag: string
  /** The attribute being written. */
  name: string
  /** The quote around a value; empty for an unquoted one. */
  quote: string
  /** The last characters that could begin the end of a comment or of a script element. */
  tail: string
  /** The value of a URL attribute while its scheme is open, as written in the markup. */
  url: string | null
  /** Set when the template starts inside a tag its caller opened: the place to return to. */
  back: Place | null
}

const START: Place = { in: 'data', tag: '', name: '', quote: '', tail: '', url: null, back: null }

const SPACE = /[\t\n\f\r ]/
const LETTER = /[a-z]/i
/** Elements whose content is text up to their own end tag. */
const TEXT_ONLY = /^(?:iframe|noembed|noframes|script|style|textarea|title|xmp)$/i

// The references that can spell a part of a URL scheme. Any other name stands for a character no
// scheme can hold, which leaves the value as harmless as the reference itself.
const NAMED: Readonly<Record<string, string>> = {
  Tab: '\t',
  NewLine: '\n',
  colon: ':',
  sol: '/',
  quest: '?',
  num: '#',
  plus: '+',
  period: '.',
  amp: '&',
}
const decode = (markup: string): string =>
  markup.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (all, hex, decimal, name) => {
    if (name) return Object.hasOwn(NAMED, name) ? (NAMED[name] as string) : all
    const code = hex ? Number.parseInt(hex, 16) : Number(decimal)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�'
  })

/** Whether more text could still change the scheme. An unfinished reference at the end can. */
const open = (url: string): boolean => !/[:/?#]/.test(decode(url.replace(/&[#\w]*$/, '')))

// The end of a text that opens an attribute value, for a template that starts inside a tag.
const OPENING = /(?:^|\s)([a-z][a-z0-9:-]*)\s*=\s*(?:(["'])([^"']*)|([^\s"'>]*))$/i

/** The place after some more markup. */
function follow(from: Place, text: string): Place {
  const at = { ...from }
  const leave = () => {
    Object.assign(at, at.back ?? { in: 'gap', name: '', quote: '', url: null })
  }
  const close = () => {
    at.in = TEXT_ONLY.test(at.tag) ? 'raw' : 'data'
    at.tail = at.name = ''
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (at.in === 'data') {
      i = text.indexOf('<', i)
      if (i === -1) break
      at.in = 'lt'
    } else if (at.in === 'lt' || at.in === 'end') {
      if (LETTER.test(c)) {
        at.tag = at.in === 'end' ? `/${c}` : c
        at.in = 'tag'
      } else if (at.in === 'lt' && c === '/') at.in = 'end'
      else if (at.in === 'lt' && c === '!') {
        at.in = 'bang'
        at.tail = ''
      } else if (c !== '<') at.in = 'data'
    } else if (at.in === 'bang') {
      if (c === '>') at.in = 'data'
      else if (c === '-' && at.tail === '-') {
        at.in = 'comment'
        at.tail = '--'
      } else at.tail = c === '-' && !at.tail ? '-' : 'x'
    } else if (at.in === 'comment') {
      if (c === '>' && at.tail === '--') at.in = 'data'
      else at.tail = c === '-' ? `${at.tail}-`.slice(0, 2) : ''
    } else if (at.in === 'raw') {
      const end = `</${at.tag.toLowerCase()}`
      if (at.tail === end && (c === '>' || c === '/' || SPACE.test(c))) {
        at.tag = `/${at.tag}`
        if (c === '>') close()
        else at.in = 'gap'
      } else {
        const tail = at.tail + c.toLowerCase()
        at.tail = end.startsWith(tail) ? tail : c === '<' ? c : ''
      }
    } else if (at.in === 'value') {
      if (at.quote ? c === at.quote : SPACE.test(c)) leave()
      else if (!at.quote && c === '>') {
        const inTag = !at.back
        leave()
        if (inTag) close()
      } else if (at.url !== null) at.url += c
    } else if (c === '>') close()
    else if (at.in === 'equals') {
      if (SPACE.test(c)) continue
      at.in = 'value'
      at.quote = c === '"' || c === "'" ? c : ''
      at.url = isUrlAttribute(at.name) ? (at.quote ? '' : c) : null
    } else if (SPACE.test(c)) at.in = at.in === 'name' || at.in === 'named' ? 'named' : 'gap'
    else if (c === '/') at.in = 'gap'
    else if (at.in === 'tag') at.tag += c
    else if (c === '=' && at.in !== 'gap') at.in = 'equals'
    else if (at.in === 'name') at.name += c
    else {
      at.in = 'name'
      at.name = c
    }
  }
  if (at.url !== null && !open(at.url)) at.url = null
  return at
}

/** The same for a text of the template, which may also be the rest of a tag a caller opened. */
function followText(from: Place, text: string): Place {
  const to = follow(from, text)
  if (!['data', 'raw', 'comment'].includes(to.in)) return to
  const [, name, quote, quoted, bare] = OPENING.exec(text) ?? []
  if (!name || !isUrlAttribute(name)) return to
  const url = quoted ?? bare ?? ''
  return open(url) ? { ...to, in: 'value', name, quote: quote ?? '', url, back: to } : to
}

const same = (a: Place | null, b: Place | null): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.in === b.in &&
    a.tag === b.tag &&
    a.name === b.name &&
    a.quote === b.quote &&
    a.tail === b.tail &&
    a.url === b.url &&
    same(a.back, b.back))

/** A text of the template. It nearly always starts in the same place, so it is read only once. */
export type Text = { text: string; from: Place | null; to: Place | null }
export const textOf = (text: string): Text => ({ text, from: null, to: null })

export class Output {
  #parts: string[] = []
  #at = START
  /** Where the value being checked takes its `unsafe:`; -1 until data has been written into it. */
  #mark = -1

  text(node: Text): void {
    this.#parts.push(node.text)
    let { text } = node
    if (this.#mark >= 0) {
      // The text goes on with a value that data began: it belongs to the same URL.
      const end = text.search(this.#at.quote || /[\t\n\f\r >]/)
      this.#check(end === -1 ? text : text.slice(0, end))
      if (end === -1) return
      this.#mark = -1
      this.#at = { ...this.#at, url: null }
      text = text.slice(end)
    }
    if (text !== node.text) this.#at = followText(this.#at, text)
    else {
      if (!node.to || !same(node.from, this.#at)) {
        node.from = this.#at
        node.to = followText(this.#at, text)
      }
      this.#at = node.to
    }
  }

  /** What an output, or another template, rendered. */
  value(markup: string): void {
    const at = this.#at
    // Escaped text ends neither an element nor a quoted value, so nearly every output stops here.
    if (at.in === 'data' || (at.in === 'value' && at.quote && at.url === null)) {
      this.#parts.push(markup)
      return
    }
    if (at.in === 'equals' && isUrlAttribute(at.name) && markup)
      this.#at = { ...at, in: 'value', quote: '', url: '' }
    if (this.#at.url !== null && markup) {
      if (this.#mark < 0) this.#mark = this.#parts.push('') - 1
      this.#check(markup)
      const end = this.#at.quote ? -1 : markup.search(SPACE)
      if (end >= 0) {
        this.#mark = -1
        this.#at = follow({ ...this.#at, url: null }, markup.slice(end))
      }
    } else if (at.in !== 'raw' && at.in !== 'comment' && at.in !== 'bang') this.#at = follow(at, markup)
    this.#parts.push(markup)
  }

  #check(markup: string): void {
    if (this.#at.url === null) return
    const url: string = this.#at.url + markup
    const value = decode(url)
    const unsafe = safeUrl(value) !== value
    if (unsafe) this.#parts[this.#mark] = 'unsafe:'
    const settled = unsafe || !open(url)
    this.#at = { ...this.#at, url: settled ? null : url }
    if (settled) this.#mark = -1
  }

  toString(): string {
    return this.#parts.join('')
  }
}
