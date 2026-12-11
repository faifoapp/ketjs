import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { cspNonce, raw, type RouteEntry, type RouteResult, text, withHeaders } from '@faifoapp/ketjs'
import { renderSpecPage, type SpecAssets, type SpecPageOptions } from './page.ts'

export type LanternRoutesOptions = Pick<SpecPageOptions, 'theme' | 'timeoutSeconds'> & {
  /** Exact route path in the KetJS deployment, e.g. `/spec` or `/tune/spec`. */
  path: string
  document: unknown
  /** Set false to omit the page and all six assets from the deployment. Defaults to enabled. */
  enabled?: boolean
  /** Let guests reach the reference and its assets in an authenticated deployment. */
  anonymous?: boolean
  /** An external mount prefix stripped before KetJS sees the request. */
  basePath?: (request: IncomingMessage) => string
  locale?: string | ((request: IncomingMessage) => string | undefined)
  /** Default to the reference's parent path instead of the document's servers. */
  tryIt?: 'same-origin'
  /** Render trusted host markup using the generated paths, document and nonce. */
  renderPage?: (options: SpecPageOptions, request: IncomingMessage) => string | Promise<string>
}

const files = {
  script: ['ketspec.mjs', 'text/javascript', () => new URL('./browser/ketspec.mjs', import.meta.url)],
  designSystemStyles: [
    'design-system.css',
    'text/css',
    () => new URL(import.meta.resolve('faifo-design/styles.css')),
  ],
  styles: ['ketspec.css', 'text/css', () => new URL('./styles.css', import.meta.url)],
  logo: ['logo-light.svg', 'image/svg+xml', () => new URL('./assets/logo-light.svg', import.meta.url)],
  logoDark: ['logo-dark.svg', 'image/svg+xml', () => new URL('./assets/logo-dark.svg', import.meta.url)],
  favicon: ['mark.svg', 'image/svg+xml', () => new URL('./assets/mark.svg', import.meta.url)],
} as const satisfies Record<keyof SpecAssets, readonly [string, string, () => URL]>

const mountPath = (path: string): string => {
  if (path === '/') return ''
  if (
    !/^(?:\/[A-Za-z0-9._~-]+)+$/.test(path) ||
    path.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new TypeError('Lantern paths must be absolute, literal paths without a trailing slash')
  }
  return path
}

const at = (path: string, name: string): string => `${path}/${name}`
const isDocument = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Register a reference and its six fixed assets as ordinary KetJS module routes. */
export function lanternRoutes(options: LanternRoutesOptions): Record<string, RouteEntry> {
  if (options.enabled === false) return {}
  const path = mountPath(options.path)
  const render = options.renderPage ?? renderSpecPage
  const route = (
    respond: (url: URL, request: IncomingMessage) => RouteResult | Promise<RouteResult>,
    head: () => RouteResult,
  ): RouteEntry => ({
    anonymous: options.anonymous === true,
    handler: () => (url, request) => {
      if (request.method === 'GET') return respond(url, request)
      if (request.method === 'HEAD') return head()
      return withHeaders(text('Method Not Allowed', { status: 405 }), { allow: 'GET, HEAD' })
    },
  })
  const page = (body: string) => withHeaders(raw(body), { 'cache-control': 'no-store' })
  const routes: Record<string, RouteEntry> = {
    [path || '/']: route(
      async (url, request) => {
        const prefix = options.basePath?.(request)
        const publicPath = `${prefix ? mountPath(prefix) : ''}${path}`
        const apiBase = (path ? publicPath.slice(0, publicPath.lastIndexOf('/')) : publicPath) || '/'
        const document =
          options.tryIt === 'same-origin' && isDocument(options.document)
            ? { ...options.document, servers: [{ url: apiBase }] }
            : options.document
        const assets = Object.fromEntries(
          Object.entries(files).map(([key, [name]]) => [key, at(publicPath, name)]),
        ) as SpecAssets
        return page(
          await render(
            {
              document,
              url: `${publicPath || '/'}${url.search}`,
              locale: typeof options.locale === 'function' ? options.locale(request) : options.locale,
              theme: options.theme,
              timeoutSeconds: options.timeoutSeconds,
              nonce: cspNonce(request),
              assets,
            },
            request,
          ),
        )
      },
      () => page(''),
    ),
  }
  for (const [name, type, file] of Object.values(files)) {
    const response = (body: string) => raw(body, { type })
    routes[at(path, name)] = route(
      async () => response(await readFile(file(), 'utf8')),
      () => response(''),
    )
  }
  return routes
}
