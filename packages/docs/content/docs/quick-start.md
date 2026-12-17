---
title: Quick start
description: Scaffold, inspect, and run a minimal ketjs application.
group: Set up ketjs
order: 1
---

This guide creates a headless notes application backed by SQLite. It exercises a real module, model,
function, route, migration, and HTTP call without adding a database server.

:::note[Compatibility]
This guide targets ketjs `{{VERSION}}`, and the package workflow below is verified before each release. Stable 1.x
releases follow Semantic Versioning; see the [support policy](/docs/support-policy/).
:::

## Requirements

- Node.js 24.24.0 or later on 24.x, or 26.15.0 or later
- npm bundled with Node.js

## Scaffold an application

Run the `ket` binary from the `@faifoapp/ketjs` package:

```bash
# Run from: /path/to/projects
npx -y @faifoapp/ketjs@{{VERSION}} new notes
cd notes
npm install
npm run dev
```

App names accept lowercase letters, digits, and underscores and must start with a letter. To separate
the app identifier from its directory name:

```bash
# Run from: /path/to/projects
npx -y @faifoapp/ketjs@{{VERSION}} new my_app --dir ./my-app
```

The version in these commands matches this guide, including when it covers a prerelease. Keep the
version explicit when running `npx` inside an existing ketjs project so it uses the intended CLI.

The generated deployment listens on `http://127.0.0.1:3000`. Its first boot creates
`.ket/notes.db` (named after the deployment), applies the composed schema, and serves the workspace's first deployment.

The scaffold contains:

```text
# File: packages/docs/content/docs/quick-start.md
notes/
├── ket.workspace.ts
├── modules/
│   └── notes.ts
├── test/
│   └── deployment.test.ts
├── tools/
│   └── openapi.ts
├── package.json
├── tsconfig.json
├── biome.json
└── .gitignore
```

The generated `npm run dev` runs `ket dev --source`. It watches the source workspace, checks
TypeScript incrementally and keeps the last running process when a check or bundle build fails.
If the initial island build fails after TypeScript passes, the server still starts and serves its HTML.
Changes in test files run the type check without restarting a healthy server; Markdown,
generated OpenAPI documents and editor swap files bypass the dev loop.
For a project with browser islands, see [Development islands](#development-islands).

Generate the OpenAPI contract with `npm run openapi`, or build its reference UI with `npm run api:docs`.
See [Lantern](/docs/lantern/) for the output directory, hosting and request console.

## Development islands

Add a `ket.dev.json` at the project root. Use the island names that the module declares in
`defineModule({ islands })`. Keep the module's existing `client` path and export name. In this
example, the module `notes` points its assets at `modules/notes/assets` and its island's
`client` at `counter.mjs`.

```jsonc
// File: notes/ket.dev.json
{
  "islands": {
    "note-counter": {
      "entry": "modules/notes/browser/counter.tsx",
      "output": "modules/notes/assets/counter.mjs"
    }
  },
  "browserOnly": ["modules/notes/browser"]
}
```

The dev server builds every entry in one esbuild graph. Editing an existing file rebuilds the graph
and refreshes only the islands whose output changed. Adding or removing files, or changing
configuration, rechecks resolution. List a file or directory in `browserOnly` when the server and
worker never import it. An edit there updates mounted copies of that island in the open page and
starts them from their server props. Shared and server changes restart the runtime and refresh an
open page using islands.

### Shared chunks and other browser entries

Declare browser entries that are not islands (a dialog, a shell behavior, a grid) under `clients`,
with the same `entry` and `output` fields. For a behavior, use the name declared in the module's
`behaviors` map. When a `browserOnly` edit changes a behavior, source development reloads
only tabs where that behavior is mounted or loading. Other tabs keep their drafts and use the new
URL the next time the behavior mounts. Islands and clients are bundled together with code
splitting. Code that two or more entries import, such as a design system, its icons or a Markdown
parser, is written once to a `ket-chunk-<hash>.mjs` file. Each entry imports it from
`/_ket/chunk/<name>`, so the browser downloads and caches it a single time. `@faifoapp/ketjs-view`
and its subpaths stay external and load from `/_ket/view/`.

```jsonc
// File: shop/ket.dev.json
{
  "islands": {
    "backend.shell": {
      "entry": "modules/backend/browser/shell.tsx",
      "output": "modules/backend/assets/shell.mjs"
    }
  },
  "clients": {
    "product.combo-dialog": {
      "entry": "modules/product/browser/combo-dialog.tsx",
      "output": "modules/product/assets/combo-dialog.mjs"
    }
  },
  "chunks": "modules/backend/assets/chunks"
}
```

`chunks` is the directory for shared chunks. It must be inside a module's assets directory, so the
chunks ship with that module. It defaults to the directory of the first entry's `output`. The server
finds a chunk in any module's assets directory by its name and serves it with
`cache-control: public, max-age=31536000, immutable`. The builder writes all chunks before
updating entries. Between full scans the server checks known chunk directories for new files.

Use one chunk directory per deployment and serialize builds in that directory. Keep its
`.ket-chunks` history file between builds. The builder keeps the current and previous distinct
sets of chunks for open tabs. It prunes older tracked files and their compressed copies after
writing the entries. Repeating the same set keeps the previous set available. Chunks that predate
this history need separate cleanup. For clean builds or longer rollback windows, retain the
required files on your asset server.

Keep output paths and their `.br` and `.gz` copies separate from every source file and each other.
The build rejects collisions before writing. An entry must not import another entry. Move the
shared code into a module that both import. Entries compile to JavaScript only; declare stylesheets in the module's
`styles`.

For production, run `npx ket-view islands` (or its alias `npx ket-view clients`) before
`npm run build` to emit the configured `output` files and the chunks. Those files are normal module
assets. Each entry and chunk gets `.br` and `.gz` copies beside it, which the server sends to browsers
that accept them. Set `"compress": false` to skip them; the server then compresses each file on its
first request and keeps the result in memory. Projects that already use emitted JavaScript can still
run `ket dev` to watch those artifacts.

Build tools can call the same compiler:

```ts
// File: shop/tools/build-client.ts
import { createIslandCompiler } from '@faifoapp/ketjs-view-tools/island-build'

const compiler = await createIslandCompiler(process.cwd(), {
  clients: {
    'product.combo-dialog': {
      entry: 'modules/product/browser/combo-dialog.tsx',
      output: 'modules/product/assets/combo-dialog.mjs',
    },
  },
  chunks: 'modules/backend/assets/chunks',
}, { production: true })
try {
  await compiler.build(new Set())
} finally {
  await compiler.close()
}
```

## The module

`modules/notes.ts` declares its data and callable surface together:

```ts
// File: modules/notes.ts
import { defineModule, from, httpRoutes } from '@faifoapp/ketjs'

export default defineModule({
  name: 'notes',
  title: 'notes',
  models: {
    // One global table. For rows per company, set `companies: true` on the
    // deployment and `scope: 'company'` here.
    Note: {
      fields: { id: 'id', title: 'text', body: 'text?' },
    },
  },
  functions: {
    list: {
      agent: true,
      anonymous: true,
      output: { id: 'id', title: 'text', body: 'text?' },
      returns: 'many',
      effects: ['read:notes.Note'],
      handler: (ctx) => ctx.db.all(from(ctx.table('notes.Note'))),
    },
  },
  routes: httpRoutes(
    { profile: 'notes', prefix: '/api/v1', auth: 'public' },
    { 'GET /notes': { call: 'notes.list', summary: 'List notes.' } },
  ),
})
```

Model and function keys become qualified in the manifest: `notes.Note` and `notes.list`. The
function cannot read another model unless its effects declare that model.

`httpRoutes` publishes the function as `GET /api/v1/notes`, an ordinary HTTP operation whose request and
response are checked against a contract derived from the function. The operation is `public`, and the function
`anonymous`, only because the scaffold has no sign-in yet; once the deployment configures sessions or
`resolveIdentity`, remove both so the operation requires authentication. See
[Function bindings](/ketjs/openapi/#function-bindings).

## The workspace

`ket.workspace.ts` makes the module deployable:

```ts
// File: ket.workspace.ts
import { defineDeployment, defineWorkspace, json } from '@faifoapp/ketjs'
import notes from './modules/notes.ts'

export const deployment = defineDeployment({
  name: 'notes',
  modules: [notes],
  headless: true,
  serve: {
    routes: (ctx) => ({
      '/': async (url, request) => json(await ctx.call('notes.list', {}, url, request)),
    }),
  },
})

export default defineWorkspace({ deployments: [deployment] })
```

The module appears once, in `modules`. ketjs composes it, migrates its schema, and runs its behavior.

## Call the application

Open the route:

```bash
# Run from: /path/to/example-app
curl http://127.0.0.1:3000/
```

Or call the function transport directly:

```bash
# Run from: /path/to/example-app
npx ket call notes.list --against http://127.0.0.1:3000
```

The deployment does not scope by company, so every request reads and writes one global table. Until
an application enables sessions, `npm run dev` sets `KET_DEV=1`, and the development identity lets every
function be called without signing in. It is a development convenience, not production authentication.
`npm start` does not set it: every caller is anonymous and may reach only module routes and functions
declared `anonymous: true`, such as `notes.list`.

For rows per company, set `companies: true` on the deployment and `scope: 'company'` on the model; see
[company scope](/docs/models/#company-scope-is-opt-in). Requests then act in `KET_COMPANY`, `default`
unless you set it, and under `KET_DEV=1` an `X-Ket-Company` header (`--company` for `ket call`) picks
another company before sign-in exists.

Or the published operation, which answers `{ "data": [...] }`:

```bash
# Run from: /path/to/example-app
curl http://127.0.0.1:3000/api/v1/notes
```

## Write the OpenAPI document

```bash
# Run from: /path/to/example-app
npm run openapi
```

`tools/openapi.ts` composes the deployment and writes `openapi/notes.json` with
`httpOpenApiDocument()`. The document lists only the operations that actually compose, and the same manifest
always yields the same bytes, so commit it and review its diff. Biome skips the `openapi/` directory for that
reason. Add `servers`, and `securitySchemes` with `security`, in `tools/openapi.ts` once an operation requires
sign-in; the generator refuses a non-public operation without them. See
[Generating OpenAPI](/ketjs/openapi/#generating-openapi).

## Build the API reference

```sh
# Run from: notes/
npm run api:docs
```

The scaffold includes a pinned Spec development tool. This command writes the OpenAPI document, then builds
a static API reference and try-it console in `.ket/api-docs`. Serve that directory with your static host;
the output is ignored by Git. See [Reading the document](/ketjs/openapi/#reading-the-document) for server
addresses and alternative renderers.

## Inspect the composed application

Build before using production-style CLI commands:

```bash
# Run from: /path/to/example-app
npm run build
npx ket check --workspace dist/ket.workspace.js
npx ket manifest --workspace dist/ket.workspace.js
npx ket permissions --workspace dist/ket.workspace.js
```

- `check` composes every deployment and reports contract violations.
- `manifest` prints the single derived artifact.
- `permissions` inventories callable functions and their data reach.

## Run the test

```bash
# Run from: /path/to/example-app
npm test
```

The generated test boots the real deployment on an ephemeral port with an isolated SQLite database. See
[Testing](/ketjs/testing/) for fixtures, sessions, tenants, cookie jars, and worker draining.

## Next steps

1. Model the deployment with [Workspaces and deployments](/ketjs/workspaces/).
2. Learn the extension rules in [Modules and manifest](/ketjs/modules/).
3. Add validated writes with [Queries and changesets](/ketjs/data/).
4. Replace the header identity shim using [Sessions and tenants](/ketjs/sessions-tenants/).
