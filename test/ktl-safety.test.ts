// KTL against a template or data that tries to get around it: URL attributes written in pieces,
// filter chains, blocks nobody closed, and regions inside loops or themselves.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileKtl, createTheme, isTokenValue, loadTemplates, partitionTokens } from '@faifoapp/ketjs'
import type { KetModule, Manifest } from '@faifoapp/ketjs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const render = (source: string, scope: Record<string, unknown> = {}) => compileKtl(source).render(scope)
const JS = 'javascript:alert(1)'

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  Tab: '\t',
  NewLine: '\n',
  colon: ':',
}
/** The URL a browser would follow: character references read, controls and outer spaces dropped. */
const followed = (markup: string): string => {
  const value =
    /\b(?:href|src|action|formaction|xlink:href|poster|data|cite)\s*=\s*(?:"([^"]*)|'([^']*)|([^\s>]*))/i.exec(
      markup,
    )
  assert.ok(value, markup)
  return (value[1] ?? value[2] ?? value[3] ?? '')
    .replace(/&#x([0-9a-f]+);?|&#(\d+);?|&(\w+);/gi, (all, hex, dec, name) =>
      hex || dec ? String.fromCodePoint(parseInt(hex ?? dec, hex ? 16 : 10)) : (NAMED[name] ?? all),
    )
    .replace(/^[\0- ]+|[\t\n\r]/g, '')
}
const runs = (markup: string) => /^(?:javascript|vbscript|data:text)/i.test(followed(markup))

test('ktl url: a value is checked however the template writes the attribute', () => {
  const scope = {
    u: JS,
    e: '',
    n: null,
    l: [JS],
    a: 'java',
    b: 'script:alert(1)',
    j: 'javascript',
    t: true,
    o: [1, 2],
  }
  for (const source of [
    '<a href="{{ u }}">',
    '<a href="{% if u %}{{ u }}{% else %}#{% endif %}">',
    '<a href="{% if n %}#{% else %}{% if t %}{{ u }}{% endif %}{% endif %}">',
    '<a href="{% for x in l %}{{ x }}{% endfor %}">',
    '<a href="{% for x in o %}{% if loop.last %}{{ u }}{% endif %}{% endfor %}">',
    '<a href=" {{ u }}">',
    '<a href="\n\t{{ u }}">',
    '<a href="{{ e }}{{ u }}">',
    '<a href="{{ n }} {{ e }}{{ u }}">',
    '<a href="{# note #}{{ u }}">',
    '<a href="{{ a }}{{ b }}">',
    '<a href="{{ j }}:alert(1)">',
    '<a href="{{ j }}{% if t %}:{% endif %}alert(1)">',
    '<a href="java{{ b }}">',
    '<a href="{% if t %}java{% endif %}{{ b }}">',
    '<a href="&#32;{{ u }}">',
    '<a href="&Tab;&NewLine;{{ u }}">',
    '<a href="java&#9;{{ b }}">',
    '<a href="&#106;ava{{ b }}">',
    '<a href="{{ j }}&#58;alert(1)">',
    '<a href="{{ j }}&#x3a;alert(1)">',
    '<a href="{{ j }}&#58alert(1)">',
    '<a href="{{ j }}&colon;alert(1)">',
    '<a href="{{ j }}&#{# split #}58;alert(1)">',
    "<a href='{% if t %}{{ u }}{% endif %}'>",
    '<a href={% if t %}{{ u }}{% endif %}>',
    '<a href = {{ u }}>',
    '<a\nhref\n=\n"{{ u }}">',
    '<a class="x" {% if t %}href{% else %}title{% endif %}="{{ u }}">',
    '<a HREF="{% if t %}{{ u }}{% endif %}">',
    '<img alt="a > b" src="{% if t %}{{ u }}{% endif %}">',
    '<!-- it\'s --><form action="{% if t %}{{ u }}{% endif %}">',
    '<script>if (a<b) c = "</s"</script><button formaction="{% if t %}{{ u }}{% endif %}">',
    '<use xlink:href="{% if t %}{{ u }}{% endif %}">',
    '<video poster="{% if t %}{{ u }}{% endif %}">',
    '<object data="{% if t %}{{ u }}{% endif %}">',
    '<q cite="{% if t %}{{ u }}{% endif %}">',
    // A partial whose tag its caller opened.
    ' href="{% if t %}{{ u }}{% endif %}"',
    'href="{{ e }}{{ u }}"',
    ' title="{{ e }}" href=" {{ u }}"',
  ]) {
    const out = render(source, scope)
    assert.equal(runs(out), false, `${JSON.stringify(source)} -> ${JSON.stringify(out)}`)
    assert.match(out, /unsafe:/, source)
  }
})

test('ktl url: a scheme hidden in the data is found in every position', () => {
  for (const u of [
    'JaVaScRiPt:alert(1)',
    ' \t\njavascript:alert(1)',
    '\u0001java\tscr\nipt:alert(1)',
    'vbscript:x',
    'data:text/html,<script>alert(1)</script>',
  ]) {
    for (const source of ['{{ u }}', '{% if u %}{{ u }}{% endif %}', ' {{ e }}{{ u }}']) {
      const out = render(`<a href="${source}">x</a>`, { u, e: '' })
      assert.equal(runs(out), false, out)
      assert.match(out, /href=" ?unsafe:/)
    }
    // Split anywhere, the two halves are still one URL.
    for (let at = 1; at < u.length; at++) {
      const out = render('<a href="{{ a }}{{ b }}">x</a>', { a: u.slice(0, at), b: u.slice(at) })
      assert.equal(runs(out), false, out)
    }
  }
})

test('ktl url: ordinary values and other attributes are left as they are', () => {
  const scope = {
    u: JS,
    p: '/a?b=c&d',
    h: 'https://x.test/',
    m: 'mailto:a@b.test',
    s: 'a',
    e: '',
    t: true,
    l: ['x', 'y'],
  }
  for (const [source, expected] of [
    ['<a href="{% if t %}{{ p }}{% endif %}">', '<a href="/a?b=c&amp;d">'],
    ['<a href="{{ h }}{{ s }}">', '<a href="https://x.test/a">'],
    ['<a href="{{ h }}{{ u }}">', `<a href="https://x.test/${JS}">`],
    ['<a href="{{ m }}" title="{{ u }}">', `<a href="mailto:a@b.test" title="${JS}">`],
    ['<a href="/p/{% if t %}{{ u }}{% endif %}">', `<a href="/p/${JS}">`],
    ['<a href="#{{ u }}">', `<a href="#${JS}">`],
    ['<a href="{{ s }}/{{ u }}">', `<a href="a/${JS}">`],
    ['<a href="{% for x in l %}{{ x }}/{% endfor %}">', '<a href="x/y/">'],
    ['<img src="data:image/png;base64,{{ s }}">', '<img src="data:image/png;base64,a">'],
    [`<a href="${JS}">`, `<a href="${JS}">`],
    ['<a href="{{ e }}">{{ u }}</a>', `<a href="">${JS}</a>`],
    ['<a href={{ p }} title={{ s }}>{{ u }}', `<a href=/a?b=c&amp;d title=a>${JS}`],
    ['<p title="href={{ u }}">{{ u }}', `<p title="href=${JS}">${JS}`],
    ['<textarea><a title="</textarea>{{ u }}', `<textarea><a title="</textarea>${JS}`],
  ] as const)
    assert.equal(render(source, scope), expected)
})

const page = (templates: Record<string, string>, more: Partial<Manifest> = {}, sections = {}) =>
  createTheme(
    {
      islands: {},
      behaviors: {},
      fills: [],
      modules: {},
      joints: {},
      sections: {},
      views: {},
      models: {},
      ...more,
    } as unknown as Manifest,
    [{ name: 'm', kind: 'module', templates, tokens: {}, islands: {}, sections } as unknown as KetModule],
  )

test('ktl url: a partial that writes the value is checked where it lands', () => {
  const theme = page({
    a: `<a href="{% render 'url', u: u %}">`,
    b: `<a href=" {% region 'url' %}">`,
    c: `<a {% render 'attrs', u: u %}>`,
    url: '{{ u }}',
    attrs: 'href="{% if u %}{{ u }}{% endif %}"',
  })
  for (const name of ['a', 'b', 'c'])
    assert.match(theme.renderRegion(name, { u: JS }), /href=" ?unsafe:javascript/, name)
  assert.equal(theme.renderRegion('a', { u: '/x?a&b' }), '<a href="/x?a&amp;b">')
})

test('ktl filters: a chain runs from left to right', () => {
  const scope = { n: 'abcdef', none: null, list: [1, 2, 3], price: 123_400 }
  assert.equal(render('{{ n | truncate: 3 | upper }}', scope), 'ABC…')
  assert.equal(render('{{ n | upper | truncate: 3 }}', scope), 'ABC…')
  assert.equal(render('{{ n | upper | lower }}', scope), 'abcdef')
  assert.equal(render('{{ none | default: 0 | money }}', scope), render('{{ zero | money }}', { zero: 0 }))
  assert.equal(render('{{ none | default: "a|b" | upper }}', scope), 'A|B')
  assert.equal(render('{% if list | length > 2 %}many{% endif %}', scope), 'many')
  assert.equal(render('{{ raw list | json | upper }}', scope), '[1,2,3]')
})

test('ktl filters: a malformed chain and an inherited name are refused with their place', () => {
  for (const source of [
    'n |',
    '| upper',
    'n | | upper',
    'n || upper',
    'n | upper lower',
    'n | upper:',
    'n | upper: | lower',
  ])
    assert.throws(
      () => compileKtl(`\n{{ ${source} }}`),
      (error: Error & { code?: string; line?: number }) =>
        error.code === 'E_KTL_SYNTAX' && error.line === 2 && /line 2/.test(error.message),
      source,
    )
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'])
    assert.throws(
      () => compileKtl(`{{ n | ${name} }}`),
      (error: Error & { code?: string }) => error.code === 'E_KTL_UNKNOWN_FILTER',
      name,
    )
})

test('ktl blocks: a block without its end names where it was opened', () => {
  for (const source of [
    'a\n{% if x %}b',
    'a\n{% if x %}b{% else %}c',
    'a\n{% for i in l %}b',
    'a\n{% if x %}{% for i in l %}{% endfor %}',
  ])
    assert.throws(
      () => compileKtl(source),
      (error: Error & { code?: string; line?: number }) =>
        error.code === 'E_KTL_SYNTAX' && error.line === 2 && /\{% (if|for)/.test(error.message),
      source,
    )
})

test('theme: a region inside a loop sees the whole scope around it', () => {
  const theme = page({
    a: '{% for i in l %}{% for k in i %}{% region "b" %}{% endfor %}{% endfor %}|{% region "b" %}',
    b: '[{{ title }}:{{ k }}:{{ loop.index }}]',
  })
  assert.equal(theme.renderRegion('a', { l: [['x'], ['y', 'z']], title: 'T' }), '[T:x:0][T:y:0][T:z:1]|[T::]')
  assert.throws(
    () => theme.renderRegion('b', { title: { deep: () => 1 } }),
    (error: Error & { code?: string }) => error.code === 'E_SCOPE_CALLABLE',
  )
})

test('theme: a region that renders itself is stopped, not left to overflow the stack', () => {
  const deep = (error: Error & { code?: string }) =>
    error.code === 'E_RENDER_TOO_DEEP' && /region "a" renders more than 16/.test(error.message)
  const theme = page({ a: '{% region "a" %}', b: "{% render 'c' %}", c: '{% region "b" %}', ok: 'ok' })
  assert.throws(() => theme.renderRegion('a', {}), deep)
  assert.throws(() => theme.renderRegion('a', {}), deep, 'the depth is counted from zero again')
  assert.throws(
    () => theme.renderRegion('b', {}),
    (error: Error & { code?: string }) => error.code === 'E_RENDER_TOO_DEEP',
  )
  assert.equal(theme.renderRegion('ok', {}), 'ok')
})

test('theme: a section of a module that is switched off is skipped, an unknown one is an error', () => {
  const sections = { 'shop.hero': { title: 'Hero', settings: { heading: 'text' } } }
  const templates = { page: '<main>{% sections %}</main>', 'shop.hero': '<h1>{{ heading }}</h1>' }
  const layout = { sections: [{ type: 'shop.hero', settings: { heading: 'Hi' } }] }
  const on = page(templates, { sections } as unknown as Partial<Manifest>, sections)
  assert.equal(on.renderRegion('page', layout), '<main><h1>Hi</h1></main>')
  assert.equal(page(templates, {}, sections).renderRegion('page', layout), '<main></main>')
  for (const type of ['shop.gone', 'constructor'])
    assert.throws(
      () => on.renderRegion('page', { sections: [{ type }] }),
      (error: Error & { code?: string }) => error.code === 'E_UNKNOWN_SECTION',
    )
})

test('tokens: a value that would swallow the CSS after it is refused', () => {
  for (const value of [
    '(',
    'calc(1px',
    ')',
    'a)(',
    '/*',
    '#fff /* x',
    'red/**/',
    'calc((1px)',
    '1px) + (2px',
  ])
    assert.equal(isTokenValue(value), false, value)
  for (const value of [
    '#fff',
    'calc((1px + 2px) * 3)',
    'rgb(0 0 0 / 50%)',
    'oklch(0.7 0.1 200)',
    '16px/1.5',
    '0 1px 2px rgb(0 0 0)',
  ])
    assert.equal(isTokenValue(value), true, value)
  assert.deepEqual(partitionTokens({ a: '(', b: 'red' }), { safe: { b: 'red' }, rejected: ['a'] })
})

test('loadTemplates: a directory reads the same with and without its last slash', () => {
  const root = mkdtempSync(join(tmpdir(), 'ktl #1 %41 '))
  const dir = join(root, 'templates')
  mkdirSync(dir)
  writeFileSync(join(dir, 'inner.ktl'), 'inner')
  writeFileSync(join(root, 'inner.ktl'), 'from the parent')
  for (const target of [dir, `${dir}/`, pathToFileURL(dir), pathToFileURL(`${dir}/`)])
    assert.deepEqual(loadTemplates(target), { inner: 'inner' }, String(target))
  rmSync(root, { recursive: true })
})
