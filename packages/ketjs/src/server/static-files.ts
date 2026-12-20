// Static files sent compressed when the browser accepts it.
//
// Browser modules were sent as they are on disk: a 318 kB dialog bundle travelled as
// 318 kB when gzip makes it 96 kB. A file is compressed once — at build time, as a
// `.br` or `.gz` file beside it, or here on the first request — and every later
// request reuses those bytes. Formats that are already compressed (images, woff2,
// video, PDF) are sent unchanged, since compressing them again costs time and saves
// nothing.

import { assetVersion } from './assets.ts'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlib, gzip } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'

export type Encoding = 'br' | 'gzip'

const brotli = promisify(brotliCompress)
const gzipped = promisify(gzip)

/** Below this size the headers cost more than compression saves. */
const MIN_BYTES = 1024

/** Media types whose bytes are text-like and shrink when compressed. */
export const compressible = (type: string): boolean => {
  const base = type.split(';')[0]!.trim().toLowerCase()
  return (
    base.startsWith('text/') ||
    base === 'application/json' ||
    base.endsWith('+json') ||
    base.endsWith('+xml') ||
    base === 'application/xml' ||
    base === 'font/ttf' ||
    base === 'font/otf' ||
    base === 'image/x-icon'
  )
}

/**
 * The encoding to send for an `Accept-Encoding` header: brotli before gzip, and
 * neither when the browser refuses it with `q=0`.
 */
export const negotiateEncoding = (header: string | string[] | undefined): Encoding | null => {
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '')
  const weights = new Map<string, number>()
  for (const part of raw.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';')
    if (!name) continue
    const q = params.map((param) => /^\s*q=([0-9.]+)\s*$/u.exec(param)?.[1]).find(Boolean)
    const weight = q === undefined ? 1 : Number(q)
    weights.set(name, Number.isFinite(weight) ? weight : 0)
  }
  const accepts = (name: string) => (weights.get(name) ?? weights.get('*') ?? 0) > 0
  if (accepts('br')) return 'br'
  if (accepts('gzip')) return 'gzip'
  return null
}

type Variant = { body: Buffer; etag: string }
type Entry = {
  mtimeMs: number | null
  size: number
  version: string
  raw: Variant
  encoded: Map<Encoding, Promise<Variant | null>>
  bytes: number
}

const SUFFIX: Record<Encoding, string> = { br: '.br', gzip: '.gz' }

export type StaticFiles = {
  /**
   * Answers a GET or HEAD for `file`. Resolves false when the file cannot be read, so
   * the caller answers 404 the way it did before.
   */
  send(
    req: IncomingMessage,
    res: ServerResponse,
    file: string,
    headers: { 'content-type': string; 'cache-control': string },
    requestedVersion?: string,
    snapshot?: Buffer,
  ): Promise<boolean>
}

/**
 * One in-memory cache of file bytes and their compressed copies, bounded by size and
 * evicting the least recently used. An entry is kept only while the file's modification
 * time and size are unchanged, so an edited file is never served stale.
 */
export function createStaticFiles({ maxBytes = 64 * 1024 * 1024 }: { maxBytes?: number } = {}): StaticFiles {
  const cache = new Map<string, Entry>()
  let total = 0

  const evict = (keep: string) => {
    for (const [key, old] of cache) {
      if (total <= maxBytes || key === keep) break
      cache.delete(key)
      total -= old.bytes
    }
  }
  const remember = (file: string, entry: Entry) => {
    const previous = cache.get(file)
    if (previous) total -= previous.bytes
    cache.delete(file)
    cache.set(file, entry)
    total += entry.bytes
    evict(file)
  }

  const load = async (file: string, snapshot?: Buffer): Promise<Entry | null> => {
    const info = snapshot
      ? { mtimeMs: null, size: snapshot.length }
      : await stat(file)
          .then((value) => (value.isFile() ? value : null))
          .catch(() => null)
    if (!info) return null
    const cached = cache.get(file)
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.size === info.size &&
      (!snapshot || cached.raw.body === snapshot)
    ) {
      cache.delete(file)
      cache.set(file, cached)
      return cached
    }
    const body = snapshot ?? (await readFile(file).catch(() => null))
    if (!body) return null
    const digest = createHash('sha256').update(body).digest()
    const entry: Entry = {
      mtimeMs: info.mtimeMs,
      size: info.size,
      version: assetVersion(digest),
      raw: { body, etag: `"${digest.toString('base64url').slice(0, 27)}"` },
      encoded: new Map(),
      bytes: body.byteLength,
    }
    remember(file, entry)
    return entry
  }

  const encode = (file: string, entry: Entry, encoding: Encoding): Promise<Variant | null> => {
    const existing = entry.encoded.get(encoding)
    if (existing) return existing
    const pending = (async (): Promise<Variant | null> => {
      const etag = `${entry.raw.etag.slice(0, -1)}-${encoding === 'br' ? 'br' : 'gz'}"`
      // A copy the build wrote is used when it is at least as new as the file it compresses.
      const sibling = `${file}${SUFFIX[encoding]}`
      const prepared = entry.mtimeMs === null ? null : await stat(sibling).catch(() => null)
      let body: Buffer | null = null
      if (entry.mtimeMs !== null && prepared?.isFile() && prepared.mtimeMs >= entry.mtimeMs)
        body = await readFile(sibling).catch(() => null)
      if (!body)
        body =
          encoding === 'br'
            ? await brotli(entry.raw.body, {
                params: {
                  [zlib.BROTLI_PARAM_QUALITY]: 9,
                  [zlib.BROTLI_PARAM_SIZE_HINT]: entry.raw.body.byteLength,
                },
              })
            : await gzipped(entry.raw.body, { level: 9 })
      if (body.byteLength >= entry.raw.body.byteLength) return null
      entry.bytes += body.byteLength
      if (cache.get(file) === entry) {
        total += body.byteLength
        evict(file)
      }
      return { body, etag }
    })()
    entry.encoded.set(encoding, pending)
    pending.catch(() => entry.encoded.delete(encoding))
    return pending
  }

  return {
    async send(req, res, file, headers, requestedVersion, snapshot) {
      const entry = await load(file, snapshot)
      if (!entry) return false
      const shrinks = compressible(headers['content-type']) && entry.raw.body.byteLength >= MIN_BYTES
      const encoding = shrinks ? negotiateEncoding(req.headers['accept-encoding']) : null
      const variant = (encoding && (await encode(file, entry, encoding).catch(() => null))) || entry.raw
      const out: Record<string, string | number> = { ...headers, etag: variant.etag }
      // Relative URLs in CSS inherit the stylesheet's version, not the child's.
      if (requestedVersion === entry.version) out['cache-control'] = 'public, max-age=31536000, immutable'
      if (shrinks) out.vary = 'Accept-Encoding'
      if (variant !== entry.raw) out['content-encoding'] = encoding as Encoding
      const fresh = (req.headers['if-none-match'] ?? '')
        .split(',')
        .map((tag) => tag.trim().replace(/^W\//u, ''))
        .some((tag) => tag === variant.etag || tag === '*')
      if (fresh) {
        res.writeHead(304, out)
        res.end()
        return true
      }
      out['content-length'] = variant.body.byteLength
      res.writeHead(200, out)
      res.end(req.method === 'HEAD' ? undefined : variant.body)
      return true
    },
  }
}
