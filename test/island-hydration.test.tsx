import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  HydrationMismatch,
  createIslandManager,
  domHost,
  html,
  hydrateIslands,
  renderIsland,
  signal,
  trustedMarkup,
} from '@faifoapp/ketjs-view'
import type {
  HydratedIsland,
  IslandController,
  IslandElement,
  IslandFactory,
  Signal,
} from '@faifoapp/ketjs-view'
import { document, parseFragment } from './helpers/dom.ts'

type Page = ReturnType<typeof parseFragment>

// Each island instance keeps its signal here so a test can drive it after hydration.
const counters: Signal<number>[] = []
const counter: IslandFactory<{ start: number }> = (props) => {
  const count = signal(props.start)
  counters.push(count)
  return () => html`<p class="counter"><span>Count: ${count()}</span></p>`
}
const jsxCounter: IslandFactory<{ start: number }> = (props) => {
  const count = signal(props.start)
  counters.push(count)
  return () => (
    <p class="counter">
      <span>Count: {count()}</span>
    </p>
  )
}
const inner: IslandFactory<{ label: string }> = (props) => () => html`<em>${props.label}</em>`
const outer: IslandFactory<{ title: string }> = (props) => () =>
  html`<section><h2>${props.title}</h2>${trustedMarkup(renderIsland('inner', inner, { label: 'nested' }))}</section>`

const withNoscript: IslandFactory<{ start: number }> = (props) => {
  const count = signal(props.start)
  counters.push(count)
  return () => (
    <section>
      <p class="counter">
        <span>Count: {count()}</span>
      </p>
      <noscript>The editor needs {'JavaScript'}.</noscript>
    </section>
  )
}
const drafts: Signal<string>[] = []
const note: IslandFactory<{ text: string }> = (props) => {
  const draft = signal(props.text)
  drafts.push(draft)
  return () => (
    <form>
      <textarea name="note">{draft()}</textarea>
      <span>{draft().length}</span>
    </form>
  )
}

const registry = { counter, jsxCounter, inner, outer, withNoscript, note } as Record<string, IslandFactory>

const page = (...islands: string[]): Page => parseFragment(islands.join(''))
const root = (node: Page) => node as unknown as IslandElement
const spans = (node: Page) => node.querySelectorAll('span')
const text = (node: { innerHTML: string }) => node.innerHTML.replace(/<!--k\[?-->/g, '')

test('island hydration: html and JSX islands adopt their own server markup', () => {
  counters.length = 0
  const server = page(
    renderIsland('counter', counter, { start: 1 }),
    renderIsland('jsxCounter', jsxCounter, { start: 2 }),
  )
  const [first, second] = spans(server)
  const reported: unknown[] = []
  const live = hydrateIslands(domHost(document), root(server), registry, {
    onHydrationMismatch: (error) => reported.push(error),
  })

  assert.deepEqual(
    live.map((island) => island.name),
    ['counter', 'jsxCounter'],
  )
  assert.deepEqual(reported, [])
  counters[2]?.set(5)
  counters[3]?.set(6)
  assert.equal(spans(server)[0], first, 'the html island adopts its span')
  assert.equal(spans(server)[1], second, 'the JSX island adopts its span')
  assert.match(text(server), /Count: 5.*Count: 6/)
})

test('island hydration: noscript content is text to a browser running scripts, so it is never a mismatch', () => {
  counters.length = 0
  const markup = renderIsland('withNoscript', withNoscript, { start: 1 })
  assert.match(
    markup,
    /<noscript>The editor needs JavaScript\.<\/noscript>/,
    'no hydration markers inside noscript',
  )
  const server = page(markup)
  const adopted = spans(server)[0]
  const reported: unknown[] = []

  hydrateIslands(domHost(document), root(server), registry, {
    onHydrationMismatch: (error) => reported.push(error),
  })

  assert.deepEqual(reported, [])
  assert.equal(spans(server)[0], adopted, 'the island adopts its server markup')
  counters[1]?.set(7)
  assert.match(text(server), /Count: 7/)
  assert.equal(server.querySelectorAll('noscript')[0]?.innerHTML, 'The editor needs JavaScript.')
})

test('island hydration: a hole in a textarea keeps updating after hydration', () => {
  drafts.length = 0
  const server = page(renderIsland('note', note, { text: 'hi & bye' }))
  const field = server.querySelectorAll('textarea')[0]
  const reported: unknown[] = []

  hydrateIslands(domHost(document), root(server), registry, {
    onHydrationMismatch: (error) => reported.push(error),
  })

  assert.deepEqual(reported, [])
  assert.equal(server.querySelectorAll('textarea')[0], field, 'the textarea itself is adopted')
  assert.equal(field?.childNodes.map((node) => node.data).join(''), 'hi & bye')
  drafts[1]?.set('<b>ok</b>')
  assert.equal(field?.childNodes.map((node) => node.data).join(''), '<b>ok</b>')
  assert.equal(text(spans(server)[0] ?? { innerHTML: '' }), '9')
})

test('island hydration: a mismatched island renders on the client and the islands after it still hydrate', () => {
  counters.length = 0
  // The first island's markup no longer matches its view, as with a stale deploy or an edited DOM.
  const stale = renderIsland('counter', counter, { start: 1 })
    .replace('<span>', '<b>')
    .replace('</span>', '</b>')
  const server = page(stale, renderIsland('counter', counter, { start: 2 }))
  const adopted = spans(server)[0]
  const reported: Array<{ error: unknown; island: HydratedIsland }> = []

  const live = hydrateIslands(domHost(document), root(server), registry, {
    onHydrationMismatch: (error, island) => reported.push({ error, island }),
  })

  assert.equal(live.length, 2, 'both islands are live')
  assert.equal(reported.length, 1)
  assert.ok(reported[0]?.error instanceof HydrationMismatch)
  assert.equal(reported[0]?.island, live[0])
  assert.equal(server.querySelectorAll('b').length, 0, 'the stale server DOM is discarded')
  // counters[0..1] are the server render; [2] is the recovered island and [3] the adopted one.
  counters[2]?.set(10)
  counters[3]?.set(20)
  assert.match(text(server), /Count: 10.*Count: 20/)
  assert.equal(spans(server)[1], adopted, 'the matching island still adopts its server DOM')
})

test('island hydration: a recovered mismatch is logged when no handler is given', (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const stale = renderIsland('counter', counter, { start: 1 })
    .replace('<span>', '<b>')
    .replace('</span>', '</b>')
  hydrateIslands(domHost(document), root(page(stale)), registry)
  assert.equal(logged.mock.callCount(), 1)
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /island "counter" did not match its server markup/)
  assert.ok(logged.mock.calls[0]?.arguments[1] instanceof HydrationMismatch)
})

test('island hydration: hydrationMismatch "throw" keeps the failure loud', () => {
  const stale = renderIsland('counter', counter, { start: 1 })
    .replace('<span>', '<b>')
    .replace('</span>', '</b>')
  assert.throws(
    () => hydrateIslands(domHost(document), root(page(stale)), registry, { hydrationMismatch: 'throw' }),
    HydrationMismatch,
  )
})

test('island hydration: errors other than a mismatch still throw', () => {
  const broken: IslandFactory = () => () => {
    throw new TypeError('view failed')
  }
  const server = page(
    renderIsland('counter', counter, { start: 1 }).replace('data-island="counter"', 'data-island="broken"'),
  )
  assert.throws(() => hydrateIslands(domHost(document), root(server), { broken }), /view failed/)
  assert.throws(
    () =>
      hydrateIslands(
        domHost(document),
        root(page('<ket-island data-island="missing"></ket-island>')),
        registry,
      ),
    /no composed module provides/,
  )
})

test('island hydration: islands nested in discarded markup are hydrated from the new render', () => {
  const stale = renderIsland('outer', outer, { title: 'Hello' })
    .replace('<h2>', '<h3>')
    .replace('</h2>', '</h3>')
  const server = page(stale)
  const discarded = server.querySelectorAll('ket-island')[1]
  const manager = createIslandManager(domHost(document), registry, { onHydrationMismatch: () => {} })

  const live = manager.hydrate(root(server))

  assert.deepEqual(
    live.map((island) => island.name),
    ['outer', 'inner'],
  )
  const nested = live[1]?.element as unknown as Page
  assert.notEqual(nested, discarded, 'the stale nested host is not hydrated')
  assert.ok(
    server.querySelectorAll('ket-island').includes(nested),
    'the nested island lives in the new render',
  )
  assert.match(
    text(server),
    /<section><h2>Hello<\/h2><ket-island[^>]*><em>nested<\/em><\/ket-island><\/section>/,
  )
  // A second pass over the same root finds both islands already running.
  assert.deepEqual(manager.hydrate(root(server)), live)
  manager.dispose(root(server))
})

// Islands that log their life, for reconciliation. `host` places another one inside its markup.
// Rendering one for a page also disposes it, so only an instance that mounted logs its end.
const lives = (log: string[]) => {
  const life = (id: string) => {
    let mounted = false
    return {
      mount: () => {
        mounted = true
        log.push(`mount ${id}`)
      },
      dispose: () => void (mounted && log.push(`dispose ${id}`)),
    }
  }
  const leaf: IslandFactory<{ id: string }> = (props) => {
    const count = signal(0)
    return {
      view: () => html`<button on:click=${() => count.set((n) => n + 1)}>${props.id}:${count()}</button>`,
      ...life(props.id),
    }
  }
  const host: IslandFactory<{ id: string; child: string }> = (initial) => {
    const props = signal(initial)
    return {
      view: () => {
        const child = props().child
        return html`<section>${child ? trustedMarkup(renderIsland('leaf', leaf, { id: child })) : ''}</section>`
      },
      ...life(initial.id),
      update: (next) => props.set(next as { id: string; child: string }),
    }
  }
  // The same island without `update`: changed props replace it.
  const fixed: IslandFactory<{ id: string; child: string }> = (props) => {
    const { update: _, ...controller } = host(props) as IslandController
    return controller
  }
  const registry = { leaf, host, fixed } as Record<string, IslandFactory>
  return {
    manager: createIslandManager(domHost(document), registry),
    leaf: (id: string) => renderIsland('leaf', leaf, { id }),
    fixed: (id: string, child: string) => renderIsland('fixed', fixed, { id, child }, { key: ['id'] }),
    host: (id: string, child: string) => renderIsland('host', host, { id, child }, { key: ['id'] }),
  }
}

test('island reconciliation: an island inside a preserved island stays inside it, running', () => {
  const log: string[] = []
  const { manager, leaf, host } = lives(log)
  const slot = page(host('outer', 'inner'), leaf('beside'))
  manager.hydrate(root(slot))
  const [section, button] = [slot.querySelectorAll('section')[0], slot.querySelectorAll('button')[0]]
  button?.fire('click')
  log.length = 0

  const live = manager.reconcile(root(slot), root(page(leaf('beside'), host('outer', 'inner'))))

  assert.match(
    text(slot),
    /beside:0.*<section><ket-island[^>]*><button>inner:1<\/button><\/ket-island><\/section>/,
  )
  assert.equal(slot.querySelectorAll('section')[0], section)
  assert.equal(slot.querySelectorAll('button')[1], button, 'the nested instance kept its DOM and state')
  assert.deepEqual(log, [], 'nothing was mounted or disposed')
  assert.equal(live.length, 3)
  button?.fire('click')
  assert.match(text(slot), /inner:2/)
})

test('island reconciliation: a nested island leaves its preserved host only through the host', () => {
  const log: string[] = []
  const { manager, leaf, host } = lives(log)
  const slot = page(host('outer', 'inner'))
  manager.hydrate(root(slot))
  log.length = 0

  // The host's update removes the nested island, and the page places it on its own instead.
  manager.reconcile(root(slot), root(page(leaf('inner'), host('outer', ''))))
  assert.match(
    text(slot),
    /^<ket-island[^>]*><button>inner:0<\/button><\/ket-island><ket-island[^>]*><section><\/section>/,
  )
  assert.deepEqual(log, ['dispose inner', 'mount inner'])

  // And back: the instance beside the host goes, and the one the host renders is started.
  log.length = 0
  manager.reconcile(root(slot), root(page(host('outer', 'inner'))))
  assert.match(
    text(slot),
    /^<ket-island[^>]*><section><ket-island[^>]*><button>inner:0<\/button><\/ket-island><\/section>/,
  )
  assert.deepEqual(log, ['dispose inner', 'mount inner'])
})

test('island reconciliation: a nested island survives the replacement of its host', () => {
  const log: string[] = []
  const { manager, leaf, fixed } = lives(log)
  const slot = page(fixed('outer', 'inner'))
  manager.hydrate(root(slot))
  const button = slot.querySelectorAll('button')[0]
  button?.fire('click')
  log.length = 0

  manager.reconcile(root(slot), root(page(fixed('outer', ''), leaf('inner'))))
  assert.equal(slot.querySelectorAll('button')[0], button)
  assert.match(text(slot), /<section><\/section><\/ket-island><ket-island[^>]*><button>inner:1<\/button>/)
  assert.deepEqual(log, ['dispose outer', 'mount outer'])
})
