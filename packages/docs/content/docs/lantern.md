---
title: Lantern API reference
description: Turn an OpenAPI document into a readable API reference with a request console, as a static site or inside a ketjs server.
group: API and tooling
order: 3
---

Lantern renders an OpenAPI 3.0 or 3.1 document as an API reference that people can read and try in the browser. It works with the documents ketjs generates and with any other OpenAPI 3 description. Its source is in [`packages/lantern`](https://github.com/faifoapp/ketjs/tree/master/packages/lantern) in the ketjs repository.

<img src="/lantern/overview.webp" alt="Lantern showing a Bookshop API: the header with an OpenAPI URL field, language menu, theme button and Sign in, then the Authentication panel and the operations grouped under Books." width="1920" height="1400" loading="lazy">

Lantern is published as `@faifoapp/lantern` and shares the ketjs version from the first release after 1.1.0-rc.4. Until that release, npm's `next` channel has Lantern 1.0.0-rc.6, which was numbered separately. It replaces Spec (`@ketvietlab/ketspec`), which earlier versions of these docs described.

## Build a static reference

Export the OpenAPI document, then pass it to Lantern. In a project created by `ket new`:

```bash
# Run from: notes
npm run openapi
npx -y @faifoapp/lantern@next build openapi/notes.json --out .ket/api-docs --lang en --theme light
```

This does not add Lantern to the project, and needs neither a running API nor a database. For a document from another framework, pass its JSON file instead.

Deploy the whole output directory to any static host, at `/` or under a path such as `/reference/`. `index.html` contains the document and its overview is readable before JavaScript runs; `assets/` holds the script, styles and logos. The selected operation, group and search stay in the query string, so links can be shared without rewrite rules.

`--lang` accepts `en`, `vi`, `ja`, `zh-CN` and `es`. `--theme` accepts `light` or `dark`; without it, Lantern follows the reader's system theme. Readers can change both in the header.

<img src="/lantern/dark-vietnamese.webp" alt="The same Bookshop API reference in the dark theme with Vietnamese interface text." width="1920" height="1400" loading="lazy">

Lantern translates its own interface. Titles and descriptions from your document stay as you wrote them.

## Use Lantern in a new project

`ket new` in ketjs {{VERSION}} still installs the older `@ketvietlab/ketspec` package for `npm run api:docs`. To use Lantern for that command, replace the package:

```bash
# Run from: notes
npm uninstall @ketvietlab/ketspec
npm pkg delete 'overrides.@ketvietlab/ketspec'
npm pkg set 'overrides.@faifoapp/lantern.@faifoapp/ketjs=$@faifoapp/ketjs'
npm pkg set 'overrides.@faifoapp/lantern.@faifoapp/ketjs-view=$@faifoapp/ketjs-view'
npm install --save-exact @faifoapp/lantern@next
npm run api:docs
```

The `api:docs` script needs no change because Lantern also provides the `ketspec` command. Do not install both packages in one project.

:::note[Why the overrides are needed]
They are for Lantern 1.0.0-rc.6 only. It asks for `@faifoapp/ketjs` `^1.0.0-rc.4`, which npm does not match to a 1.1.0 release candidate, so the install stops with `ERESOLVE`. Without the second override, npm installs several copies of `ketjs-view` and parts of the page render as placeholder text instead of content. Later versions match the ketjs version and carry their own renderer. Delete both overrides when you move to one, and install the same version as `@faifoapp/ketjs`.
:::

## Serve it from a ketjs application

`lanternRoutes()` adds the reference page and its six assets to a module. Install Lantern with the overrides above, then declare the module:

```ts
// File: modules/reference.ts
import { readFileSync } from 'node:fs'
import { defineModule } from '@faifoapp/ketjs'
import { lanternRoutes } from '@faifoapp/lantern/ketjs'

const document = JSON.parse(readFileSync('openapi/notes.json', 'utf8'))

export default defineModule({
  name: 'reference',
  routes: lanternRoutes({
    path: '/reference',
    document,
    tryIt: 'same-origin',
    anonymous: true,
  }),
})
```

Add the module to the deployment's `modules` in `ket.workspace.ts`, run `npm run openapi`, start the server and open `/reference`.

The routes are protected by default and return `401` to guests. `anonymous: true` lets anyone read the reference and the embedded OpenAPI document; leave it out when they should stay private. It does not change who can call the API.

| Option | What it does |
| --- | --- |
| `enabled: false` | Adds no routes. Set it from your own environment to keep the reference out of production. |
| `tryIt: 'same-origin'` | Sends console requests to the parent of the reference path instead of the document's `servers`. |
| `locale` | Sets the interface language, as a tag or a function of the request. |
| `basePath` | Supplies a prefix that your proxy removes before ketjs sees the request. |
| `renderPage` | Wraps the page in your own HTML shell. |

For servers without ketjs, `renderSpecPage()` from `@faifoapp/lantern` returns the HTML page. The [package README](https://github.com/faifoapp/ketjs/blob/master/packages/lantern/README.md) covers its options and asset URLs.

## Read an operation

Open an endpoint to see its details in place. Lantern shows its authentication, idempotency and ketjs permission, then its parameters, request body and responses. Nested schemas appear as a tree with types, required fields and constraints.

<img src="/lantern/operation.webp" alt="The Place an order operation expanded, with its operation ID, bearer authentication, idempotency, permission, header parameter and a request schema drawn as a tree." width="1920" height="1400" loading="lazy">

Search matches the method, path, operation ID, summary and permission. Unresolved references, duplicate operation IDs and malformed operations are listed on the overview.

**Explore** in the header opens another OpenAPI JSON URL in the browser. That host must allow cross-origin requests.

## Try a request

Choose **Try it out** in an operation, fill in its fields and send the request. The console shows the matching `curl` command, then the status, duration, headers and body of the response.

<img src="/lantern/console.webp" alt="The request console with a server and book ID filled in, the generated curl command, and a 200 OK response with a JSON body." width="1920" height="1400" loading="lazy">

- **Credentials:** **Sign in** accepts the bearer, basic or API key schemes in the document. Credentials stay in memory and are hidden in the `curl` command.
- **Changes to data:** Lantern warns before it sends a mutating request. It generates an `Idempotency-Key` when the operation declares one.
- **Invalid input:** missing values, invalid JSON and malformed headers are reported on their fields before anything is sent.
- **Timeouts:** a request stops after 30 seconds. A cancelled or timed-out change may already have reached the server.

Requests go directly from the reader's browser to the API. If the reference has a different origin, the API must allow that origin through CORS. The API still decides whether each request is authorized.

## Next steps

- [Declare HTTP contracts and generate OpenAPI](/docs/openapi/).
- [Use the OpenAPI export command](/docs/cli-config/).
