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

/**
 * How the page is reached. `pop` covers Back, Forward and loading an interrupted page again; a page
 * another loader redirected to is reached by `replace`.
 */
export type NavigationMode = 'push' | 'replace' | 'pop'

export type RouteContext<Path extends string = string> = RouteLocation<Path> & {
  readonly signal: AbortSignal
  readonly mode: NavigationMode
}

/** What a loader returns in place of data when another page or document answers its address. */
export type RouteOutcome = {
  readonly ketRouteOutcome: 'redirect' | 'document'
  /** Resolved against the page's own address, which is also the default. */
  readonly url?: string
}

/** Open another page in place of this one. A page of the router or a server fragment, as for a link. */
export const redirect = (url: string | URL): RouteOutcome => ({
  ketRouteOutcome: 'redirect',
  url: String(url),
})

/** Let the server answer with a new document, for this address unless another one is given. */
export const openDocument = (url?: string | URL): RouteOutcome => ({
  ketRouteOutcome: 'document',
  ...(url === undefined ? {} : { url: String(url) }),
})

const isOutcome = (value: unknown): value is RouteOutcome =>
  typeof value === 'object' && value !== null && 'ketRouteOutcome' in value

export type RouteOptions<Path extends string, Data> = {
  path: Path
  accept?(location: RouteLocation<Path>): boolean
  title?(location: RouteLocation<Path>): string
  /** Return the page's data, or `redirect()` or `openDocument()` when something else answers. */
  load(context: RouteContext<Path>): Data | RouteOutcome | PromiseLike<Data | RouteOutcome>
  loading(context: RouteContext<Path>): TemplateResult
  error(error: unknown, context: RouteContext<Path>): TemplateResult
  view(data: Data, context: RouteContext<Path>): IslandView | IslandController
}

/** An address that answers a file. The browser fetches it once and the page stays. */
export type DownloadRouteOptions<Path extends string = string> = {
  path: Path
  accept?(location: RouteLocation<Path>): boolean
  download: true
}

export type NavigationChange = {
  readonly from: URL
  readonly to: URL
  readonly mode: NavigationMode
  readonly signal: AbortSignal
}

export type RouterVisit = {
  readonly outlet: Element
  readonly title?: string
  /** Resolves to an outcome when the shell should open something else in place of this page. */
  render(
    outlet: Element,
    signal: AbortSignal,
    navigation?: { readonly mode: NavigationMode },
  ): Promise<void> | Promise<RouteOutcome | undefined>
}

/** The browser shell calls this adapter before using its fragment transport. */
export type RouterAdapter = {
  resolve(url: URL): RouterVisit | undefined
  /** Whether the address answers a file, which the shell leaves to the browser. */
  download?(url: URL): boolean
  beforeLeave?(change: NavigationChange): boolean | PromiseLike<boolean>
}

export type RouterHost = {
  registerRouter?(router: RouterAdapter): () => void
}

type MatchedPage = Omit<RouterVisit, 'outlet'> & { readonly download?: true }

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
  <const Path extends string>(
    options: Omit<DownloadRouteOptions<RoutePath<Prefix, Path>>, 'path'> & { path: Path },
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
): Promise<RouteOutcome | undefined> {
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
  if (!result.ok) {
    mounted.dispose()
    outlet.replaceChildren()
    mounted = mount(host, root, () => options.error(result.error, context))
    return
  }
  const { value } = result
  // The loading view stays until the shell shows what answers instead.
  if (isOutcome(value)) return value
  mounted.dispose()
  outlet.replaceChildren()
  const view = options.view(value, context)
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
      | (Omit<DownloadRouteOptions<RoutePath<Prefix, Path>>, 'path'> & { path: Path })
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
  options: RouteOptions<Path, Data> | DownloadRouteOptions<Path>,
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
      if ('download' in options) return { download: true, render: async () => openDocument(url) }
      const title = options.title?.(location)
      return {
        ...(title === undefined ? {} : { title }),
        render: (outlet, signal, navigation) =>
          renderPage(outlet, options, { ...location, signal, mode: navigation?.mode ?? 'push' }),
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
      return match && !match.download ? { ...match, outlet } : undefined
    },
    download: (url) => firstMatch(options.routes, url)?.download === true,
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
