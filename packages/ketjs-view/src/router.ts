import { domHost } from './host.ts'
import type { IslandController, IslandElement, IslandView } from './island.ts'
import { mount } from './mount.ts'
import type { Mounted } from './mount.ts'
import type { TemplateResult } from './render.ts'

type ParamNames<Path extends string> = Path extends `${infer Head}/${infer Tail}`
  ? ParamNames<Head> | ParamNames<Tail>
  : Path extends `{${infer Name}}`
    ? Name
    : never

export type RouteLocation<Path extends string = string> = {
  readonly url: URL
  readonly params: Readonly<Record<string, string | undefined> & Record<ParamNames<Path>, string>>
  readonly query: URLSearchParams
}

export type RouteContext<Path extends string = string> = RouteLocation<Path> & {
  readonly signal: AbortSignal
}

export type RouteOptions<Path extends string, Data> = {
  path: Path
  accept?(location: RouteLocation<Path>): boolean
  title?(location: RouteLocation<Path>): string
  load(context: RouteContext<Path>): Data | PromiseLike<Data>
  loading(context: RouteContext<Path>): TemplateResult
  error(error: unknown, context: RouteContext<Path>): TemplateResult
  view(data: Data, context: RouteContext<Path>): IslandView | IslandController
}

export type NavigationChange = {
  readonly from: URL
  readonly to: URL
  readonly mode: 'push' | 'replace' | 'pop'
  readonly signal: AbortSignal
}

export type RouterVisit = {
  readonly outlet: Element
  readonly title?: string
  render(outlet: Element, signal: AbortSignal): Promise<void>
}

/** The browser shell calls this adapter before using its fragment transport. */
export type RouterAdapter = {
  resolve(url: URL): RouterVisit | undefined
  beforeLeave?(change: NavigationChange): boolean | PromiseLike<boolean>
}

export type RouterHost = {
  registerRouter?(router: RouterAdapter): () => void
}

type MatchedPage = Omit<RouterVisit, 'outlet'>

export type Route = {
  match(url: URL): MatchedPage | undefined
}

type RoutePath<Prefix extends string, Path extends string> = Prefix extends '' | '/'
  ? Path
  : Path extends '/'
    ? Prefix
    : `${Prefix}${Path}`

type DefineRoute<Prefix extends string> = {
  <const Path extends string, Data>(
    options: Omit<RouteOptions<RoutePath<Prefix, Path>, Data>, 'path'> & { path: Path },
  ): Route
  <const Path extends string>(options: {
    path: Path
    children(define: DefineRoute<RoutePath<Prefix, Path>>): readonly Route[]
  }): Route
}

export type RouterOptions = {
  lifetime: AbortSignal
  outlet(): Element | null
  routes: readonly Route[]
  beforeLeave?: RouterAdapter['beforeLeave']
}

function decode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

type Segment = { name: string } | { literal: string }

function matchPath(pattern: readonly Segment[], pathname: string) {
  const segments = pathname.split('/')
  if (pattern.length !== segments.length) return undefined
  const params: Record<string, string> = Object.create(null)
  for (const [index, part] of pattern.entries()) {
    const value = decode(segments[index]!)
    if (value === undefined) return undefined
    if ('name' in part) {
      if (!value || value.includes('/')) return undefined
      params[part.name] = value
    } else if (part.literal !== value) return undefined
  }
  return Object.freeze(params)
}

async function renderPage<Path extends string, Data>(
  outlet: Element,
  options: RouteOptions<Path, Data>,
  context: RouteContext<Path>,
) {
  const host = domHost(outlet.ownerDocument)
  const root = outlet as unknown as IslandElement
  let mounted: Mounted | undefined
  let controller: IslandController | undefined
  const dispose = () => {
    mounted?.dispose()
    controller?.dispose?.()
  }

  context.signal.throwIfAborted()
  context.signal.addEventListener('abort', dispose, { once: true })
  // Capture only source failures here. Errors constructing or mounting the view go to the shell.
  const data = (async () => options.load(context))().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  if (context.signal.aborted) return
  mounted = mount(host, root, () => options.loading(context))
  const result = await data
  if (context.signal.aborted) return
  mounted.dispose()
  outlet.replaceChildren()
  if (!result.ok) {
    mounted = mount(host, root, () => options.error(result.error, context))
    return
  }
  const view = options.view(result.value, context)
  controller = typeof view === 'function' ? { view } : view
  mounted = mount(host, root, controller.view.bind(controller))
  controller.mount?.({ root, lifetime: context.signal })
}

function routePattern(path: string): Segment[] {
  const invalid = () => new TypeError(`Invalid route pattern: ${path}`)
  if (path.includes('//') || /[?#*]/.test(path)) throw invalid()
  const names = new Set<string>()
  return path.split('/').map((part) => {
    const name = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(part)?.[1]
    if (name) {
      if (names.has(name)) throw invalid()
      names.add(name)
      return { name }
    }
    const literal = decode(part)
    if (part.startsWith(':') || /[{}]/.test(part) || literal === undefined) throw invalid()
    return { literal }
  })
}

function defineAt<Prefix extends string>(prefix: Prefix): DefineRoute<Prefix> {
  return function define<const Path extends string, Data>(
    options:
      | (Omit<RouteOptions<RoutePath<Prefix, Path>, Data>, 'path'> & { path: Path })
      | { path: Path; children(define: DefineRoute<RoutePath<Prefix, Path>>): readonly Route[] },
  ): Route {
    const segment = options.path
    if (!segment.startsWith('/')) throw new TypeError(`Invalid route pattern: ${segment}`)
    const base = prefix === '/' ? '' : prefix
    const path = (segment === '/' ? base || '/' : `${base}${segment}`) as RoutePath<Prefix, Path>
    const pattern = routePattern(path)
    if ('children' in options) {
      if (path !== '/' && path.endsWith('/')) throw new TypeError(`Invalid route group prefix: ${path}`)
      const children = options.children(defineAt(path))
      return { match: (url) => firstMatch(children, url) }
    }
    return matchRoute(pattern, { ...options, path })
  }
}

function matchRoute<Path extends string, Data>(
  pattern: readonly Segment[],
  options: RouteOptions<Path, Data>,
): Route {
  return {
    match(url) {
      const params = matchPath(pattern, url.pathname)
      if (!params) return undefined
      const location: RouteLocation<Path> = {
        url: new URL(url.href),
        params: params as RouteLocation<Path>['params'],
        query: new URLSearchParams(url.search),
      }
      if (options.accept?.(location) === false) return undefined
      const title = options.title?.(location)
      return {
        ...(title === undefined ? {} : { title }),
        render: (outlet, signal) => renderPage(outlet, options, { ...location, signal }),
      }
    },
  }
}

function firstMatch(routes: readonly Route[], url: URL): MatchedPage | undefined {
  for (const route of routes) {
    const match = route.match(url)
    if (match) return match
  }
  return undefined
}

/** Define a page or a group of ordered child routes for existing server pathnames. */
export const defineRoute = defineAt('')

/** Define a KetJS browser behavior that routes into a named shell slot. */
export function defineRouter(options: Pick<RouterOptions, 'routes' | 'beforeLeave'> & { outlet: string }) {
  return ({
    document,
    navigation,
    lifetime,
  }: {
    document: Document
    navigation: RouterHost
    lifetime: AbortSignal
  }) =>
    attachRouter(navigation, {
      ...options,
      lifetime,
      outlet: () =>
        Array.from(document.querySelectorAll('[data-ket-slot]')).find(
          (slot) => slot.getAttribute('data-ket-slot') === options.outlet,
        ) ?? null,
    })
}

/** Activate local page rendering for the lifetime of a hydrated shell behavior. */
export function attachRouter(host: RouterHost, options: RouterOptions): () => void {
  if (options.lifetime.aborted) return () => {}
  if (!host.registerRouter) throw new Error('The navigation shell does not support routing')
  const unregister = host.registerRouter({
    ...(options.beforeLeave === undefined ? {} : { beforeLeave: options.beforeLeave }),
    resolve(url) {
      const outlet = options.outlet()
      if (!outlet?.isConnected) return undefined
      const match = firstMatch(options.routes, url)
      return match && { ...match, outlet }
    },
  })
  let attached = true
  const dispose = () => {
    if (!attached) return
    attached = false
    options.lifetime.removeEventListener('abort', dispose)
    unregister()
  }
  options.lifetime.addEventListener('abort', dispose, { once: true })
  return dispose
}
