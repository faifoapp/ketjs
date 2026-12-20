import { createRequire } from 'node:module'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Manifest } from '../types.ts'
import { CHUNK_FILE, chunkFiles } from './assets.ts'
import { assetRoots, describeAsset, describeRelease, releasePath, immutableCache } from './asset-release.ts'
import type { AssetRelease } from './asset-release.ts'
import { s3AssetWriter } from './storage/s3.ts'
import type { S3StorageOptions } from './storage/s3.ts'

export type AssetBuildOptions = {
  directory: string
  /** Extra public roots, using the unversioned /_ket/ paths from composition. */
  entries?: readonly string[]
  /** Relative targets of computed import() calls by logical importer path. */
  dynamicImports?: Readonly<Record<string, readonly string[]>>
  /** Optional build-time publication. Use a separate bucket or prefix for public files. */
  s3?: S3StorageOptions & { prefix?: string }
}

type Linker = (
  source: string,
  kind: 'css' | 'js',
  resolve: (specifier: string) => string,
  onComputedImport: () => void,
) => Promise<string>

async function inside(directory: string, path: string) {
  const root = await realpath(directory)
  const target = await realpath(join(root, path))
  if (!target.startsWith(root + sep)) throw new Error(`Asset outside public directory: ${path}`)
  return readFile(target)
}

function sources(manifest: Manifest, directory: string) {
  const findChunk = chunkFiles(manifest, resolve(directory))
  const view = fileURLToPath(new URL('../dist/', import.meta.resolve('@faifoapp/ketjs-view')))
  return async (path: string) => {
    const [kind, owner, ...parts] = path.split('/')
    if (kind === 'view') return inside(view, path.slice('view/'.length))
    if (kind === 'asset' && owner && parts.length && Object.hasOwn(manifest.assets, owner))
      return inside(manifest.assets[owner]!, parts.join('/'))
    if (kind === 'chunk' && owner && !parts.length && CHUNK_FILE.test(owner)) {
      const file = await findChunk(owner)
      if (file) {
        for (const dir of Object.values(manifest.assets)) {
          const root = resolve(dir)
          if (resolve(file).startsWith(root + sep)) return inside(root, resolve(file).slice(root.length + 1))
        }
      }
    }
    throw new Error(`Unknown browser asset: ${path}`)
  }
}

/** Build after the client compiler, using the unmodified composition and the application's view tools. */
export async function buildAssetRelease(
  manifest: Manifest,
  options: AssetBuildOptions,
): Promise<AssetRelease> {
  const require = createRequire(resolve('package.json'))
  const tools = pathToFileURL(require.resolve('@faifoapp/ketjs-view-tools/island-build'))
  const { linkBrowserAsset } = (await import(tools.href)) as { linkBrowserAsset: Linker }
  const read = sources(manifest, options.directory)
  const queue = new Set([...assetRoots(manifest), ...(options.entries ?? [])].map(releasePath))
  const files = new Map<string, Buffer>()
  for (const path of queue) {
    const raw = await read(path)
    const kind = /\.css$/iu.test(path) ? 'css' : /\.m?js$/iu.test(path) ? 'js' : null
    if (!kind) {
      files.set(path, raw)
      continue
    }
    const link = (specifier: string) => {
      if (/^(?:https?:|data:|\/\/|#)/iu.test(specifier)) return specifier
      if (kind === 'js' && !/^(?:\.{1,2}\/|\/)/u.test(specifier))
        throw new Error(`Unbundled browser import in ${path}: ${specifier}`)
      const target = new URL(specifier, 'https://assets.invalid/_ket/' + path)
      const next = releasePath(target.pathname)
      if (
        !specifier.startsWith('/') &&
        path.startsWith('asset/') &&
        !next.startsWith('asset/' + path.split('/')[1] + '/')
      )
        throw new Error(`Asset dependency escapes its module: ${specifier}`)
      queue.add(next)
      const relative = posix.relative(posix.dirname(path), next)
      return (relative.startsWith('../') ? '' : './') + relative + target.search + target.hash
    }
    const linked = await linkBrowserAsset(raw.toString('utf8'), kind, link, () => {
      const targets = options.dynamicImports?.['/_ket/' + path]
      if (!targets?.length) throw new Error(`Declare relative targets for computed imports in /_ket/${path}`)
      for (const target of targets) {
        if (!/^\.{1,2}\//u.test(target))
          throw new Error(`Expected a relative computed import target: ${target}`)
        link(target)
      }
    })
    files.set(path, Buffer.from(linked))
  }
  const release = describeRelease(Array.from(files, ([path, bytes]) => describeAsset(path, bytes)))
  const directory = join(options.directory, release.version)
  const upload = options.s3 && s3AssetWriter(options.s3)
  const prefix = options.s3?.prefix?.replace(/\/$/u, '') ?? ''
  if (prefix && !prefix.split('/').every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u.test(part)))
    throw new Error('Invalid S3 asset prefix')
  for (const file of release.files) {
    const bytes = files.get(file.path)!
    const output = join(directory, file.path)
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, bytes)
    if (upload)
      await upload(
        [prefix, release.version, file.path].filter(Boolean).join('/'),
        bytes,
        file.contentType,
        file.sha256,
        immutableCache,
      )
  }
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(release, null, 2) + '\n')
  return release
}
