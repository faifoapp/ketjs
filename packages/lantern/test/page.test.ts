import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticString } from '@faifoapp/ketjs-view'
import * as lantern from '@faifoapp/lantern'
import { renderSpecPage, scriptJson, type SpecAssets } from '../dist/page.js'
import { SpecMain } from '../dist/views.js'

const assets: SpecAssets = {
  script: 'assets/ketspec.mjs',
  designSystemStyles: 'assets/design-system.css',
  styles: 'assets/ketspec.css',
  logo: 'assets/logo-light.svg',
  logoDark: 'assets/logo-dark.svg',
  favicon: 'assets/mark.svg',
}

const document = {
  openapi: '3.1.0',
  info: { title: 'Orders </script><script>alert(1)</script>', version: '2.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  security: [{ bearer: [] }],
  paths: {
    '/orders': {
      get: { operationId: 'listOrders', summary: 'List orders', responses: { 200: { description: 'OK' } } },
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        'x-ket-idempotent': true,
        'x-ket-capability': { key: 'sales.orders', action: 'create' },
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { type: 'object', properties: { note: { type: 'string' } } } },
          },
        },
        responses: { 201: { description: 'Created' }, 422: { description: 'Invalid' } },
      },
    },
  },
}

test('ketspec page: the reference lists collapsed operations with native links', () => {
  const html = renderSpecPage({ document, assets, locale: 'vi' })
  assert.match(html, /^<!doctype html>\n<html lang="vi">/)
  assert.match(html, /<title>Orders &lt;\/script&gt;.* · Lantern<\/title>/)
  assert.match(html, /<meta name="generator" content="Lantern">/)
  assert.match(
    html,
    /<div id="spec" data-faifo-design data-presentation="grouped" data-density="compact" data-ketspec/,
  )
  assert.match(html, /<a data-ui="app-brand" href="\?" aria-label="Lantern">/)
  assert.match(
    html,
    /<img src="assets\/logo-light.svg" alt="Lantern" data-appearance="light"><img src="assets\/logo-dark.svg" alt="Lantern" data-appearance="dark">/,
  )
  assert.doesNotMatch(html, /data-ui="app-switcher"|#(?:app|settings)-spec/)
  for (const region of ['topbar', 'main']) assert.match(html, new RegExp(`data-spec-region="${region}"`))
  assert.match(html, /href="\?operation=createOrder#spec-operation-createOrder" aria-expanded="false"/)
  assert.doesNotMatch(html, /aria-expanded="true"|aria-label="Body schema"|id="spec-try"/)
  assert.match(html, /<form data-spec-search="true" role="search"/)
  assert.match(html, /aria-labelledby="spec-authentication-heading"/)
  assert.match(html, /aria-labelledby="spec-operations-heading"/)
  assert.match(html, /data-spec-operation="info"/)
  assert.match(html, /data-spec-operation="positive"/)
  assert.match(html, /<form data-spec-openapi-form="true"/)
  assert.match(html, /data-label-hidden="true"[^>]*><label[^>]+for="spec-openapi-url"/)
  assert.match(html, /data-appearance="embedded" id="spec-openapi-url"[^>]+disabled="true"/)
  assert.doesNotMatch(html, /data-spec-region="navigation"/)
  assert.doesNotMatch(html, /href="\/\?/, 'a static page may be hosted under any path')
  assert.match(
    html,
    /<link rel="stylesheet" href="assets\/design-system.css">\n<link rel="stylesheet" href="assets\/ketspec.css">/,
  )
  assert.match(html, /<script type="module" src="assets\/ketspec.mjs"><\/script>/)
  // The embedded document cannot close its script element.
  const embedded = html.slice(html.indexOf('id="spec-document">'), html.lastIndexOf('<script type="module"'))
  assert.equal(embedded.match(/<\/script>/g)?.length, 1)
  assert.doesNotMatch(embedded, /<script>alert/)
})

test('ketspec page: the CSP nonce is escaped on both script elements', () => {
  const html = renderSpecPage({ document, assets, nonce: `one"<&two` })
  const attributes = [...html.matchAll(/<script[^>]*\bnonce="([^"]*)"/g)].map((match) => match[1])
  assert.deepEqual(attributes, ['one&quot;&lt;&amp;two', 'one&quot;&lt;&amp;two'])
})

test('Lantern page: a deep link expands only its operation with the console off', () => {
  const url = '/docs/api?keep=yes&operation=createOrder'
  const html = renderSpecPage({ document, assets, url, locale: 'en' })
  assert.match(html, /<title>Create an order · Orders .* · Lantern<\/title>/)
  assert.match(html, /href="\/docs\/api\?keep=yes&amp;operation=listOrders#spec-operation-listOrders"/)
  assert.match(html, /data-spec-operation-toggle[^>]+aria-expanded="true"[^>]+aria-current="page"/)
  assert.match(html, /name="keep" value="yes"/)
  assert.match(html, /Example request body/)
  assert.match(html, /Parameters<.*?Request body · required<.*?Responses</s)
  assert.match(html, /id="spec-try-enable"[^>]+disabled|disabled[^>]+id="spec-try-enable"/)
  assert.doesNotMatch(html, /<form id="spec-try"|Send request/)
  assert.equal(html, renderSpecPage({ document, assets, url, locale: 'en' }))
  assert.match(html, /<table[^>]*aria-label="Body schema"/)
  assert.match(html, /422/)
  assert.match(html, /id="spec-sign-in"/)
  assert.match(html, /<div data-spec-region="dialog"><\/div>/)
  assert.match(html, />Permission</)
  assert.match(html, /sales\.orders<\/code> · create/)
  assert.doesNotMatch(html.slice(0, html.indexOf('id="spec-document"')), /x-ket-capability/)
  assert.doesNotMatch(
    renderSpecPage({ document, assets, url: '/docs/api?operation=listOrders' }),
    /Example request body/,
    'operations without a request body have no empty sample panel',
  )
})

test('Lantern view: only an enabled console renders its native form', () => {
  const t = lantern.specTranslator('en')
  const result = lantern.readSpec(document)
  assert.ok(result.ok)
  const html = renderToStaticString(
    SpecMain({
      state: { kind: 'ready', result },
      route: { ...lantern.emptyRoute, operation: 'createOrder' },
      t,
      href: lantern.routeSearch,
      brand: { href: '?', image: '', darkImage: '' },
      tryState: (operation) => ({
        values: lantern.initialValues(result.model, operation, () => ''),
        problems: {},
        phase: 'idle',
        response: null,
        preview: null,
      }),
      timeoutSeconds: 30,
      interactive: true,
      tryOperation: 'createOrder',
    }),
  )
  const form = html.match(/<form id="spec-try"[^>]*>[\s\S]*?<\/form>/)?.[0]
  assert.ok(form)
  assert.match(form, /data-spec-try="createOrder"/)
  assert.equal(form.match(/type="submit"/g)?.length, 1)
  assert.match(form, /tabindex="-1"/i)
  assert.match(form, /aria-live="polite"/)
  assert.match(form, /name="auth\.bearer"[^>]*readonly|readonly[^>]*name="auth\.bearer"/)
  assert.match(form, /id="spec-try-sign-in"/)
  assert.match(form, /Changes data/)
  assert.match(form, /<textarea[^>]+name="body"[^>]*>\{[\s\S]*?&quot;note&quot;/)
})

const renderRequestExample = (mediaType: string, schema: object) => {
  const post = {
    ...document.paths['/orders'].post,
    requestBody: { required: true, content: { [mediaType]: { schema } } },
  }
  return renderSpecPage({
    document: { ...document, paths: { '/orders': { post } } },
    assets,
    url: '/?operation=createOrder',
    locale: 'en',
  }).replace(/<!--k[^>]*-->/g, '')
}

const requestExampleBlock = (html: string) => {
  const block = html.match(/<pre[^>]*aria-label="Example request body"[^>]*><code>(.*?)<\/code><\/pre>/s)
  assert.ok(block)
  return block
}

test('ketspec page: the request example keeps JSON formatting for JSON and +json', () => {
  const schema = { type: 'object', properties: { note: { type: 'string', example: 'hello' } } }
  for (const mediaType of ['application/json', 'application/vnd.orders+json; charset=utf-8']) {
    const block = requestExampleBlock(renderRequestExample(mediaType, schema))
    assert.match(block[0], /data-language="json"/)
    assert.equal(block[1].replaceAll('&quot;', '"'), JSON.stringify({ note: 'hello' }, null, 2))
  }
})

test('ketspec page: a plain-text request example is the raw text, not a JSON string', () => {
  const html = renderRequestExample('text/plain; charset=utf-8', {
    type: 'string',
    example: 'hello & goodbye',
  })
  const block = requestExampleBlock(html)
  assert.equal(block[1], 'hello &amp; goodbye')
  assert.doesNotMatch(block[0], /data-language="json"/)
})

test('ketspec page: form-encoded requests keep their schema and console without a misleading example', () => {
  const html = renderRequestExample('application/x-www-form-urlencoded', {
    type: 'object',
    properties: { note: { type: 'string', example: 'hello' } },
  })
  assert.doesNotMatch(html, /Example request body/)
  assert.match(html, /<table[^>]*aria-label="Body schema"/)
  assert.match(html, /Try it out/)
})

test('Lantern page: only nested schema tables draw branches in the Field column', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/schema-tree.openapi.json', import.meta.url), 'utf8'),
  )
  const html = renderSpecPage({
    document: fixture,
    assets,
    url: '/docs/api?operation=createProject',
    locale: 'en',
  })
  const tables = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/g)].map(([table]) => table)
  const request = tables.find((table) => table.includes('aria-label="Body schema"'))
  const response = tables.find((table) => table.includes('aria-label="201 schema"'))
  const headers = tables.find((table) => table.includes('>Headers</caption>'))
  assert.ok(request && response && headers)
  assert.match(html, />Schemas</)
  assert.match(html, /aria-labelledby="spec-schemas-heading"/)

  const fields = [...request.matchAll(/<td\b[^>]*data-col="field"[^>]*>([\s\S]*?)<\/td>/g)]
  assert.deepEqual(
    fields.map(([, cell]) => [
      cell.match(/<code[^>]*>([^<]*)<\/code>/)?.[1],
      cell.match(/<span aria-hidden="true" data-spec-schema-branch[^>]*>([^<]*)<\/span>/)?.[1],
    ]),
    [
      ['project', '├──'],
      ['owner', '│   ├──'],
      ['email', '│   │   └──'],
      ['milestones', '│   └──'],
      ['[item]', '│       └──'],
      ['title', '│           ├──'],
      ['dueDate', '│           └──'],
      ['archived', '├──'],
      ['settings', '└──'],
      ['visibility', '    └──'],
    ],
  )
  assert.match(request, /data-visually-hidden="true">Nested under milestones\./)
  assert.doesNotMatch(request.replaceAll(/<td\b[^>]*data-col="field"[^>]*>[\s\S]*?<\/td>/g, ''), /[├└│]/)
  assert.match(request, />Type<\/th>/)
  assert.match(request, />Details<\/th>/)
  assert.match(request, />required</)
  assert.match(request, />nullable</)
  assert.match(request, />format: email</)
  assert.match(response, />status<\/code>/)
  assert.match(headers, />Location<\/code>/)
  assert.doesNotMatch(response + headers, /[├└│]|data-spec-schema-branch|role="treegrid"/)
})

test('Lantern public API: the schema view does not require private message keys from a host', () => {
  assert.equal('schemaTreeRows' in lantern, false)
  assert.equal('referenceMessage' in lantern, false)
  assert.equal('schemaExample' in lantern, false)
  assert.equal('schemaRowsForView' in lantern, false)
  assert.equal('spec.schema.parent' in lantern.SPEC_MESSAGES.en, false)
  const catalog = lantern.SPEC_MESSAGES.en
  const t: lantern.Translate = Object.assign(
    (key: lantern.MessageKey) => {
      assert.ok(Object.hasOwn(catalog, key), `unknown public key ${key}`)
      return catalog[key]
    },
    { locale: 'en' as const },
  )
  const schema = { properties: { sample: { properties: { child: { type: 'string' } } } } }
  const html = renderToStaticString(lantern.SchemaView({ document, schema, t, label: 'Sample' }))
  assert.match(html, /Nested under sample\./)
})

const referenceRegressions = () =>
  JSON.parse(readFileSync(new URL('./fixtures/reference-regressions.openapi.json', import.meta.url), 'utf8'))

const operationRegressions = () => {
  const fixture = referenceRegressions()
  delete fixture.components.schemas.RecursiveList
  return fixture
}

test('Lantern regressions: recursive array components do not block the overview or an unrelated operation', () => {
  const document = referenceRegressions()
  const schema = document.components.schemas.RecursiveList
  assert.equal(lantern.typeLabel(document, schema), 'array<array<RecursiveList>>')
  for (const url of ['/docs', '/docs?operation=orders-details']) {
    const html = renderSpecPage({ document, assets, url })
    assert.match(html, /List order details/)
    const table = html.match(/<table[^>]+aria-label="RecursiveList schema"[^>]*>.*?<\/table>/s)?.[0]
    assert.ok(table)
    assert.equal(table.match(/<tbody>.*?<\/tbody>/s)?.[0].match(/<tr\b/g)?.length, 3)
    assert.match(table, /Refers back to an enclosing type/)
  }
  let nested: object = { type: 'string' }
  for (let depth = 0; depth < 200; depth++) nested = { type: 'array', items: nested }
  assert.equal(lantern.typeLabel(document, nested).match(/array</g)?.length, lantern.MAX_SCHEMA_DEPTH)

  const composed = { allOf: [{ $ref: '#/components/schemas/Composed' }] }
  const cycle = { components: { schemas: { Composed: composed } } }
  assert.deepEqual(
    lantern.schemaRows(cycle, composed).rows.map((row) => row.unresolved),
    ['circular'],
  )
})

test('Lantern regressions: operation triggers and their controlled panels never share DOM IDs', () => {
  const html = renderSpecPage({ document: operationRegressions(), assets, url: '/docs?operation=orders' })
  const triggers = [
    ...html.matchAll(/<a id="([^"\n]+)" data-spec-operation-toggle[^>]+aria-controls="([^"]+)"/g),
  ]
  assert.equal(triggers.length, 2)
  const ids = triggers.flatMap(([, trigger, panel]) => [trigger, panel])
  assert.equal(new Set(ids).size, 4)
  for (const [, , panel] of triggers)
    assert.ok(html.includes(`<div id="${panel}" data-spec-operation-details`))
})

const responseExample = (html: string, status: number) =>
  html.match(new RegExp(`<pre[^>]*aria-label="${status} Example"[^>]*>(.*?)</pre>`, 's'))?.[1]

test('Lantern regressions: response examples fall back to explicit schema examples only', () => {
  const html = renderSpecPage({ document: operationRegressions(), assets, url: '/docs?operation=orders' })
  assert.match(responseExample(html, 200) ?? '', /schema-only/)
  assert.match(responseExample(html, 201) ?? '', />null</)
  const chosen = responseExample(html, 202) ?? ''
  assert.match(chosen, /media-wins/)
  assert.doesNotMatch(chosen, /schema-loses/)
  assert.equal(responseExample(html, 203), undefined)
})

const linkedResponsePage = (firstNamedExample = 'Missing') => {
  const responseRef = (name: string) => ({ $ref: `#/components/responses/${name}` })
  const mediaRef = (name: string) => ({ $ref: `#/components/responses/${name}/content/application~1json` })
  const exampleRef = (name: string) => ({ $ref: `#/components/examples/${name}` })
  const response = (description: string, media: object) => ({
    description,
    content: { 'application/json': media },
  })
  const schema = { example: 'schema-fallback' }
  const document = {
    openapi: '3.1.0',
    info: { title: 'Linked response examples', version: '1.0.0' },
    paths: {
      '/orders': {
        get: {
          operationId: 'linked-orders',
          responses: {
            200: responseRef('Direct'),
            201: responseRef('AliasOne'),
            202: responseRef('LinkedMedia'),
            206: responseRef('CycleOne'),
            207: response('Unusable examples', {
              schema,
              examples: {
                cycle: exampleRef('CycleOne'),
                missing: exampleRef('Missing'),
                external: { $ref: 'https://example.invalid/spec.json#/components/examples/Remote' },
              },
            }),
            208: response('Media cycle', mediaRef('MediaCycle')),
            226: response('Linked media with schema fallback', mediaRef('SchemaOnly')),
          },
        },
      },
    },
    components: {
      responses: {
        Direct: response('Direct reference', { example: 'media-direct', schema }),
        AliasOne: responseRef('AliasTwo'),
        AliasTwo: responseRef('Direct'),
        LinkedMedia: response('Linked media', mediaRef('MediaAlias')),
        MediaAlias: response('Media alias', mediaRef('MediaSource')),
        MediaSource: response('Media source', {
          schema,
          examples: {
            broken: exampleRef(firstNamedExample),
            linked: exampleRef('AliasOne'),
            later: { value: 'later-example' },
          },
        }),
        CycleOne: responseRef('CycleTwo'),
        CycleTwo: responseRef('CycleOne'),
        MediaCycle: response('Media cycle target', mediaRef('MediaCycle')),
        SchemaOnly: response('Schema source', { schema }),
      },
      examples: {
        MalformedAlias: exampleRef('Bad%ZZ'),
        AliasOne: exampleRef('AliasTwo'),
        AliasTwo: exampleRef('Value'),
        Value: { value: 'media-linked' },
        CycleOne: exampleRef('CycleTwo'),
        CycleTwo: exampleRef('CycleOne'),
      },
    },
  }
  return renderSpecPage({ document, assets, url: '/docs?operation=linked-orders' })
}

test('Lantern linked response examples: direct and aliased responses prefer the media example', () => {
  const html = linkedResponsePage()
  for (const status of [200, 201]) {
    const example = responseExample(html, status) ?? ''
    assert.match(example, /media-direct/, String(status))
    assert.doesNotMatch(example, /schema-fallback/, String(status))
  }
})

test('Lantern linked response examples: media and example aliases retain precedence', () => {
  const html = linkedResponsePage()
  const example = responseExample(html, 202) ?? ''
  assert.match(example, /media-linked/)
  assert.doesNotMatch(example, /schema-fallback|later-example/)
  assert.match(responseExample(html, 226) ?? '', /schema-fallback/)
})

test('Lantern linked response examples: a malformed alias leaves the next named example available', () => {
  const html = linkedResponsePage('MalformedAlias')
  const example = responseExample(html, 202) ?? ''
  assert.match(example, /media-linked/)
  assert.doesNotMatch(example, /schema-fallback|later-example/)
})

test('Lantern linked response examples: cycles, missing targets and external refs do not block fallback', (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('SSR must not fetch example refs'))
  const html = linkedResponsePage()
  assert.match(html, /circular reference #\/components\/responses\/CycleOne/)
  assert.equal(responseExample(html, 206), undefined)
  assert.match(responseExample(html, 207) ?? '', /schema-fallback/)
  assert.equal(responseExample(html, 208), undefined)
  assert.equal(fetch.mock.callCount(), 0)
})

test('Lantern regressions: schema and parameter constraints are translated in the reference and console', () => {
  const result = lantern.readSpec(operationRegressions())
  assert.ok(result.ok)
  for (const [locale, length, multiple] of [
    ['ja', '長さ', '5 の倍数'],
    ['zh-CN', '长度', '5 的倍数'],
    ['es', 'longitud', 'múltiplo de 5'],
  ] as const) {
    const html = renderToStaticString(
      SpecMain({
        state: { kind: 'ready', result },
        route: { ...lantern.emptyRoute, operation: 'orders' },
        t: lantern.specTranslator(locale),
        href: lantern.routeSearch,
        brand: { href: '?', image: '', darkImage: '' },
        tryState: (operation) => ({
          values: lantern.initialValues(result.model, operation, () => ''),
          problems: {},
          phase: 'idle',
          response: null,
          preview: null,
        }),
        timeoutSeconds: 30,
        interactive: true,
        tryOperation: 'orders',
      }),
    )
    const table =
      [...html.matchAll(/<table\b[^>]*>.*?<\/table>/gs)].find(([table]) =>
        table.includes('data-row="query:code"'),
      )?.[0] ?? ''
    const console = html.match(/<form id="spec-try"[^>]*>.*?<\/form>/s)?.[0] ?? ''
    const hint = new RegExp(`${length} ≥ 1[^<]*\\^Order\\$`)
    assert.match(table, hint, locale)
    assert.match(console, hint, locale)
    assert.match(html, new RegExp(multiple), locale)
    assert.match(html, /HostState/)
    assert.match(html, /Host parameter description/)
    assert.doesNotMatch(html, /length ≥ 1|multiple of 5/)
  }
  const raw = { type: 'string', minLength: 1, pattern: '^Order$' }
  assert.deepEqual(lantern.schemaRows({}, raw).rows[0]?.constraints, ['length ≥ 1', 'pattern: ^Order$'])
})

test('Lantern page: group and search filters keep the layout and host query values', () => {
  const group = renderSpecPage({ document, assets, url: '/docs?group=orders&keep=yes' })
  assert.match(group, /name="group" value="orders"/)
  assert.match(group, /name="keep" value="yes"/)
  assert.match(group, /operation=listOrders&amp;group=orders/)
  const filtered = renderSpecPage({ document, assets, url: '/docs?q=create&keep=yes' })
  assert.match(filtered, /operation=createOrder&amp;q=create/)
  assert.doesNotMatch(filtered, /data-spec-operation-toggle[^>]+operation=listOrders/)
  const empty = renderSpecPage({ document, assets, url: '/docs?q=missing&keep=yes' })
  assert.match(empty, /No operations match/)
  assert.match(empty, /href="\/docs\?keep=yes"/)
})

test('Lantern page and CLI use the canonical locale and translate the reference and its private labels', (ctx) => {
  const fixture = fileURLToPath(new URL('./fixtures/schema-tree.openapi.json', import.meta.url))
  const document = JSON.parse(readFileSync(fixture, 'utf8'))
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
  const output = mkdtempSync(join(tmpdir(), 'lantern-locales-'))
  ctx.after(() => rmSync(output, { recursive: true, force: true }))
  for (const [locale, language, source, operations, tryIt] of [
    ['ja-JP', 'ja', 'OpenAPI JSON の URL', '操作', 'リクエストを試す'],
    ['zh-Hans', 'zh-CN', 'OpenAPI JSON 网址', '操作', '试用请求'],
    ['es-MX', 'es', 'URL del JSON de OpenAPI', 'Operaciones', 'Probar la solicitud'],
  ] as const) {
    const html = renderSpecPage({ document, assets, url: '/?operation=createProject', locale })
    assert.match(html, new RegExp(`<html lang="${language}">`))
    for (const text of [source, operations, tryIt, 'Create a project', '/projects', 'ProjectRequest'])
      assert.ok(html.includes(text), `${locale}: ${text}`)
    const site = join(output, language)
    execFileSync(process.execPath, [cli, 'build', fixture, '--out', site, '--lang', locale])
    const built = readFileSync(join(site, 'index.html'), 'utf8')
    assert.match(built, new RegExp(`<html lang="${language}">`))
    assert.ok(built.includes(source) && built.includes(operations))
  }
})

test('ketspec page: alternative schemes read as "any one" on the overview and "or" on an operation', () => {
  const schemes = {
    staffBearer: { type: 'http', scheme: 'bearer' },
    staffCookie: { type: 'apiKey', in: 'cookie', name: 'ket_session' },
    staffGateway: { type: 'apiKey', in: 'header', name: 'x-ket-gateway-assertion' },
  }
  const alternatives = {
    openapi: '3.1.0',
    info: { title: 'Staff', version: '1' },
    components: { securitySchemes: schemes },
    paths: {
      '/me': {
        get: {
          operationId: 'me',
          security: [{ staffBearer: [] }, { staffCookie: [] }, { staffGateway: [] }],
          responses: { 200: { description: 'OK' } },
        },
      },
    },
  }
  const strip = (html: string) => html.replace(/<!--k[^>]*-->/g, '')
  const overview = strip(renderSpecPage({ document: alternatives, assets, locale: 'en' }))
  assert.match(overview, />Any one of these is accepted\.</)
  const operation = strip(
    renderSpecPage({ document: alternatives, assets, url: '/?operation=me', locale: 'en' }),
  )
  assert.match(
    operation,
    /<code data-ui="code">staffBearer<\/code><span[^>]*>or<\/span><code data-ui="code">staffCookie<\/code><span[^>]*>or<\/span><code data-ui="code">staffGateway<\/code>/,
  )
  const both = {
    ...alternatives,
    paths: {
      '/me': { get: { operationId: 'me', security: [{ staffBearer: [], staffGateway: [] }], responses: {} } },
    },
  }
  assert.match(
    strip(renderSpecPage({ document: both, assets, locale: 'vi' })),
    />Mỗi operation ghi rõ cách nào nó chấp nhận\.</,
  )
  const combined = strip(renderSpecPage({ document: both, assets, url: '/?operation=me', locale: 'vi' }))
  assert.match(combined, /staffBearer<\/code><span[^>]*>và<\/span><code data-ui="code">staffGateway/)
  // A single scheme needs no note.
  assert.doesNotMatch(strip(renderSpecPage({ document, assets, locale: 'en' })), /Any one of these/)
})

test('ketspec page: without a document the page loads one, and an unknown operation is reported', () => {
  const loading = renderSpecPage({ specUrl: '/openapi.json?v=1&x=<y>', assets })
  assert.match(loading, /data-spec-url="\/openapi.json\?v=1&amp;x=&lt;y&gt;"/)
  assert.doesNotMatch(loading, /id="spec-document"/)
  assert.match(loading, /aria-busy="true"|data-ui="skeleton"/)
  const missing = renderSpecPage({ document, assets, url: '/?operation=nope' })
  assert.match(missing, /nope/)
  const invalid = renderSpecPage({ document: { swagger: '2.0' }, assets })
  assert.match(invalid, /data-ui="notice"/)
})

test('ketspec page: the theme can be forced, and JSON for a script element is escaped', () => {
  const dark = renderSpecPage({ document, assets, theme: 'dark' })
  assert.match(dark, /<meta name="color-scheme" content="dark">/)
  assert.match(dark, /data-ketspec data-theme="dark"/)
  assert.equal(scriptJson({ a: '</script>\u2028&' }), '{"a":"\\u003c/script\\u003e\\u2028\\u0026"}')
})

test('Lantern page: header appearance overrides preserve the operation and host defaults', () => {
  const html = renderSpecPage({
    document,
    assets,
    locale: 'vi',
    theme: 'dark',
    url: '/docs?operation=createOrder&keep=yes&lanternLang=es-MX&lanternTheme=system',
  })
  assert.match(html, /<html lang="es">/)
  assert.match(html, /name="color-scheme" content="light dark"/)
  assert.match(html, /data-spec-base-locale="vi" data-spec-base-theme="dark"/)
  assert.match(html, /aria-controls="spec-language-panel"[^>]+aria-label="Idioma · Español"/)
  assert.match(html, /role="menuitemradio" aria-checked="true"[^>]*>.*?Español</)
  assert.match(html, /id="spec-theme"[^>]*aria-label="Cambiar a tema oscuro"/)
  assert.match(
    html,
    /href="\/docs\?keep=yes&amp;lanternLang=es-MX&amp;lanternTheme=system&amp;operation=listOrders/,
  )
  const invalid = renderSpecPage({
    document,
    assets,
    locale: 'ja',
    theme: 'light',
    url: '/?lanternLang=invalid&lanternTheme=invalid',
  })
  assert.match(invalid, /<html lang="ja" data-theme="light">/)
})

test('ketspec page: the package stylesheet frames the document and caps the reading width', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8')
  assert.match(css, /@layer faifo\.app/)
  assert.match(css, /background: var\(--faifo-page-bg\)/)
  assert.match(css, /--lantern-reading-width: 1400px;/)
  assert.match(
    css,
    /\[data-spec-region="main"\] \{\s*max-inline-size: var\(--lantern-reading-width\);\s*margin-inline: auto;/,
  )
  assert.doesNotMatch(css.replace('1400px', ''), /#[0-9a-f]{3,8}\b|rgb\(|\d+px/i)
  for (const name of ['logo-light.svg', 'logo-dark.svg', 'mark.svg']) {
    const svg = readFileSync(new URL(`../src/assets/${name}`, import.meta.url), 'utf8')
    assert.match(svg, /<svg[^>]+xmlns="http:\/\/www.w3.org\/2000\/svg"/)
    assert.match(svg, /aria-label="Lantern"/)
    assert.doesNotMatch(
      svg,
      /<script|<text|href=/,
      `${name} is self-contained and draws its wordmark as paths`,
    )
    assert.doesNotMatch(svg, /<circle\b/)
    assert.equal(svg.match(/<rect\b/g)?.length, 1)
    assert.equal(svg.match(/<path\b/g)?.length, name === 'mark.svg' ? 2 : 9)
  }
  assert.match(
    readFileSync(new URL('../src/assets/logo-light.svg', import.meta.url), 'utf8'),
    /width="136" height="36"/,
  )
})
