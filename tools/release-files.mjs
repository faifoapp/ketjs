import { chmodSync, cpSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { producers } from './version.mjs'

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

// The root build skips packages outside the workspaces, so install and build them before packing.
// They compile against the framework workspaces, so run the root build first.
/** @param {string} root @param {(id: string, executable: string, args: string[], cwd: string) => unknown} run */
export function buildStandalonePackages(root, run) {
  for (const { directory, name } of producers.filter(({ standalone }) => standalone)) {
    const id = basename(name)
    const cwd = join(root, directory)
    run(`${id}-install`, npm, ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], cwd)
    run(`${id}-build`, npm, ['run', 'build', '--silent'], cwd)
  }
}

/**
 * Lantern's own tarball check, against candidate tarballs instead of packages from npm.
 * @param {string} root
 * @param {(name: string) => string} tarball
 * @param {(id: string, executable: string, args: string[], cwd: string) => unknown} run
 */
export function checkLanternTarball(root, tarball, run) {
  const candidates = ['lantern', 'ketjs-view', 'ketjs'].map((name) => tarball(`@faifoapp/${name}`))
  run('lantern-check', npm, ['run', 'test:pack', '--', ...candidates], join(root, 'packages/lantern'))
}

// A host umask must not change release integrity between macOS and GitHub's Linux runner.
// Stage files instead of changing permissions in a developer's checkout.
// Returns the real path to pack: through a symlink, such as macOS's temporary directory, npm silently
// leaves the bundled dependencies out.
/** @param {string} source @param {string} destination @returns {string} */
export function stagePackage(source, destination) {
  cpSync(source, destination, {
    recursive: true,
    filter: (path) => !['node_modules', '.git', '.build', '.artifacts'].includes(basename(path)),
  })
  const manifest = JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8'))
  // npm packs bundled dependencies from node_modules, so stage exactly those.
  for (const name of manifest.bundleDependencies ?? [])
    cpSync(join(source, 'node_modules', name), join(destination, 'node_modules', name), { recursive: true })
  const binaries = new Set(
    Object.values(typeof manifest.bin === 'string' ? { bin: manifest.bin } : (manifest.bin ?? {})).map(
      (path) => path.replace(/^\.\//, ''),
    ),
  )
  /** @param {string} directory */
  const visit = (directory) => {
    chmodSync(directory, 0o755)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`Release package contains a symlink: ${entry.name}`)
      if (entry.isDirectory()) visit(path)
      else chmodSync(path, binaries.has(relative(destination, path).replaceAll('\\', '/')) ? 0o755 : 0o644)
    }
  }
  visit(destination)
  return realpathSync(destination)
}

/**
 * @param {{ name: string, bundleDependencies?: string[] }} manifest
 * @param {{ bundled?: string[] }} packed npm's report of the tarball
 */
export function verifyBundledDependencies(manifest, packed) {
  const missing = (manifest.bundleDependencies ?? []).filter((name) => !packed.bundled?.includes(name))
  if (missing.length) throw new Error(`${manifest.name} was packed without ${missing.join(', ')}`)
}

// Packed-size budgets for every published framework package, in npm's packed bytes.
// The release check and the version audit both enforce them on the exact candidate tarballs,
// so a version pull request fails on a package that would otherwise fail at publish time.
// KetJS intentionally embeds the three Inter faces used by its deterministic PDF renderer;
// its measured ceiling sits above that fixed payload while still catching accidental growth.
/** @type {Readonly<Record<string, number>>} */
export const packedSizeBudgets = Object.freeze({
  '@faifoapp/ketjs-view': 100_000,
  '@faifoapp/ketjs-view-tools': 100_000,
  '@faifoapp/create-view': 75_000,
  '@faifoapp/ketjs': 1_300_000,
  '@faifoapp/ketjs-postgres': 50_000,
  '@faifoapp/ketjs-mysql': 50_000,
  // Carries Faifo Design and its renderer, 3.4 MB of the packed bytes.
  '@faifoapp/lantern': 4_000_000,
})

/** @param {string} name @param {number} size @param {Readonly<Record<string, number>>} [budgets] */
export function verifyPackedSize(name, size, budgets = packedSizeBudgets) {
  const limit = budgets[name]
  if (limit === undefined) throw new Error(`${name} has no packed-size budget`)
  if (!Number.isInteger(size) || size <= 0) throw new Error(`${name} reported an invalid packed size ${size}`)
  if (size > limit) throw new Error(`${name} grew to ${size} packed bytes (limit ${limit})`)
  return { size, limit }
}
