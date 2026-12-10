import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Standalone consumers can live under packages/ without joining the framework build.
/** @param {string} root @returns {string[]} */
export function frameworkWorkspaces(root) {
  const { workspaces } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  return workspaces.sort()
}
