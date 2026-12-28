---
title: Support policy
description: Understand ketjs 1.x compatibility, deprecations, supported runtimes and vulnerability reporting.
group: Project evolution
order: 9
---

## Versioning from 1.0

ketjs releases its framework packages together. From 1.0, stable public API and behavior contracts
follow [Semantic Versioning 2.0.0](https://semver.org/), with the Node.js security-floor exception
below.

- **Patch releases** fix bugs and security issues while maintaining compatibility.
- **Minor releases** add backward-compatible functionality and may mark public contracts as deprecated.
  Each deprecation is documented with a migration path. It stays usable for at least one minor release
  before removal.
- **Major releases** may remove deprecated contracts and make other breaking changes. The
  [upgrade guide](/docs/upgrading/) records what applications need to change.

The [public API compatibility guide](/docs/api/#compatibility-policy) describes the contracts covered,
including documented behavior and persisted identifiers, and the policy for `@experimental` exports.
During 0.x development, minor releases may make breaking changes and patch releases preserve
compatibility. See [Upgrading ketjs](/docs/upgrading/) before changing a pinned version.

## Supported runtimes

| Runtime or platform | Support |
| --- | --- |
| Node.js 24 and 26 | Both majors run the framework suite in the Linux verification gate. See the [installation requirements](/docs/quick-start/#requirements) for the current minimum versions. |
| Linux | Supported for development and production. The verification gate runs the full framework suite on Linux against live PostgreSQL. |
| macOS | Supported for development. The verification gate runs the development CLI and native SQLite smoke tests. |
| Windows | Unsupported. |
| PostgreSQL 17, 18 and 19 | Supported by `@faifoapp/ketjs-postgres` and tested against a live server of each major in the Linux gate. Other PostgreSQL majors are outside the support matrix. |
| MySQL 8.4 LTS and 9.7 LTS | Supported by `@faifoapp/ketjs-mysql` with externally applied SQL artifacts. The verification gate runs its adapter, deployment and durable job suites on Linux against a live server of each release. MariaDB and other MySQL releases are outside the support matrix, and the adapter refuses to open them. |

A minor release may raise the minimum Node.js patch version within a supported major to require a
Node.js security fix. Dropping a supported Node.js major requires a ketjs major release. Check
`engines.node` and the [release notes](/docs/release-notes/) when updating your development, CI, and
production runtimes.

The compatibility gate runs on promotion from `integration` to `develop` and release pull requests
into `master`. See [Publishing packages](/docs/releasing/#verification-gates) for gate details.

## Security fixes and disclosure

See the [repository security policy](https://github.com/faifoapp/ketjs/security/policy) for supported
release lines, response expectations, and how to report a vulnerability privately on GitHub.
