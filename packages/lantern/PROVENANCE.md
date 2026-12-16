# Lantern source provenance

Lantern was ported from the public MIT package in [Két Việt PR #2774](https://github.com/ketvietlab/ketviet/pull/2774),
head `56b0f283b19039146d8df2faf84d716e1de26f61`, under `faifosuite/packages/ketspec/`.
The PR was open and unmerged at import. This is a file import, not a merge of its history.

- Ported the MIT license, package manifest, documentation, and `src/`: model and schema readers,
  request and media handling, locale catalogs, server and shared views, browser entry and client
  runtime, CLI, document stylesheet, and three Lantern SVG assets.
- Adapted the two focused MIT tests from `faifosuite/test/ketspec-{model,page}.test.ts` to local
  synthetic fixtures. The original KetSuite contract files and the monorepo browser runner are not included.
- Replaced the monorepo build dependency with a package-local build, TypeScript configuration,
  and lockfile. The destination package is `@faifoapp/lantern`, and the runtime resolves the
  published `@faifoapp/ketjs-view` used by Faifo Design.

No Két Việt monorepo lockfile, deploy configuration, release workflow, credentials, private data,
customer or staff OpenAPI documents, or unrelated Git history is part of the import. The source PR
and its worktree are unchanged. The port itself published and deployed nothing. Lantern had its
own version up to 1.0.0-rc.6 and has shared the KetJS framework version since.
