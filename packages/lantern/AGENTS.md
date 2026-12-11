# Lantern: public API reference package

Design rules live only in [Faifo Design](https://github.com/ketvietlab/faifo-design/blob/develop/skills/faifo-design/SKILL.md).

- This public MIT package is prepared for publication as `@faifoapp/lantern`. Its `lantern` and `ketspec` commands share the same CLI. The product name shown in the UI is **Lantern** (`spec.brand`); the package name appears only in code, commands and documentation.
- Runtime dependencies are `faifo-design` and `@faifoapp/ketjs-view`. Pin the same renderer version as the design system so server rendering and the browser bundle each resolve one renderer. Compose public design-system components. Add missing capabilities, specimens, and tests to the design system. `src/styles.css` styles only Lantern-owned document and reference markup.
- The KetJS server is an optional peer for `@faifoapp/lantern/ketjs` only. Keep it out of the root, browser, and CLI entry points. Use published KetJS APIs and declare adapter routes through the module auth contract.
- Views (`views.tsx`, `page.ts`) are render-pure and shared by the server and the browser. DOM, history, focus, network calls and secrets belong to `client.ts`.
- Credentials never leave memory: not in the URL, storage, logs or the curl preview.
- User-facing copy uses the `spec.` catalogs in `src/messages.ts`. Keep new presentation-only labels in the private catalog so existing `MessageKey` and custom translators remain compatible.
- Run `npm ci`, `npm test`, and `npm pack` from this package. The package-local build bundles `src/browser.ts` into `dist/browser/ketspec.mjs`. Run `npm run test:pack` to exercise the installed adapter over HTTP with the synthetic OpenAPI fixture under `test/fixtures/` and both CLI names in a separate project without the KetJS server.
- Keep this package out of the framework workspaces, coordinated version and release tooling, and version-audit inventory. See [PROVENANCE.md](PROVENANCE.md) for the import boundary.
