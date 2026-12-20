import { parse } from 'acorn'
import { build } from 'esbuild'

/** Link a production browser file without bundling a second copy of its dependencies. */
export async function linkBrowserAsset(
  source: string,
  kind: 'js' | 'css',
  resolve: (specifier: string) => string,
  onComputedImport?: () => void,
): Promise<string> {
  if (kind === 'css') {
    const result = await build({
      stdin: { contents: source, loader: 'css' },
      bundle: true,
      write: false,
      minifyWhitespace: true,
      logLevel: 'silent',
      plugins: [
        {
          name: 'ket-asset',
          setup(builder) {
            builder.onResolve({ filter: /.*/ }, ({ path }) => ({ path: resolve(path), external: true }))
          },
        },
      ],
    })
    return result.outputFiles[0]!.text
  }

  // Only edit module specifiers. Rebundling each chunk separately can change its
  // live bindings, evaluation order or top-level lexical declarations.
  const edits: Array<{ start: number; end: number; replacement: string }> = []
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    const node = value as { type?: string; source?: { value?: unknown; start: number; end: number } }
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration':
      case 'ImportExpression': {
        if (!node.source) break
        const { start, end, value: specifier } = node.source
        if (typeof specifier !== 'string') {
          if (!onComputedImport) throw new Error('Undeclared computed import')
          onComputedImport()
          break
        }
        const path = resolve(specifier)
        if (path !== specifier) edits.push({ start, end, replacement: JSON.stringify(path) })
        break
      }
    }
    for (const child of Object.values(value)) visit(child)
  }
  visit(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }))
  const output: string[] = []
  let offset = 0
  for (const { start, end, replacement } of edits.sort((left, right) => left.start - right.start)) {
    output.push(source.slice(offset, start), replacement)
    offset = end
  }
  output.push(source.slice(offset))
  return output.join('')
}
