import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assetType, contentType } from './asset-types.ts'
import type { Manifest } from '../types.ts'

export type AssetRelease = {
  version: string
  files: Array<{ path: string; contentType: string; size: number; sha256: string }>
}

export type AssetDelivery = {
  /** Dedicated root-relative prefix or HTTPS base URL. */
  base: string
  /** Directory containing one subdirectory per release. */
  directory: string
  version: string
  /** Additional release versions to keep available for old tabs and rollback. */
  retain?: readonly string[]
}

export const immutableCache = 'public, max-age=31536000, immutable'
export const viewEntry = '/_ket/view/index.js'

export function assetRoots(manifest: Manifest): string[] {
  return [
    viewEntry,
    ...manifest.styles.map((style) => style.href),
    ...Object.values(manifest.islands).flatMap(({ client }) => (client ? [client.src] : [])),
    ...Object.values(manifest.behaviors).map(({ client }) => client.src),
  ]
}

export function releasePath(logical: string): string {
  const path = logical.slice('/_ket/'.length)
  if (
    !/^\/_ket\/(asset|view|chunk)\//u.test(logical) ||
    !path.split('/').every((part) => /^[a-zA-Z0-9_@~-][a-zA-Z0-9._@~-]*$/u.test(part)) ||
    !assetType(path)
  )
    throw new Error(`Unsupported browser asset: ${logical}`)
  return path
}

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

export function describeAsset(path: string, bytes: Buffer): AssetRelease['files'][number] {
  return { path, contentType: contentType(assetType(path)!), size: bytes.byteLength, sha256: hash(bytes) }
}

export function describeRelease(files: AssetRelease['files']): AssetRelease {
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return { version: hash(JSON.stringify(files)), files }
}

export type AssetSnapshot = {
  prefix: string
  view: string
  files: ReadonlyMap<string, { bytes: Buffer; contentType: string }>
  /** The active release's URL for a logical `/_ket/` path, or undefined when it holds no such file. */
  url(logical: string): string | undefined
}

function publicBase(base: string): { base: string; prefix: string } {
  const location = base.replace(/\/$/u, '')
  if (
    !/^(?:https:\/\/[a-zA-Z0-9.-]+(?::\d+)?|)(?:\/[a-zA-Z0-9_~-][a-zA-Z0-9_.~-]*)*$/u.test(location) ||
    !location
  )
    throw new Error('assetDelivery.base must be a dedicated path or HTTPS URL')
  const path = new URL(location, 'https://app.invalid').pathname
  if (path === '/') return publicBase(`${location}/_ket/static`)
  if ((path === '/_ket' || path.startsWith('/_ket/')) && path !== '/_ket/static')
    throw new Error('assetDelivery.base overlaps a framework route')
  return { base: location, prefix: path + '/' }
}

/** Verify the tree once, then serve the same bytes even while a publisher switches directories. */
export async function loadAssetRelease(manifest: Manifest, options: AssetDelivery): Promise<AssetSnapshot> {
  const { base, prefix } = publicBase(options.base)
  const files = new Map<string, { bytes: Buffer; contentType: string }>()
  for (const version of new Set([options.version, ...(options.retain ?? [])])) {
    if (!/^[0-9a-f]{64}$/u.test(version)) throw new Error('Invalid asset release version')
    const directory = join(options.directory, version)
    const release = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as AssetRelease
    const checked: AssetRelease['files'] = []
    for (const file of release.files) {
      const path = releasePath('/_ket/' + file.path)
      const key = version + '/' + path
      if (files.has(key)) throw new Error(`Duplicate browser asset: ${path}`)
      const bytes = await readFile(join(directory, path))
      const record = describeAsset(path, bytes)
      if (
        file.sha256 !== record.sha256 ||
        file.size !== record.size ||
        file.contentType !== record.contentType
      )
        throw new Error(`Invalid browser asset: ${path}`)
      checked.push(record)
      files.set(key, { bytes, contentType: record.contentType })
    }
    if (release.version !== version || describeRelease(checked).version !== version)
      throw new Error(`Invalid asset manifest for ${version}`)
  }
  const find = (logical: string) => {
    const key = options.version + '/' + releasePath(logical)
    return files.has(key) ? base + '/' + key : undefined
  }
  const url = (logical: string) => {
    const found = find(logical)
    if (!found) throw new Error(`Missing browser asset: ${logical}`)
    return found
  }
  for (const root of assetRoots(manifest)) url(root)
  for (const style of manifest.styles) style.href = url(style.href)
  for (const { client } of Object.values(manifest.islands)) if (client) client.src = url(client.src)
  for (const { client } of Object.values(manifest.behaviors)) client.src = url(client.src)
  return { prefix, view: url(viewEntry), files, url: find }
}
