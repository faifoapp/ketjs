# @faifoapp/ketjs-view-tools

Static-site tooling for `@faifoapp/ketjs-view`. It renders marker-free page HTML, bundles CSS and
JavaScript, and preserves hydration markers only inside explicit islands. Its dependencies are
ketjs-view, esbuild, and acorn with acorn-jsx for the optional JSX compiler; it does not install the server framework, database adapters or service SDKs.

Use `npm create @faifoapp/view@next my-site` to start a project, then run `npm run dev`.

## Pages and content collections

A page module exports `definePage({ head, view })`. For Markdown or other build-time data, export a
nonempty `definePages()` collection. Every collection entry requires an explicit, unique, safe path;
filename routing still works for single pages. Async content can be loaded before exporting it.

```tsx
// File: my-site/src/pages/guides.tsx
import { definePages } from '@faifoapp/ketjs-view-tools'

const guides = [{ path: '/docs/start/', title: 'Start', summary: 'Build your first site.' }]
export default definePages(guides.map(guide => ({
  path: guide.path,
  head: { title: guide.title },
  view: () => <main><h1>{guide.title}</h1><p>{guide.summary}</p></main>,
})))
```

Configure TypeScript with `jsx: "react-jsx"` and `jsxImportSource: "@faifoapp/ketjs-view"`.
The standard `ket-view check`, `ket-view build`, `ket-view dev` and `ket-view preview` commands
handle these collections; consumers do not need their own HTML generation loop.

## Document metadata

`head` accepts `title`, `description`, `lang`, `links`, `meta` and `structuredData`.
Each meta entry uses either `name` (ordinary metadata) or `property` (Open Graph).
JSON-LD objects are serialized into the document head with HTML-sensitive characters escaped;
their contents cannot close the script element. Supply honest, page-specific schema data.

Use `head.scripts: [{ src: '/theme-init.js' }]` for an external classic script that must run
before styles and the first body paint, such as applying a saved theme preference.
Optional `type: 'module'` and `defer: true` retain normal browser scheduling; neither is implicit.
Head scripts are separate from the automatically bundled island entry.

```tsx
// File: my-site/src/pages/index.tsx
import { definePage } from '@faifoapp/ketjs-view-tools'

export default definePage({
  head: {
    title: 'My site',
    description: 'Guides for my project.',
    links: [{ rel: 'canonical', href: 'https://example.com/' }],
    meta: [{ property: 'og:title', content: 'My site' }],
    structuredData: [{ '@context': 'https://schema.org', '@type': 'WebSite', name: 'My site', url: 'https://example.com/' }],
  },
  view: () => <main><h1>My site</h1></main>,
})
```

## Islands and assets

Register island modules in `defineConfig({ islands: { counter: 'src/islands/counter.tsx' } })` and
place them with `island(name, factory, props, options)`. Props must be JSON serializable. Choose
identity with `options.key`, a list of prop names; use `key: []` for a singleton identified by its
island name. Omitting it retains the default full-props identity for compatibility.

Styles listed in the config are bundled, including referenced font and image assets. Supported
file loaders cover WOFF/WOFF2, TTF/OTF, SVG, PNG, JPEG and WebP. `public/` files are copied unchanged
and never added to a page: load `public/assets/print.css` or a script through the page's `head`.
Escaped code samples that mention an island host do not require an island registry entry; live
hosts do.

## Full-stack KetJS island builds

For a KetJS deployment, `ket dev --source` uses the compiler exported by
`@faifoapp/ketjs-view-tools/island-build`. The project's `ket.dev.json` maps
island names (`islands`) and other browser entries such as dialogs or a shell (`clients`)
to source entries and their production output paths. `ket-view islands` (alias `ket-view clients`)
emits the production bundles.

All entries are bundled in one esbuild graph with code splitting. Code that several entries share
goes into `ket-chunk-<hash>.mjs` files in the `chunks` directory, which must be inside a module
assets directory and defaults to the directory of the first output. Entries import chunks from
`/_ket/chunk/`, where the KetJS server serves them as immutable. `@faifoapp/ketjs-view` and its
subpaths stay external and load from `/_ket/view/`. A production build writes `.br` and `.gz`
copies beside each output unless `compress` is `false`. Before writing, the compiler checks the entry,
chunk and compression paths for collisions with each other and the build inputs. It uses esbuild's
public path for module imports so string literals keep their original values.

For [immutable delivery](../docs/content/docs/modules.md#immutable-browser-assets), the server
package's `buildAssetRelease` calls `linkBrowserAsset` from this same build entry point. It uses
Acorn to rewrite only module specifiers and esbuild to link CSS imports and URLs. Run it from
the project with the matching view tools installed after compiling clients.

Production builds finish writing chunks and compressed copies before updating entries. Use a
dedicated chunk directory for each deployment and run one build there at a time. Keep the
`.ket-chunks` file in that directory between builds. It records the current and previous distinct
sets of chunk names. Repeating an identical build does not advance the history. Once the entries
have been written, the builder removes older recorded chunks and their `.br` and `.gz` copies.
Files absent from the history, including chunks from before tracking began, are left alone.

For clean deployments or longer rollback windows, retain the required chunks separately on
the asset server for as long as open pages or rollback builds need them.

`createIslandCompiler(root, config, { production, chunkUrl })` returns a compiler whose `build()`
returns the entries whose output changed and whose `chunks()` returns the last build's chunks.
`writeCompressed()` writes a file with its compressed copies.
Build adapters that already collect esbuild inputs can share the selection policy
through `affectedIslandBuilds`. See
[Development islands](../docs/content/docs/quick-start.md#shared-chunks-and-other-browser-entries).

## Compile JSX

`defineConfig({ compileJsx: true })` compiles each static subtree of intrinsic JSX elements into one
`html` template for both the page render and the island bundle, which must agree for hydration. The
markup is unchanged; anything a template cannot express exactly stays runtime JSX. Other builds can
use `ketJsxPlugin()` with esbuild or `transformKetJsx(source)` per module.

## Build this package independently

```bash
# Run from: repository root
npm run build --workspace @faifoapp/ketjs-view
npm run build --workspace @faifoapp/ketjs-view-tools
node --test packages/ketjs-view-tools/test/page-collections.test.mjs
```

These package builds compile only the standalone view dependency chain. They do not run the core
framework build or the repository-wide test suite.
