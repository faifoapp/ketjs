# @faifoapp/lantern

**Lantern** is an API reference and try-it console for OpenAPI 3.0 and 3.1
documents, rendered with Faifo Design. It reads the documents KetJS
produces (`httpOpenApiDocument`) and any other OpenAPI 3 description, and shows
the same reference in English, Vietnamese, Japanese, Simplified Chinese, and
Spanish, in light and dark themes. Search or open an endpoint under its tag to
read its parameters, request body, and responses in place. The inline console is
read-only until you choose **Try it out**.

## A static site

Lantern is maintained in KetJS but versioned and packaged separately from the framework.
Use Node.js 24.24.0 or later on 24.x, or 26.15.0 or later. Once the prerelease is
published, install it from npm's `next` channel. Use `@faifoapp/lantern@1.0.0-rc.6`
instead if you want to pin this exact candidate.

```sh
# Run from: /path/to/api-project
npm install --save-dev @faifoapp/lantern@next
npx lantern build openapi.json --out site --lang en --theme light
```

Before publication, build a local tarball instead.

```sh
# Run from: packages/lantern
npm ci
npm test
npm run test:pack
npm pack
```

Install that tarball in the project containing the API description.

```sh
# Run from: /path/to/api-project
npm install --save-dev /path/to/ketjs/packages/lantern/faifoapp-lantern-1.0.0-rc.6.tgz
npx lantern build openapi.json --out site --lang en --theme light
```

`site/index.html` embeds the document and renders the overview before any
script runs; `site/assets/` holds the browser bundle, the two stylesheets and
the logos. Any static file server can host the directory, under any path: the
application keeps its place in the query string (`?operation=`, `?group=`,
`?q=`), so links are shareable and Back/Forward work without rewrite rules.

`--lang` accepts `en`, `vi`, `ja`, `zh-CN`, and `es`. Regional aliases such as
`ja-JP`, `zh` or `zh-Hans`, and `es-ES` or `es-MX` resolve to the corresponding
supported language. These same locales work in server rendering. The host
chooses a single language tag, not an `Accept-Language` header. An unsupported
server locale falls back to English. `SpecLocale` includes the new locale codes,
but `MessageKey` is unchanged, so existing custom catalogs need no new keys.

## Inside a KetJS server

Install the server and Lantern in the application. The adapter uses the public
KetJS 1.0.0-rc.4 route and request contracts.

```sh
# Run from: /path/to/api-project
npm install --save-exact @faifoapp/ketjs@1.0.0-rc.4 @faifoapp/lantern@1.0.0-rc.6
```

```ts
// File: example-api/server/reference.ts
import { defineModule } from '@faifoapp/ketjs'
import { lanternRoutes } from '@faifoapp/lantern/ketjs'
import document from './openapi.json' with { type: 'json' }

export const reference = defineModule({
  name: 'reference',
  routes: lanternRoutes({ path: '/spec', document }),
})
```

Include the module in your deployment. The adapter serves the reference and all
six of its assets with their media types. Each route accepts `GET` and `HEAD`
and otherwise responds with `405` and `Allow: GET, HEAD` after KetJS authorizes
the request. In an authenticated deployment, KetJS protects all seven routes
by default. Set `anonymous: true` only if guests should see the reference and
the embedded OpenAPI document. This does not change access to the API itself.

To make the reference an explicit production opt-in, have the host set
`enabled` from its own environment. In this example, only the exact value
`LANTERN_ENABLED=true` enables the reference in production. Omitting `enabled`
keeps the adapter's original behavior. Passing `false` contributes no routes,
including the six assets, under either a direct or prefixed mount.

```ts
// File: example-api/server/reference.ts
export const reference = defineModule({
  name: 'reference',
  routes: lanternRoutes({
    path: '/spec',
    document,
    enabled: process.env.LANTERN_ENABLED === 'true',
  }),
})
```

Lantern does not inspect the environment itself. Disabling it leaves the rest
of the API unchanged. You can still use `lantern build` to generate a static
reference and host it separately.

Use `path: '/tune/spec'` when KetJS sees that full path. If the host strips an
external prefix before forwarding requests, keep `path: '/spec'` and supply a
callback such as `basePath: () => '/tune'` to set the external prefix. Use trusted
host configuration for this callback. Lantern does not infer a prefix from
request headers. Paths are literal, absolute paths without a trailing slash
(except `/`). Navigation keeps its query parameters under either mount.

By default Lantern preserves the document's `servers`. Set `tryIt: 'same-origin'`
when your API actually lives at the parent of the reference path. This sets only
the top-level `servers` of the embedded copy, to `/` for `/spec` or `/tune` for
`/tune/spec`. It does not mutate the input, register API endpoints, or proxy
requests. The browser still calls the server directly, and its server field
remains editable.

Pass a fixed `locale` or use `locale: (request) => localeForRequest(request)`,
where `localeForRequest` is your application's locale resolver. Return the
single language tag your host selected, for example `vi` for a request with
`Accept-Language: vi,en;q=0.8`. Do not return the entire header.

The adapter passes KetJS's request CSP nonce to `renderSpecPage`, which escapes
it on both script elements. To keep a host-specific shell, pass
`renderPage(options, request)` and reuse the generated `options` including
`assets`, `url` and `nonce`. The callback returns trusted application markup.

## Other server hosts

The root package API, static CLI and browser bundle do not require the KetJS
server. Other hosts can continue to serve their own assets and call `renderSpecPage`.
Pass `nonce` if your host's script policy uses one.

```ts
// File: example-api/server/reference.ts
import { renderSpecPage } from '@faifoapp/lantern'

const html = renderSpecPage({
  document,               // or specUrl: '/openapi.json' to fetch it in the browser
  url: request.url,       // selects the operation, group or search being rendered
  locale: 'vi',
  assets: {
    script: '/spec/ketspec.mjs',                    // @faifoapp/lantern/browser
    designSystemStyles: '/spec/design-system.css',  // faifo-design/styles.css
    styles: '/spec/ketspec.css',                    // @faifoapp/lantern/styles.css
    logo: '/spec/logo-light.svg',                   // @faifoapp/lantern/assets/logo-light.svg
    logoDark: '/spec/logo-dark.svg',
    favicon: '/spec/mark.svg',
  },
})
```

The browser bundle is self-contained: it carries its own copy of
`@faifoapp/ketjs-view` renderer and the design-system runtime, so it needs no
`/_ket/view/` route. `mountSpec` is exported for hosts that render their own
page around it.

## Upgrading from `@ketvietlab/ketspec`

An existing pin to `@ketvietlab/ketspec` stays on the old package and needs no
changes. To opt in, replace the dependency with the Lantern tarball or the npm prerelease and change
the package prefix on imports to `@faifoapp/lantern`. The export subpaths,
browser asset URLs, query routes and `data-spec-*` hooks are unchanged. The new
package provides `lantern` and keeps `ketspec` as an alias, so build scripts can
keep their existing command. Replace the old dependency instead of installing
both packages in one project, since both provide the `ketspec` command.

## What it shows

The reference is centered in a single column, up to 1400 px wide. On narrow
screens, wide tables scroll within their own region rather than widening the page.
The full-width header puts the logo on the left, a joined URL and **Explore**
control in the center, and the flag menu and sun/moon theme toggle next to
**Sign in** on the right. The URL control moves below the account controls on
narrow screens. Appearance changes update the current page without closing the
operation or discarding edits. The shareable URL stores only the selected
preferences as `lanternLang` and `lanternTheme`. Without them, the host or CLI
defaults apply. A page with no configured theme follows the system by default.

**Explore** loads an OpenAPI 3 JSON URL directly from the browser. It does not
send the console's credentials or cookies and does not proxy the document
through the adapter. Cross-origin URLs need browser CORS access. Loading a new
document clears the previous credentials and request drafts. The source URL is
not saved in the page URL, and refreshing opens the host's original document.

- **Navigation.** Operations are grouped by their first tag, or by the first
  path segment when a document has no tags. Search matches method, path,
  operation id, summary and capability. Open an endpoint to see its details
  inline. Each language link preserves the current operation, group, search,
  and host query parameters, including when opened in a separate tab.
  Authentication, Operations, and Schemas have separate panels, with
  a method-colored edge alongside each endpoint label. The **Schemas** panel
  lists named component schemas when the description defines them.
- **Operations.** Method, path, authentication, idempotency and the KetJS
  extensions; `x-ket-capability` (a key, or `{ key, action }`) reads as a
  Permission fact such as `crm.pipeline · assign`, and `x-ket-idempotent` as the
  idempotency fact, while other `x-` extensions are listed as they are; parameters
  by location; request and response schema tables with types, formats,
  constraints, enums and `oneOf`/`anyOf` variants. Nested schemas use directory
  branches in the Field column. Flat schemas and headers remain plain tables.
  Recursive schemas, including array type labels, stop at the repeated
  reference instead of expanding forever. Generated constraint help follows the
  selected locale. Names, descriptions, patterns and values from the document
  remain as written.
- **Authentication.** The overview lists the declared schemes and, when there is
  more than one, says whether any one of them is accepted. An operation shows its
  `security` alternatives joined by "or" (`staffBearer or staffCookie or
  staffGateway`); schemes that one requirement combines are joined by "and".
- **Problems in the document.** Unresolved `$ref`s, duplicate operation ids and
  malformed operations are listed on the overview rather than hidden; a document
  that is not OpenAPI 3 shows what is wrong with it.

## Try it

Choose **Try it out** inside an expanded operation to edit its destination
server, credentials, parameters, and request body. The console keeps a live
`curl` preview. The reference separates examples from schemas where examples
are available. For the selected response media type, Lantern uses its inline
`example` or the first named example with a `value` before checking the
schema's `example` or first `examples` entry. It follows local `$ref` chains
through responses, media types, and named examples without fetching external
targets or looping on cycles. It skips undecodable named-example references.
Lantern does not generate response examples. The request and response bodies
use Porto Faifo Mono Medium, with syntax colors for JSON.

- **Sign in** in the top bar (and on each console) opens a dialog with one
  field per credential the document declares: bearer token, basic credentials
  or API key. Saving fills every console; the console field only shows the
  credential and offers "Change credentials". Sign out forgets them. The dialog
  is modal: Enter saves, Escape or Cancel closes it, and focus returns to the
  button that opened it. Drafts in the console survive opening it.
- Credentials live in memory only. They are never written to the URL, storage
  or the curl preview, which shows `••••••` in their place. Cookie schemes send
  the browser's own cookies (`credentials: 'include'`).
- A mutating request warns before it is sent. An operation that declares an
  `Idempotency-Key` gets a generated key, regenerable, so a retry is safe.
- Missing required values, invalid JSON and malformed header values are
  reported on their fields before anything is sent.
- The answer shows status, duration, headers and body. The KetJS error envelope
  (`{ error: { code, message, requestId, fields } }`) is read into its message,
  per-field issues and request id.
- A request can be cancelled; it is abandoned after 30 seconds. Offline,
  network failures (including CORS refusals), timeouts and cancellation are
  told apart, and a cancelled or timed-out mutation is reported as possibly
  processed.

Calls go from the reader's browser straight to the API, so the API must allow
the page's origin (CORS) for anything but same-origin hosting.

The [provenance record](PROVENANCE.md) identifies the reviewed source and the import boundary.

## Publish a prerelease from master

In `faifoapp/ketjs`, open **Actions → Publish Lantern prerelease → Run workflow**,
select `master`, and enter the exact prerelease `version` in the
[Lantern manifest](package.json) on that branch. The
[manual workflow](../../.github/workflows/lantern-publish.yml) must already be on
the default branch and on `master`. It will not run its jobs from another branch,
a tag, or a fork.

Leave **publish** unchecked for the default dry-run. It runs Lantern's standalone
checks, smoke-tests the exact packed tarball, and reports whether that version
already exists on npm. It uses no publishing environment or secret, signs nothing,
and makes no registry writes. A dry-run can succeed for an already published
version, but an opted-in publish refuses it before signing or sending a publish
request. Do not try to repair or move a dist-tag by republishing. Prepare a new
Lantern prerelease version if new package contents need to ship.

Only an authorized maintainer should opt in by checking **publish**. The publish
job is serialized, checks the tarball against the build's SHA-512 integrity, and
signs npm provenance for the exact dispatch commit on GitHub-hosted Actions. Its
only npm credential is `NPM_PUBLISH_TOKEN` from the Actions environment `npm`,
passed to npm as `NODE_AUTH_TOKEN` only for publication to the public registry.
It uploads that same tarball with the signed bundle and verifies the registry's
version, integrity, signed provenance, and `next` tag afterward. The manifest
cannot override `next`. Verification retries only read requests while cached
registry metadata catches up. It checks that `latest` stayed unchanged and does
not create Git tags, change coordinated version files, or publish framework
packages. If verification still fails, inspect the exact version and its
provenance on npm before taking any further action. Do not publish it again.

## Prepare a prerelease artifact with npm provenance

The [Lantern release candidate workflow](../../.github/workflows/lantern-provenance.yml)
runs on pushes to matching `fix/lantern-*` branches. Once the workflow is on the
default branch, a maintainer can also run it manually on the intended release
ref. Use a run for the exact source commit you intend to publish. The GitHub-hosted
build job checks Node.js security support, tests Lantern, then installs and smoke-tests
the packed tarball in clean projects with and without the KetJS server. A separate
job uses GitHub OIDC and npm's Sigstore signer to produce and verify an npm-compatible
SLSA provenance bundle.
Neither job publishes anything or uses npm publishing credentials.

Download `lantern-release-<commit>` from the successful run. It contains the exact
`.tgz`, `npm-provenance.json`, and a `receipt.json` with the package identity,
tarball SHA-512, source ref and commit, workflow run, and transparency log entry.
Confirm the receipt against the intended run and tarball. Do not repack or modify
the tarball after signing.

A maintainer with a valid npm session can attach that bundle when publishing.
npm 11.21.3 rejects `--no-provenance` together with `--provenance-file`, while
the tarball's `publishConfig.provenance` otherwise selects automatic signing.
Use the [Lantern helper](tools/npm-with-provenance-file.mjs) from the source
checkout. It runs the installed npm CLI and makes the explicit bundle take
precedence for this invocation. npm still handles authentication and verifies
the bundle against the tarball. Neither file nor npm's installed files change.
Do not set a separate npm `provenance` flag or config for this invocation.

```sh
# Run from: /path/to/lantern-release-artifact
node /path/to/ketjs/packages/lantern/tools/npm-with-provenance-file.mjs "$(npm root -g)" \
  publish ./faifoapp-lantern-1.0.0-rc.6.tgz \
  --access public --tag next --provenance-file ./npm-provenance.json
```

This workflow does not create or move Git tags or release any framework packages.
