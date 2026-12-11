import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'

const root = resolve(process.argv[2])
const port = Number(process.argv[3] ?? 41783)
const alternate = JSON.parse(await readFile(new URL('./schema-tree.openapi.json', import.meta.url), 'utf8'))
alternate.info.title = 'Alternate Project Registry'
const types = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml',
}

createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname
  const json = (status, value) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value))
  }
  if (pathname === '/alternate.openapi.json' && request.method === 'GET') return json(200, alternate)
  if (/^\/(api|sandbox)\/projects$/.test(pathname)) {
    if (request.method === 'GET') return json(200, { count: 1, method: 'GET' })
    if (request.method === 'POST') {
      if (request.headers.authorization !== 'Bearer fixture-token')
        return json(401, { error: 'Fixture token required' })
      let bytes = 0
      for await (const chunk of request) {
        bytes += chunk.length
        if (bytes > 65_536) return json(413, { error: 'Fixture request too large' })
      }
      // Long enough to exercise the console's cancel action. Nothing is persisted.
      setTimeout(() => {
        if (!response.destroyed) json(201, { id: 'fixture-project', method: 'POST' })
      }, 1200)
      return
    }
    return json(405, { error: 'Fixture method not supported' })
  }
  const path = resolve(root, `.${pathname.endsWith('/') ? pathname + 'index.html' : pathname}`)
  if (!path.startsWith(root + sep)) return json(404, { error: 'Fixture not found' })
  try {
    if (!(await stat(path)).isFile()) return json(404, { error: 'Fixture not found' })
    response.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' })
    createReadStream(path).pipe(response)
  } catch {
    json(404, { error: 'Fixture not found' })
  }
}).listen(port, '127.0.0.1')
