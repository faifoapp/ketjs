import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlib, gzip } from 'node:zlib'
import { context } from 'esbuild'
import type { BuildContext, Metafile, Plugin } from 'esbuild'

export type IslandEntry = {
  entry: string
  /** File under the module asset directory, for a production build. */
  output?: string
}

export type IslandBuildConfig = {
  /** Island browser modules, by island name. */
  islands?: Readonly<Record<string, IslandEntry>>
  /**
   * Every other browser entry of the deployment: dialogs, a shell behavior, a grid. They are
   * bundled in the same graph as the islands, so code they share is downloaded once.
   */
  clients?: Readonly<Record<string, IslandEntry>>
  /**
   * Project-relative directory, inside a module assets directory, that receives the shared
   * chunks of a production build. Defaults to the directory of the first entry's output.
   */
  chunks?: string
  /** Write `.br` and `.gz` beside each production output. Defaults to true. */
  compress?: boolean
  /** Project-relative files or directories used exclusively by browser code. */
  browserOnly?: readonly string[]
}

/** The URL the server answers shared chunks under, whatever module directory holds them. */
export const CHUNK_URL = '/_ket/chunk/'

/** A shared chunk's file name. The hash names its content, so the file never changes. */
export const CHUNK_FILE = /^ket-chunk-[A-Z0-9]{8,}\.mjs$/u

export type ClientCompiler = {
  /**
   * Builds the entries the changed files reach and returns the bytes of each entry that was
   * rebuilt. A production compiler also writes them to their outputs.
   */
  build(changed: ReadonlySet<string>, resolutionChanged?: boolean): Promise<ReadonlyMap<string, Uint8Array>>
  /** The shared chunks of the last build, by file name. */
  chunks(): ReadonlyMap<string, Uint8Array>
  close(): Promise<void>
}

/** A missing dependency graph, or a resolution change, invalidates that build. */
export function affectedIslandBuilds<Name>(
  inputs: ReadonlyMap<Name, ReadonlySet<string> | undefined>,
  changed: ReadonlySet<string>,
  resolutionChanged = false,
): Name[] {
  const paths = [...changed]
  return [...inputs].flatMap(([name, files]) =>
    resolutionChanged || !files || paths.some((path) => files.has(path)) ? [name] : [],
  )
}

const projectPath = (root: string, path: string): string => {
  const absolute = resolve(root, path)
  const local = relative(root, absolute)
  if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local))
    throw new Error(`Island build path must be inside the project: ${path}`)
  return absolute
}

const sharedRuntime: Plugin = {
  name: 'ket-shared-view-runtime',
  setup(build) {
    // Every browser entry of the package, so a store or a mirror shares the runtime's signals.
    build.onResolve(
      { filter: /^@faifoapp\/ketjs-view(?:\/(?:jsx-runtime|jsx-dev-runtime|store|mirror|i18n))?$/ },
      ({ path }) => {
        const subpath = path.slice('@faifoapp/ketjs-view'.length + 1)
        return { path: `/_ket/view/${subpath || 'index'}.js`, external: true }
      },
    )
  },
}

const OUTDIR = '.ket-client-build'
const ENTRY_FILE = /^entry-(\d+)\.mjs$/u
const COMPRESS_MIN = 1024
const brotli = promisify(brotliCompress)
const gzipped = promisify(gzip)

/** Writes a file with its compressed copies, which the KetJS asset server prefers. */
export async function writeCompressed(file: string, bytes: Uint8Array, compress = true): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, bytes)
  // Below a kilobyte the headers cost more than compression saves.
  if (!compress || bytes.byteLength < COMPRESS_MIN) {
    await Promise.all([rm(`${file}.br`, { force: true }), rm(`${file}.gz`, { force: true })])
    return
  }
  const [br, gz] = await Promise.all([
    brotli(bytes, {
      params: {
        [zlib.BROTLI_PARAM_QUALITY]: zlib.BROTLI_MAX_QUALITY,
        [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
      },
    }),
    gzipped(bytes, { level: 9 }),
  ])
  // Written after the original, so a server comparing times never takes them for stale.
  await Promise.all(
    [
      [`${file}.br`, br],
      [`${file}.gz`, gz],
    ].map(([path, packed]) =>
      (packed as Buffer).byteLength < bytes.byteLength
        ? writeFile(path as string, packed as Buffer)
        : rm(path as string, { force: true }),
    ),
  )
}

type ChunkHistory = { current: string[]; previous: string[] }

// Each deployment owns its chunk directory. Only retire names recorded by a successful
// build, never arbitrary files discovered by listing the directory.
async function planChunks(directory: string, chunks: ReadonlyMap<string, Uint8Array>) {
  const manifest = join(directory, '.ket-chunks')
  const saved = await readFile(manifest, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  const history: ChunkHistory = saved === null ? { current: [], previous: [] } : JSON.parse(saved)
  const valid = (value: unknown) =>
    Array.isArray(value) && value.every((name) => typeof name === 'string' && CHUNK_FILE.test(name))
  if (!valid(history?.current) || !valid(history?.previous))
    throw new Error(`Invalid chunk history: ${manifest}`)

  const current = [...chunks.keys()].sort()
  if (
    current.length === history.current.length &&
    current.every((name, index) => name === history.current[index])
  )
    return null
  const keep = new Set([...current, ...history.current])
  const expired = history.previous.filter((name) => !keep.has(name)).map((name) => join(directory, name))
  return {
    manifest,
    expired,
    async commit() {
      const temporary = manifest + '.' + randomUUID()
      await writeFile(temporary, JSON.stringify({ current, previous: history.current }), { flag: 'wx' })
      try {
        await rename(temporary, manifest)
      } finally {
        await rm(temporary, { force: true })
      }
      for (const path of expired)
        await Promise.all(['', '.br', '.gz'].map((suffix) => rm(path + suffix, { force: true })))
    },
  }
}

const declaredEntries = (config: IslandBuildConfig): [string, IslandEntry][] => {
  const groups = [config?.islands, config?.clients]
  if (groups.every((group) => group === undefined))
    throw new Error('ket.dev.json must declare an islands or clients object')
  const entries: [string, IslandEntry][] = []
  const seen = new Set<string>()
  for (const group of groups) {
    if (group === undefined) continue
    if (!group || typeof group !== 'object' || Array.isArray(group))
      throw new Error('ket.dev.json islands and clients must be objects')
    for (const [name, definition] of Object.entries(group)) {
      if (seen.has(name)) throw new Error(`Client entry "${name}" is declared twice`)
      seen.add(name)
      entries.push([name, definition])
    }
  }
  return entries
}

/**
 * Builds every browser entry of a deployment in one esbuild graph with code splitting.
 *
 * Each entry keeps its own output, so an island's `client` path does not change. What two
 * entries share (a design system, its icons, a Markdown parser) goes into a `ket-chunk-<hash>`
 * file once, imported by its absolute URL, so a browser downloads and caches it a single time.
 * `@faifoapp/ketjs-view` stays external: the server provides one copy under `/_ket/view/`.
 */
export async function createIslandCompiler(
  root: string,
  config: IslandBuildConfig,
  {
    production = false,
    chunkUrl = CHUNK_URL,
  }: {
    production?: boolean
    /** URL prefix the built code imports shared chunks from. */
    chunkUrl?: string
  } = {},
): Promise<ClientCompiler> {
  const declared = declaredEntries(config)
  if (!chunkUrl.startsWith('/') || !chunkUrl.endsWith('/'))
    throw new Error('chunkUrl must start and end with "/"')
  const names: string[] = []
  const sources: string[] = []
  const outputs = new Map<string, string>()
  for (const [name, definition] of declared) {
    if (!/^[\w][\w.:-]*$/u.test(name)) throw new Error(`Invalid island build name: ${name}`)
    if (typeof definition?.entry !== 'string') throw new Error(`Island "${name}" requires an entry path`)
    const entry = projectPath(root, definition.entry)
    const output = definition.output && projectPath(root, definition.output)
    if (production && !output) throw new Error(`Island "${name}" requires output for a production build`)
    if (production && output === entry) throw new Error(`Island "${name}" cannot overwrite its entry`)
    if (production && [...outputs.values()].includes(output as string))
      throw new Error(`More than one island writes ${output}`)
    names.push(name)
    sources.push(entry)
    if (output) outputs.set(name, output)
  }
  const chunkDir = config.chunks
    ? projectPath(root, config.chunks)
    : names.length && outputs.has(names[0]!)
      ? dirname(outputs.get(names[0]!)!)
      : undefined
  if (
    production &&
    chunkDir &&
    [...outputs.values()].some((output) => CHUNK_FILE.test(relative(chunkDir, output)))
  )
    throw new Error('An island output cannot be named like a shared chunk')

  const outdir = resolve(root, OUTDIR)
  const compiler: BuildContext | undefined = names.length
    ? await context({
        absWorkingDir: root,
        entryPoints: sources.map((source, index) => ({ in: source, out: `entry-${index}` })),
        outdir,
        publicPath: chunkUrl,
        outExtension: { '.js': '.mjs' },
        chunkNames: 'ket-chunk-[hash]',
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        jsxImportSource: '@faifoapp/ketjs-view',
        plugins: [sharedRuntime],
        metafile: true,
        write: false,
        minify: production,
        logLevel: 'silent',
      })
    : undefined
  const inputs = new Map<string, ReadonlySet<string> | undefined>(names.map((name) => [name, undefined]))
  let built = new Map<string, Uint8Array>()
  let chunks = new Map<string, Uint8Array>()
  const close = async () => {
    await compiler?.dispose()
  }

  // Check the whole graph before the first write, including compressed files that may
  // be removed. An output of one entry can also be a source of a different entry.
  const checkOutputs = async (metafile: Metafile, files: string[]) => {
    const inputs = new Set([...sources, ...Object.keys(metafile.inputs).map((path) => resolve(root, path))])
    const destinations = new Set<string>()
    for (const file of files) {
      for (const path of [file, file + '.br', file + '.gz']) {
        const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return path
          throw error
        })
        if (inputs.has(path) || inputs.has(target))
          throw new Error(`Client output cannot overwrite input ${path}`)
        if (destinations.has(target)) throw new Error(`More than one client output writes ${path}`)
        destinations.add(target)
      }
    }
  }

  /** Everything an entry's output reads: its own inputs and those of each chunk it imports. */
  const graphs = (metafile: Metafile): Map<string, Set<string>> => {
    const byOutput = new Map(
      Object.entries(metafile.outputs).map(([path, output]) => [resolve(root, path), output]),
    )
    const result = new Map<string, Set<string>>()
    names.forEach((name, index) => {
      const files = new Set<string>()
      const pending = [join(outdir, `entry-${index}.mjs`)]
      const visited = new Set<string>()
      while (pending.length) {
        const path = pending.pop() as string
        if (visited.has(path)) continue
        visited.add(path)
        const output = byOutput.get(path)
        if (!output) continue
        for (const input of Object.keys(output.inputs)) files.add(resolve(root, input))
        for (const imported of output.imports)
          if (!imported.external) pending.push(resolve(root, imported.path))
      }
      result.set(name, files)
    })
    return result
  }

  return {
    async build(changed, resolutionChanged) {
      if (!compiler) return new Map()
      const affected = affectedIslandBuilds(inputs, changed, resolutionChanged)
      if (!affected.length) return new Map()
      const result = await compiler.rebuild()
      if (!result.metafile || !result.outputFiles) throw new Error('The client build produced no output')
      for (const [path, output] of Object.entries(result.metafile.outputs)) {
        if (
          output.imports.some(
            (item) => !item.external && ENTRY_FILE.test(relative(outdir, resolve(root, item.path))),
          )
        )
          throw new Error(
            `Client output "${path}" imports another entry; move the shared code into a module both import`,
          )
      }
      const nextBuilt = new Map<string, Uint8Array>()
      const nextChunks = new Map<string, Uint8Array>()
      for (const file of result.outputFiles) {
        const local = relative(outdir, file.path)
        if (CHUNK_FILE.test(local)) {
          nextChunks.set(local, file.contents)
          continue
        }
        const index = ENTRY_FILE.exec(local)?.[1]
        const name = index === undefined ? undefined : names[Number(index)]
        if (!name) throw new Error(`Client entries must compile to JavaScript only, not ${local}`)
        nextBuilt.set(name, file.contents)
      }
      // A file shared by several entries can move into a chunk and change entries that never
      // read it, so what changed is decided by the bytes as well as by the graph.
      const changedEntries = new Map<string, Uint8Array>()
      for (const [name, bytes] of nextBuilt) {
        const previous = built.get(name)
        if (affected.includes(name) || !previous || Buffer.compare(previous, bytes) !== 0)
          changedEntries.set(name, bytes)
      }
      if (production) {
        const compress = config.compress !== false
        if (nextChunks.size && !chunkDir) throw new Error('Shared chunks need a chunks directory')
        const entries = [...changedEntries].map(
          ([name, bytes]) => [outputs.get(name) as string, bytes] as const,
        )
        const shared = [...nextChunks].map(
          ([name, bytes]) => [join(chunkDir as string, name), bytes] as const,
        )
        const plan = chunkDir ? await planChunks(chunkDir, nextChunks) : null
        await checkOutputs(result.metafile, [
          ...outputs.values(),
          ...shared.map(([file]) => file),
          ...(plan ? [plan.manifest, ...plan.expired] : []),
        ])
        // No entry may point at a new chunk before that chunk and its dependencies exist.
        await Promise.all(shared.map(([file, bytes]) => writeCompressed(file, bytes, compress)))
        await Promise.all(entries.map(([file, bytes]) => writeCompressed(file, bytes, compress)))
        await plan?.commit()
      }
      for (const [name, files] of graphs(result.metafile)) inputs.set(name, files)
      built = nextBuilt
      chunks = nextChunks
      return changedEntries
    },
    chunks: () => chunks,
    close,
  }
}

export { linkBrowserAsset } from './link-asset.ts'
