import { chmodSync, cpSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

// A host umask must not change release integrity between macOS and GitHub's Linux runner.
// Stage files instead of changing permissions in a developer's checkout.
/** @param {string} source @param {string} destination */
export function stagePackage(source, destination) {
  cpSync(source, destination, {
    recursive: true,
    filter: (path) => !['node_modules', '.git', '.build', '.artifacts'].includes(basename(path)),
  })
  const manifest = JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8'))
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
})

/** @param {string} name @param {number} size @param {Readonly<Record<string, number>>} [budgets] */
export function verifyPackedSize(name, size, budgets = packedSizeBudgets) {
  const limit = budgets[name]
  if (limit === undefined) throw new Error(`${name} has no packed-size budget`)
  if (!Number.isInteger(size) || size <= 0) throw new Error(`${name} reported an invalid packed size ${size}`)
  if (size > limit) throw new Error(`${name} grew to ${size} packed bytes (limit ${limit})`)
  return { size, limit }
}
