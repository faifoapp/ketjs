import { extname } from 'node:path'

/**
 * The file types a module may publish, and what they are served as.
 *
 * This doubles as the list of what gets served at all, so it has to cover what
 * a browser actually loads from an asset directory rather than only what this
 * repo happens to ship today. It was briefly the shorter list, which 404'd
 * `.jpeg`, `.gif`, `.webp` and `.woff` — all of which had worked, because an
 * unknown type used to fall through to `application/octet-stream` and browsers
 * sniff images successfully.
 *
 * What stays out is source and anything that carries it: `.ts`, `.tsx`, and
 * `.map` — a minified bundle's sourcemap inlines the whole original file.
 */
const ASSET_MIME: Record<string, string> = {
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

/**
 * Extensions are compared in lower case, because a file called `logo.PNG` is
 * a PNG. `extname` reports the case it finds, so the table lookup missed it.
 */
export const assetType = (rel: string): string | undefined => ASSET_MIME[extname(rel).toLowerCase()]

export const contentType = (type: string): string => {
  const lower = type.toLowerCase()
  const textual =
    lower.startsWith('text/') ||
    lower === 'application/json' ||
    lower.endsWith('+json') ||
    lower === 'application/xml' ||
    lower.endsWith('+xml') ||
    lower === 'image/svg+xml'
  return textual && !lower.includes('charset=') ? `${type}; charset=utf-8` : type
}
