# Lantern: public API reference package

Design rules live only in [Faifo Design](https://github.com/ketvietlab/faifo-design/blob/develop/skills/faifo-design/SKILL.md).

- This public MIT package is prepared for publication as `@ketvietlab/lantern`. Its `lantern` and `ketspec` commands share the same CLI. The product name shown in the UI is **Lantern** (`spec.brand`); the package name appears only in code, commands and documentation.
- Runtime dependencies are `faifo-design` and `@faifoapp/ketjs-view`. Pin the same renderer version as the design system so server rendering and the browser bundle each resolve one renderer. Compose public design-system components. Add missing capabilities, specimens, and tests to the design system. `src/styles.css` styles only the document around the root.
- Views (`views.tsx`, `page.ts`) are render-pure and shared by the server and the browser. DOM, history, focus, network calls and secrets belong to `client.ts`.
- Credentials never leave memory: not in the URL, storage, logs or the curl preview.
- User-facing copy uses the `spec.` catalog in `src/messages.ts`, with every key in English and Vietnamese.
- Run `npm ci`, `npm test`, and `npm pack` from this package. The package-local build bundles `src/browser.ts` into `dist/browser/ketspec.mjs`. Run `npm run test:pack` to install a fresh tarball and exercise both CLI names with the synthetic OpenAPI fixture under `test/fixtures/`.
- Keep this package out of the framework workspaces, coordinated version and release tooling, and version-audit inventory. See [PROVENANCE.md](PROVENANCE.md) for the import boundary.
