#!/usr/bin/env node
// The CLI is deliberately thin: everything it prints is read off the manifest,
// so there is no second source of truth about what a deployment contains.

import { writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { serveSourceDev } from './dev.ts'
import { delimiter, dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { composeWorkspace, explainWorkspace } from './kernel/workspace.ts'
import type { DeploymentSpec, Workspace, WorkspaceDeclaration } from './kernel/workspace.ts'
import { resolveWorkspace } from './kernel/modules.ts'
import type { ResolvedModuleInfo } from './kernel/modules.ts'
import { diffManifests, formatDiff } from './kernel/diff.ts'
import { generateDts } from './codegen/dts.ts'
import { httpOpenApiDocument } from './kernel/openapi.ts'
import type { HttpOpenApiOptions } from './kernel/openapi.ts'
import { agentDescriptor } from './agent/capabilities.ts'
import {
  reachOf,
  functionsOf,
  formatReach,
  formatInventory,
  grantsOfRole,
  permissionInventory,
} from './agent/permissions.ts'
import { classificationInventory, formatClassification } from './kernel/classification.ts'
import { readConfig, sqliteStore } from './server/config.ts'
import { schemaFromManifest, planMigration, renderSql } from './data/migrate.ts'
import { migrateFleet, formatFleet, verifyPhysicalSchema } from './data/fleet.ts'
import type { PhysicalSchemaVerification } from './data/fleet.ts'
import { createAdapterPool } from './data/pool.ts'
import { inspectSqliteFile, sqliteAdapter } from './data/sqlite.ts'
import { generateMigrationArtifact } from './data/migration-artifacts.ts'
import {
  applyMigrationArtifacts,
  baselineMigrationArtifacts,
  migrationArtifactStatus,
} from './data/migration-runner.ts'
import { deploymentArtifactChain, deploymentModelPreparation } from './server/model-migrations.ts'
import { bootDeployment, bootDeploymentFromSpec, serveBootedDeployment } from './server/boot.ts'
import { bootRuntime } from './server/runtime.ts'
import { callFn } from './server/fn.ts'
import { bootWorker, bootWorkerFromSpec, serveBootedWorker } from './server/worker.ts'
import { createDevelopmentCloser } from './server/development.ts'
import { createQueue } from './server/queue.ts'
import { scaffold } from './scaffold/index.ts'
import { KetError } from './kernel/errors.ts'
import { CookieJar, createTestDeployment, TestClient, TestHttpError } from './testing.ts'
import type { Adapter, Manifest } from './types.ts'
import { isDeepStrictEqual } from 'node:util'

const [, , cmd = 'help', ...rest] = process.argv
const flag = (name: string) => rest.includes(`--${name}`)
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`)
  if (i >= 0) return rest[i + 1]
  const inline = rest.find((item) => item.startsWith(`--${name}=`))
  return inline?.slice(name.length + 3)
}
const opts = (name: string): string[] => {
  const out: string[] = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === `--${name}` && rest[i + 1] !== undefined) out.push(rest[++i] as string)
    else if (rest[i]?.startsWith(`--${name}=`)) out.push((rest[i] as string).slice(name.length + 3))
  }
  return out
}

const positionals = (valueOptions: readonly string[]): string[] => {
  const values = new Set(valueOptions)
  const end = rest.indexOf('--')
  const args = end < 0 ? rest : rest.slice(0, end)
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const item = args[i] as string
    if (!item.startsWith('--')) {
      out.push(item)
      continue
    }
    const name = item.slice(2).split('=')[0] as string
    if (!item.includes('=') && values.has(name)) i++
  }
  return out
}

const WORKSPACE_OPTIONS = ['workspace', 'module-path', 'deployment'] as const
const RUNTIME_OPTIONS = [...WORKSPACE_OPTIONS, 'port'] as const

/**
 * Every option a command reads: `values` take an argument, `flags` do not.
 *
 * A misspelt option that is ignored is worse than one that fails, because the
 * command then does the thing the option was there to prevent. `new` is absent
 * from the check because its bare `--auth` needs its own parser.
 */
const COMMANDS: Record<string, { values?: readonly string[]; flags?: readonly string[] }> = {
  new: {},
  check: { values: WORKSPACE_OPTIONS, flags: ['strict'] },
  manifest: { values: WORKSPACE_OPTIONS },
  openapi: { values: [...WORKSPACE_OPTIONS, 'profile', 'options', 'out'] },
  workspace: { values: WORKSPACE_OPTIONS },
  modules: { values: WORKSPACE_OPTIONS },
  types: { values: WORKSPACE_OPTIONS },
  agent: { values: WORKSPACE_OPTIONS },
  permissions: { values: [...WORKSPACE_OPTIONS, 'grant', 'module', 'role'], flags: ['json', 'all'] },
  classification: { values: WORKSPACE_OPTIONS, flags: ['json'] },
  migrate: {
    values: [...WORKSPACE_OPTIONS, 'datastore', 'dialect', 'dir', 'tenant', 'at', 'through'],
    flags: ['all', 'allow-destructive', 'dry-run', 'manual'],
  },
  schema: { values: [...WORKSPACE_OPTIONS, 'tenant'], flags: ['all'] },
  diff: { values: [...WORKSPACE_OPTIONS, 'against'] },
  snapshot: { values: WORKSPACE_OPTIONS },
  serve: { values: RUNTIME_OPTIONS, flags: ['watch'] },
  worker: { values: WORKSPACE_OPTIONS, flags: ['watch'] },
  // What `ket dev --all` runs under its watcher.
  all: { values: RUNTIME_OPTIONS },
  dev: { values: RUNTIME_OPTIONS, flags: ['all', 'source', 'watch'] },
  call: {
    values: [
      ...WORKSPACE_OPTIONS,
      'against',
      'input',
      'company',
      'companies',
      'branches',
      'tenant',
      'tenant-header',
      'locale',
      'cookie',
      'cookie-file',
      'login',
      'login-path',
      'idempotency-key',
      'header',
    ],
    flags: ['dry-run', 'isolated', 'no-migrate', 'verbose', 'value', 'compact'],
  },
  provision: { values: [...WORKSPACE_OPTIONS, 'input', 'tenant'] },
  test: {
    values: ['test-name-pattern', 'test-concurrency', 'reporter', 'out-dir'],
    flags: ['watch', 'coverage', 'test-only'],
  },
  jobs: { values: [...WORKSPACE_OPTIONS, 'tenant', 'state', 'limit', 'queue'] },
}

/** The operands of the running command, such as `prune` in `ket jobs --tenant acme prune`. */
const operands = (): string[] => positionals(COMMANDS[cmd]?.values ?? [])

/** Answers --help, then refuses what the command does not read, before anything runs. */
const checkOptions = (): void => {
  const { values = [], flags = [] } = COMMANDS[cmd] ?? {}
  const problems: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i] as string
    if (item === '--') {
      // What follows is Node's for `test` and a name for `new`. Elsewhere it means
      // nothing, and some package managers pass it through in front of real options.
      if (cmd === 'test' || cmd === 'new') break
      continue
    }
    if (item === '--help' || item === '-h') {
      console.log(HELP)
      process.exit(0)
    }
    if (cmd === 'new' || item === '-' || !item.startsWith('-')) continue
    const inline = item.includes('=')
    const name = item.startsWith('--') ? (item.slice(2).split('=')[0] as string) : ''
    if (values.includes(name)) {
      if (inline) continue
      const next = rest[i + 1]
      if (next === undefined || next.startsWith('--')) problems.push(`--${name} requires a value`)
      else i++
    } else if (!flags.includes(name)) problems.push(`unknown option "${item}"`)
    else if (inline) problems.push(`--${name} takes no value`)
  }
  if (problems.length) throw new Error(`ket ${cmd}: ${problems.join('; ')} (see ket ${cmd} --help)`)
}

const CANDIDATES = [
  'dist/ket.workspace.js',
  '.build/ket.workspace.js',
  'ket.workspace.js',
  'workspace.js',
  'examples/workspace.js',
]

/** Where deployments are declared. Named explicitly, or the first conventional path. */
const workspacePath = () => {
  const given = opt('workspace')
  if (given) {
    if (/\.[cm]?tsx?$/.test(given) && process.env.KET_DEV_SOURCE !== '1') {
      throw new Error(
        `refusing to execute source workspace "${given}" — build it and pass the emitted .js artifact`,
      )
    }
    return given
  }
  const found = CANDIDATES.find((p) => existsSync(p))
  if (!found)
    throw new Error(`no workspace file found (looked for ${CANDIDATES.join(', ')}); pass --workspace FILE`)
  return found
}

const loadWorkspace = async () => {
  const configuredPath = workspacePath()
  const absolutePath = resolve(configuredPath)
  const mod = (await import(pathToFileURL(absolutePath).href)) as {
    default?: WorkspaceDeclaration
    deployments?: WorkspaceDeclaration['deployments']
    modulePaths?: WorkspaceDeclaration['modulePaths']
  }
  const declaration =
    mod.default && typeof mod.default === 'object' && Array.isArray(mod.default.deployments)
      ? mod.default
      : { deployments: mod.deployments, modulePaths: mod.modulePaths }
  if (!Array.isArray(declaration.deployments))
    throw new Error(
      `${configuredPath} must default-export defineWorkspace(...) or export \`deployments\`, an array of defineDeployment(...)`,
    )
  const fromEnv = (process.env.KET_MODULE_PATH ?? '')
    .split(delimiter)
    .map((path) => path.trim())
    .filter(Boolean)
  const resolved = await resolveWorkspace(declaration as WorkspaceDeclaration, {
    baseUrl: pathToFileURL(absolutePath),
    extraModulePaths: [...fromEnv, ...opts('module-path')],
    allowSource: process.env.KET_DEV_SOURCE === '1',
  })
  return {
    ws: composeWorkspace(resolved.deployments),
    deployments: resolved.deployments,
    resolved,
  }
}

const formatModules = (paths: readonly string[], modules: readonly ResolvedModuleInfo[]): string => {
  const lines = ['module paths:']
  for (const path of paths) lines.push(`  ${path}`)
  if (!paths.length) lines.push('  (none)')
  lines.push('modules:')
  for (const module of modules) {
    lines.push(
      `  ${module.name.padEnd(24)} ${module.version.padEnd(10)} ${module.kind.padEnd(6)} deployments=${module.deployments.join(',')}  ${module.source}`,
    )
  }
  if (!modules.length) lines.push('  (none)')
  return lines.join('\n')
}

/** The DeploymentSpec, not the composed manifest — serving needs the authored runtime settings. */
const pickSpec = (specs: DeploymentSpec[]): DeploymentSpec => {
  const name = opt('deployment')
  if (!name) {
    const servable = specs.filter((s) => s.serve)
    const one = servable[0] ?? specs[0]
    if (!one) throw new Error('the workspace declares no deployments')
    return one
  }
  const found = specs.find((s) => s.name === name)
  if (!found) throw new Error(`unknown deployment "${name}" (have: ${specs.map((s) => s.name).join(', ')})`)
  return found
}

const pickFleetSpec = (specs: DeploymentSpec[]): DeploymentSpec => {
  if (opt('deployment')) return pickSpec(specs)
  const fleets = specs.filter((spec) => spec.serve?.tenants)
  if (!fleets.length) throw new Error('the workspace declares no tenant-fleet deployment')
  if (fleets.length > 1)
    throw new Error(
      `the workspace declares multiple tenant-fleet deployments (${fleets.map((spec) => spec.name).join(', ')}); pass --deployment NAME`,
    )
  return fleets[0] as DeploymentSpec
}

const migrateAction = () => operands()[0]

async function migrateCommitted(action: string, ws: Workspace, specs: DeploymentSpec[]) {
  // A missing option value must not silently turn a scoped apply into a full apply.
  if (operands().length !== 1) throw new Error('expected one migrate action')
  for (const name of COMMANDS['migrate']?.values ?? []) {
    const given = opts(name)
    if (given.some((value) => !value) || (given.length > 1 && name !== 'module-path'))
      throw new Error(`--${name} requires one explicit value`)
  }
  const allowDestructive = flag('allow-destructive')
  const dryRun = flag('dry-run')
  const all = flag('all')
  const tenant = opt('tenant')
  if (all && tenant) throw new Error('pass either --tenant KEY or --all, not both')
  if (action === 'generate') {
    // Generate owns no real datastore. The workspace union and the files on disk are its inputs.
    const datastore = opt('datastore')
    const dialect = opt('dialect')
    const directory = opt('dir')
    if (
      !datastore ||
      !directory ||
      (dialect !== 'sqlite' && dialect !== 'postgres' && dialect !== 'mysql') ||
      all ||
      tenant ||
      opt('deployment') ||
      opt('through') ||
      opt('at')
    )
      throw new Error(
        'usage: ket migrate generate --datastore KEY --dialect sqlite|postgres|mysql --dir DIRECTORY [--dry-run]',
      )
    const slot = Object.hasOwn(ws.datastores, datastore) ? ws.datastores[datastore] : undefined
    if (!slot) throw new Error(`unknown logical datastore "${datastore}"`)
    const deployments = Object.fromEntries(
      slot.deployments.map((name) => [name, schemaFromManifest(ws.deployments[name]!)]),
    )
    const artifact = generateMigrationArtifact(
      { dialect, directory },
      datastore,
      { schema: slot.schema, deployments },
      {
        allowDestructive,
        dryRun,
        manual: flag('manual'),
      },
    )
    if (!artifact) console.log(`No schema or ownership changes for ${datastore}`)
    else {
      console.log(
        `${dryRun ? 'Would write' : 'Wrote'} ${artifact.path} (${artifact.artifact.metadata.kind}, ${artifact.artifact.statements.length} SQL statements)`,
      )
      if (dryRun && artifact.sql) console.log(artifact.sql)
    }
    return
  }

  if (!['apply', 'status', 'baseline'].includes(action)) throw new Error(`unknown migrate action "${action}"`)
  if (opt('dir') || opt('datastore') || opt('dialect') || flag('manual'))
    throw new Error(`migrate ${action} uses the selected deployment's migration configuration`)
  if (action !== 'apply' && opt('through')) throw new Error('--through is only for migrate apply')
  if (action !== 'baseline' && opt('at')) throw new Error('--at is only for migrate baseline')
  const baseline = opt('at')
  if (action === 'baseline' && (!baseline || dryRun))
    throw new Error(
      'usage: ket migrate baseline --at REVIEWED_INITIAL_ID [--deployment NAME] [--tenant KEY | --all]',
    )
  const runtimes = specs.filter((spec) => spec.serve || spec.worker)
  if (!all && !opt('deployment') && runtimes.length > 1)
    throw new Error('multiple deployments have stores; pass --deployment NAME')
  const spec = all ? pickFleetSpec(specs) : pickSpec(opt('deployment') || !runtimes.length ? specs : runtimes)
  // Worker-only deployments use the same default SQLite store as HTTP.
  const serve = spec.serve ?? {}
  const chain = deploymentArtifactChain(spec, ws.deployments[spec.name]!)
  // Apply the complete logical datastore, even when opened through just one of its deployments.
  const slot = ws.datastores[spec.datastore ?? 'main']!
  const desired = {
    schema: slot.schema,
    deployments: Object.fromEntries(
      slot.deployments.map((name) => [name, schemaFromManifest(ws.deployments[name]!)]),
    ),
  }
  if (!isDeepStrictEqual(chain.at(-1)!.metadata.target, desired))
    throw new Error(
      'the committed artifact tip does not cover the workspace datastore union; run ket migrate generate',
    )
  const tenants = serve.tenants
  if (tenants && !all && !tenant) throw new Error('pass --tenant KEY or --all to select a tenant datastore')
  if (!tenants && (all || tenant)) throw new Error(`deployment "${spec.name}" serves a single datastore`)
  const through = opt('through')
  if (through && !chain.some(({ metadata }) => metadata.id === through))
    throw new Error(`unknown --through artifact ${through}`)
  const inspect = action === 'status' || dryRun
  const config = readConfig(process.env, { sqliteFile: `.ket/${spec.name}.db`, ...serve.defaults })
  const work = async (adapter: Adapter): Promise<string> => {
    if (inspect) {
      // Status and apply --dry-run stop here. Neither writes a marker nor runs model SQL.
      const state = await migrationArtifactStatus(adapter, chain)
      const last = state.history.at(-1)
      const pending = through ? state.pending.slice(0, state.pending.indexOf(through) + 1) : state.pending
      if (state.phase === 'external')
        return `MySQL catalog ${state.verified ? 'matches ' + state.verified : 'is empty'}; ${pending.length} pending${pending.length ? `, next ${pending[0]}` : ''} (no history written)`
      return state.phase === 'legacy'
        ? 'legacy marker present; review baseline eligibility with ket migrate baseline --at ID'
        : `${last ? `${last.id} (${last.outcome})` : 'no applied history'}; ${pending.length} pending${pending.length ? `, next ${pending[0]}` : ''}`
    }
    // Baseline proves the reviewed initial schema already exists. Apply executes pending stored SQL.
    const result =
      action === 'baseline'
        ? await baselineMigrationArtifacts(adapter, chain, baseline!)
        : await applyMigrationArtifacts(adapter, chain, { allowDestructive, ...(through ? { through } : {}) })
    return result.length
      ? result.map(({ id, outcome }) => `${outcome} ${id}`).join('; ')
      : 'already up to date for the requested transition'
  }
  const keys = tenants ? await tenants.list() : []
  if (tenant && !keys.includes(tenant))
    throw new Error(`unknown tenant "${tenant}" for deployment "${spec.name}"`)
  for (const key of all ? [...new Set(keys)].sort() : [tenant ?? '']) {
    // Lease one real datastore at a time. A tenant failure does not roll back another tenant.
    try {
      const builtIn = !tenants && !serve.openStore
      const file = config.sqliteFile
      if (builtIn && !config.databaseUrl && chain[0]!.metadata.dialect !== 'sqlite')
        throw new Error('history dialect does not match the SQLite store')
      if (builtIn && !config.databaseUrl && (file === ':memory:' || !existsSync(file))) {
        if (inspect) {
          // Report an absent SQLite datastore without opening SQLite or creating its directory.
          const pending = through
            ? chain.findIndex(({ metadata }) => metadata.id === through) + 1
            : chain.length
          console.log(`ok    ${spec.name}: no database file; ${pending} pending`)
          continue
        }
        if (action === 'baseline' || file === ':memory:')
          throw new Error('an existing persistent SQLite database is required')
        mkdirSync(dirname(file), { recursive: true })
      }
      let report: string
      if (inspect && builtIn && !serve.openReadStore && !config.databaseUrl) {
        // A checkpointed SQLite read avoids creating WAL bookkeeping files.
        report = await inspectSqliteFile(file, work)
      } else {
        let adapter: Adapter
        if (tenants) {
          // Custom stores must supply a non-creating reader for inspection.
          if (inspect && !tenants.openRead)
            throw new Error('configure serve.tenants.openRead for read-only migration inspection')
          if ((inspect || action === 'baseline') && tenants.exists && !(await tenants.exists(key, config)))
            throw new Error('datastore does not exist')
          adapter = await (inspect ? tenants.openRead! : tenants.open)(key, config)
        } else if (inspect) {
          if (!serve.openReadStore)
            throw new Error('configure serve.openReadStore for read-only migration inspection')
          adapter = await serve.openReadStore(config)
        } else adapter = await (serve.openStore ?? sqliteStore)(config)
        try {
          if (tenants) await adapter.open()
          report = await work(adapter)
        } finally {
          await adapter.close()
        }
      }
      console.log(`ok    ${key || spec.name}: ${report}`)
    } catch (error) {
      console.error(`FAIL  ${key || spec.name}: ${(error as Error).message}`)
      process.exitCode = 1
    }
  }
}

const pickDeployment = (ws: { deployments: Record<string, Manifest> }): [string, Manifest] => {
  const name = opt('deployment') ?? (Object.keys(ws.deployments)[0] as string)
  const m = ws.deployments[name]
  if (!m) throw new Error(`unknown deployment "${name}" (have: ${Object.keys(ws.deployments).join(', ')})`)
  return [name, m]
}

const HELP = `ket — zero-dependency fullstack framework

  ket check                 compose every deployment and report contract violations
    --strict                exit non-zero on token conflict warnings too
  ket manifest [--deployment X]    print the composed manifest
  ket openapi [--deployment X]     print the deployment's OpenAPI 3.1 document
    --profile NAME          contract profile (default: deployment name)
    --options FILE          JSON HttpOpenApiOptions metadata and security definitions
    --out FILE              write the document instead of printing JSON
  ket workspace             show deployments, datastores and shared modules
  ket modules               show resolved modules and their source paths
  ket types [--deployment X]       generate .ket/types.<deployment>.d.ts from the manifest
  ket agent [--deployment X]       print the agent capability descriptor
  ket classification        which fields hold personal data, and which never leave
    --json                  machine-readable report
  ket permissions           every function that exists to be granted
    --grant a,b,c           …or what a role granted exactly these can reach
    --module NAME           …or what granting one module's whole surface reaches
    --role NAME             …or what a role in the database actually grants
    --json                  machine-readable module/function inventory
    --all                   with --json, inventory every deployment
  ket migrate [--deployment X]     plan migrations (add --allow-destructive to permit data loss)
    --all                   …or apply them to every tenant database (add --dry-run)
  ket migrate generate --datastore KEY --dialect sqlite|postgres|mysql --dir DIRECTORY
    --manual                write the file for a change that needs hand-written SQL or a backfill
    --dry-run               print the SQL without writing the file
  ket migrate apply|status --deployment NAME [--tenant KEY | --all]
    --through ID            with apply, stop after this artifact; --dry-run only inspects
  ket migrate baseline --deployment NAME --at INITIAL_ID [--tenant KEY | --all]
  ket schema verify [--deployment X]  compare the physical database, migration marker, and manifest
    --tenant KEY            select one tenant database; --all verifies the complete tenant fleet
  ket diff --against FILE   compare the current manifest with a stored one
  ket snapshot [--deployment X]    write .ket/manifest.<deployment>.json for a later diff

  ket serve [--deployment X] [--watch]
                                  boot and serve the deployment; watch emitted artifacts when requested
  ket worker [--deployment X] [--watch]
                                  run declared queues and watch emitted artifacts when requested
  ket call FUNCTION         exercise a function through its real HTTP endpoint
    --against URL           call an already-running development server
    --input JSON|@FILE|-    function input (default: {})
    --company ID            request company; also --companies and --branches
    --tenant KEY            conventional x-tenant header (or use --header)
    --cookie-file FILE      load and update an isolated JSON cookie jar
    --login JSON|@FILE      POST credentials before the call (default: /login)
    --login-path PATH       override the application's login route
    --dry-run               report declared writes without applying them
    --idempotency-key KEY   exercise idempotent retry handling
    --isolated              boot a temporary deployment/database for this call
    --no-migrate            skip migrations when booting a local deployment; --verbose logs it
    --value                 print only the returned value; --compact prints one line
    --locale, --cookie, --tenant-header  further request identity
  ket provision FUNCTION    run a declared one-shot bootstrap function
    --input -               read JSON, including secrets, from stdin only
    --tenant KEY            required when the deployment uses tenant databases
  ket test [FILES...]       run emitted headless tests with Node's test runner
    --watch                 rerun when the selected JavaScript artifacts change
    --test-name-pattern P   select tests by name; --coverage enables coverage
    --test-only, --test-concurrency N, --reporter R  passed to Node; so is everything after --
    --out-dir DIR           where the emitted tests are
  ket jobs list             inspect durable jobs (--tenant is required for tenant deployments)
    --state, --queue, --limit  narrow the list
  ket jobs retry ID         make a retryable/discarded job available now
  ket jobs cancel ID        cancel a pending or executing job
  ket jobs prune            apply the 7/30-day retention policy
  ket dev [--deployment X]         serve compiled output, restarting when an artifact changes
    --source                run a TypeScript workspace and rebuild affected browser islands
    --all                   run HTTP and worker together under this one watcher
  ket new NAME [--dir D] [--auth session|none]  scaffold a deployment that runs

Options: --workspace FILE (default: the first of ${CANDIDATES.join(', ')})
         --module-path DIR (repeatable; KET_MODULE_PATH uses the platform path separator)
         --deployment NAME; --port N for serve and dev; --header "Name: value" (repeatable) for call
         --help on any command prints this text. An option a command does not know is refused.
`

/**
 * Node owns the process restart while the project owns compilation. Keeping
 * those responsibilities separate lets `npm run build:watch` replace emitted
 * artifacts atomically without handing TypeScript source files to Node.
 */
const watchCommand = async (command: string, args: readonly string[]): Promise<never> => {
  const child = spawn(
    process.execPath,
    ['--watch', fileURLToPath(import.meta.url), command, ...args.filter((item) => item !== '--watch')],
    { stdio: 'inherit', env: { ...process.env, KET_DEV: '1' } },
  )
  // A child a signal killed has no code. That is a clean stop only when it was asked for here.
  let stopping = false
  child.on('exit', (code) => process.exit(code ?? (stopping ? 0 : 1)))
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.on(sig, () => {
      stopping = true
      child.kill(sig)
    })
  return new Promise<never>(() => {})
}

const formatSchemaVerification = (datastore: string, report: PhysicalSchemaVerification): string => {
  if (report.ok) return `ok    ${datastore.padEnd(24)} physical schema, marker and manifest agree`

  const lines = [`FAIL  ${datastore.padEnd(24)} schema verification failed`]
  if (!report.applied) lines.push('  marker: missing')
  else if (!report.markerMatchesManifest) lines.push('  marker: differs from the current manifest')

  if (report.applied && report.markerIssues.length) {
    lines.push('  physical vs marker:')
    for (const issue of report.markerIssues) lines.push(`    - ${issue}`)
  }
  const sameIssues =
    report.markerMatchesManifest &&
    report.markerIssues.length === report.manifestIssues.length &&
    report.markerIssues.every((issue, index) => issue === report.manifestIssues[index])
  if (!sameIssues && report.manifestIssues.length) {
    lines.push('  physical vs manifest:')
    for (const issue of report.manifestIssues) lines.push(`    - ${issue}`)
  }
  return lines.join('\n')
}

const collectTests = (path: string): string[] => {
  if (!existsSync(path)) throw new Error(`test path does not exist: ${path}`)
  if (!statSync(path).isDirectory()) return [path]
  const files: string[] = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name)
      if (entry.isDirectory()) visit(child)
      else if (/\.(?:test|spec)\.[cm]?js$/.test(entry.name)) files.push(child)
    }
  }
  visit(path)
  return files.sort()
}

const emittedTestPath = (input: string): string => {
  const source = normalize(input).replace(/^\.\//, '')
  const extension = extname(source)
  if (extension !== '.ts' && extension !== '.tsx') return source
  const emitted = source.slice(0, -extension.length) + '.js'
  const candidates = [...(opt('out-dir') ? [opt('out-dir') as string] : []), '.build', 'dist'].map((dir) =>
    join(dir, emitted),
  )
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found)
    throw new Error(`no emitted test for ${input}; build first (looked for ${candidates.join(', ')})`)
  return found
}

const runTests = async (): Promise<never> => {
  const selected = operands().flatMap((path) => collectTests(emittedTestPath(path)))
  const defaultDir = [opt('out-dir'), '.build/test', 'dist/test'].find((candidate): candidate is string =>
    Boolean(candidate && existsSync(candidate)),
  )
  const defaults = selected.length ? selected : defaultDir ? collectTests(defaultDir) : []
  const nodeArgs = ['--test']
  if (flag('watch')) nodeArgs.push('--watch')
  if (flag('coverage')) nodeArgs.push('--experimental-test-coverage')
  if (flag('test-only')) nodeArgs.push('--test-only')
  for (const [option, nodeOption] of [
    ['test-name-pattern', '--test-name-pattern'],
    ['test-concurrency', '--test-concurrency'],
    ['reporter', '--test-reporter'],
  ] as const) {
    const value = opt(option)
    if (value) nodeArgs.push(`${nodeOption}=${value}`)
  }
  const separator = rest.indexOf('--')
  if (separator >= 0) nodeArgs.push(...rest.slice(separator + 1))
  nodeArgs.push(...defaults)
  const child = spawn(process.execPath, nodeArgs, { stdio: 'inherit', env: process.env })
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)))
  })
  process.exit(code)
}

const callHeaders = (): Headers => {
  const headers = new Headers()
  for (const raw of opts('header')) {
    const separator = raw.indexOf(':')
    if (separator <= 0) throw new Error(`invalid --header "${raw}" (expected "Name: value")`)
    headers.append(raw.slice(0, separator).trim(), raw.slice(separator + 1).trim())
  }
  const cookie = opt('cookie')
  if (cookie) headers.set('cookie', cookie)
  return headers
}

const jsonObject = (value: string | undefined, label: string): Record<string, unknown> => {
  const raw =
    value === undefined
      ? '{}'
      : value === '-'
        ? readFileSync(0, 'utf8')
        : value.startsWith('@')
          ? readFileSync(value.slice(1), 'utf8')
          : value
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`${label} must be a JSON object`)
  return parsed as Record<string, unknown>
}

const callInput = (): Record<string, unknown> => jsonObject(opt('input'), '--input')

/** JSON supplies metadata only; the composed manifest remains the contract source. */
const openApiOptions = (deployment: string): { options: HttpOpenApiOptions; out?: string } => {
  const object = (held: unknown): held is Record<string, unknown> =>
    held !== null && typeof held === 'object' && !Array.isArray(held)
  const value = (name: string) => {
    const given = opt(name)
    if (
      (flag(name) || rest.some((item) => item.startsWith(`--${name}=`))) &&
      (!given?.trim() || given.startsWith('--'))
    )
      throw new Error(`--${name} requires a value`)
    return given
  }
  value('deployment')
  const profile = value('profile')
  const optionsFile = value('options')
  const out = value('out')
  const options = optionsFile ? jsonObject(`@${optionsFile}`, '--options') : {}
  const packageVersion = existsSync('package.json')
    ? jsonObject('@package.json', 'package.json')['version']
    : undefined
  const info =
    options['info'] === undefined
      ? {
          title: `${deployment} API`,
          version: typeof packageVersion === 'string' && packageVersion.trim() ? packageVersion : '0.0.0',
        }
      : options['info']
  if (
    !object(info) ||
    typeof info['title'] !== 'string' ||
    !info['title'].trim() ||
    typeof info['version'] !== 'string' ||
    !info['version'].trim() ||
    (info['description'] !== undefined && typeof info['description'] !== 'string')
  )
    throw new Error(
      '--options info must contain non-empty string title and version, and an optional string description',
    )
  const selectedProfile = profile ?? options['profile'] ?? deployment
  if (typeof selectedProfile !== 'string' || !selectedProfile.trim())
    throw new Error('--options profile must be a non-empty string')
  if (
    options['servers'] !== undefined &&
    (!Array.isArray(options['servers']) ||
      !options['servers'].every((server) => object(server) && typeof server['url'] === 'string'))
  )
    throw new Error('--options servers must be an array of objects with string url values')
  if (
    options['securitySchemes'] !== undefined &&
    (!object(options['securitySchemes']) || !Object.values(options['securitySchemes']).every(object))
  )
    throw new Error('--options securitySchemes must map scheme names to objects')
  if (
    options['security'] !== undefined &&
    (!Array.isArray(options['security']) ||
      !options['security'].every(
        (requirement) =>
          object(requirement) &&
          Object.values(requirement).every(
            (scopes) => Array.isArray(scopes) && scopes.every((scope) => typeof scope === 'string'),
          ),
      ))
  )
    throw new Error('--options security must be an array of scheme-to-scope-list objects')
  return {
    options: { ...options, profile: selectedProfile, info } as HttpOpenApiOptions,
    ...(out === undefined ? {} : { out }),
  }
}

const callWithClient = async (baseUrl: string): Promise<number> => {
  const fnKey = operands()[0]
  if (!fnKey) throw new Error('usage: ket call FUNCTION [--against URL] [--input JSON|@FILE|-]')
  const cookieFile = opt('cookie-file')
  const jar = cookieFile ? await CookieJar.load(cookieFile) : new CookieJar()
  const list = (name: string) =>
    opt(name)
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  const client = new TestClient(baseUrl, {
    jar,
    company: opt('company'),
    companies: list('companies'),
    branches: list('branches'),
    tenant: opt('tenant'),
    tenantHeader: opt('tenant-header'),
    locale: opt('locale'),
    headers: callHeaders(),
  })
  try {
    if (opt('login')) await client.login(jsonObject(opt('login'), '--login'), opt('login-path') ?? '/login')
    const result = await client.call(fnKey, callInput(), {
      dryRun: flag('dry-run'),
      ...(opt('idempotency-key') ? { idempotencyKey: opt('idempotency-key') as string } : {}),
    })
    if (cookieFile) await jar.save(cookieFile)
    const output = flag('value') ? result.value : result
    console.log(JSON.stringify(output, null, flag('compact') ? 0 : 2))
    return 0
  } catch (error) {
    if (cookieFile) await jar.save(cookieFile)
    if (!(error instanceof TestHttpError)) throw error
    console.error(JSON.stringify(error.body, null, 2))
    return 1
  }
}

try {
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(HELP)
    process.exit(0)
  }
  if (!Object.hasOwn(COMMANDS, cmd)) {
    console.error(`unknown command "${cmd}"\n\n${HELP}`)
    process.exit(1)
  }
  checkOptions()

  if (cmd === 'new') {
    const names: string[] = []
    let auth = 'none'
    let directory: string | undefined
    for (let i = 0; i < rest.length; i++) {
      const item = rest[i] as string
      if (item === '--') {
        names.push(...rest.slice(i + 1))
        break
      }
      if (item === '--auth') {
        const next = rest[i + 1]
        auth = next === 'session' || next === 'none' ? (rest[++i] as string) : 'session'
      } else if (item.startsWith('--auth=')) auth = item.slice('--auth='.length)
      else if (item === '--dir' || item.startsWith('--dir=')) {
        directory = item === '--dir' ? rest[++i] : item.slice('--dir='.length)
        if (!directory || directory.startsWith('--')) throw new Error('--dir requires a directory')
      } else if (item.startsWith('-')) throw new Error(`unknown option for ket new: ${item}`)
      else names.push(item)
    }
    if (auth !== 'none' && auth !== 'session') throw new Error('--auth must be "none" or "session"')
    if (names.length !== 1) throw new Error('usage: ket new NAME [--dir DIR] [--auth[=session|none]]')
    const name = names[0] as string
    for (const line of scaffold(name, directory ?? name, { auth })) console.log(line)
    process.exit(0)
  }

  if (cmd === 'test') await runTests()

  // Remote smoke calls need no workspace and do not boot a second deployment.
  if (cmd === 'call' && opt('against')) {
    const against = new URL(opt('against') as string)
    if (against.protocol !== 'http:' && against.protocol !== 'https:')
      throw new Error('--against must be an http(s) URL')
    process.exit(await callWithClient(against.toString()))
  }

  if (cmd === 'dev') {
    const childCommand = flag('all') ? 'all' : 'serve'
    const args = rest.filter((item) => item !== '--all' && item !== '--source')
    if (flag('source')) {
      if (opt('workspace') === undefined) args.push('--workspace', 'ket.workspace.ts')
      await serveSourceDev(new URL(import.meta.url), childCommand, args)
      process.exit(process.exitCode ?? 0)
    }
    await watchCommand(childCommand, args)
  }

  if ((cmd === 'serve' || cmd === 'worker') && flag('watch')) await watchCommand(cmd, rest)

  const { ws, deployments: specs, resolved } = await loadWorkspace()
  // Artifact commands own their output paths. Merely inspecting them must not create .ket.
  if (!(cmd === 'migrate' && (migrateAction() || flag('dry-run'))) && cmd !== 'schema')
    mkdirSync('.ket', { recursive: true })

  if (cmd === 'serve') {
    const spec = pickSpec(specs)
    if (!spec.serve)
      throw new Error(`deployment "${spec.name}" declares no serve block, so there is nothing to run`)
    const port = opt('port')
    const deployment = await bootDeploymentFromSpec(
      spec,
      { env: process.env, ...(port ? { port: Number(port) } : {}) },
      ws.deployments[spec.name],
    )
    await serveBootedDeployment(deployment)
  } else if (cmd === 'worker') {
    const spec = pickSpec(specs)
    const worker = serveBootedWorker(
      await bootWorkerFromSpec(spec, { env: process.env }, ws.deployments[spec.name]),
    )
    console.log(`worker ${worker.workerId} is running (${Object.keys(spec.worker?.queues ?? {}).join(', ')})`)
  } else if (cmd === 'call') {
    const spec = pickSpec(specs)
    if (!spec.serve) throw new Error(`deployment "${spec.name}" declares no serve block`)
    if (flag('isolated')) {
      const testDeployment = await createTestDeployment(spec, { worker: false })
      try {
        process.exitCode = await callWithClient(testDeployment.baseUrl)
      } finally {
        await testDeployment.close()
      }
    } else {
      // A short-lived local server for this one command: it is reached only over
      // loopback, and the --company family of options is the development identity.
      const env = {
        ...process.env,
        HOST: '127.0.0.1',
        KET_DEV: '1',
        ...(flag('no-migrate') ? { KET_MIGRATE: '0' } : {}),
      }
      const deployment = await bootDeployment(spec, {
        env,
        port: 0,
        log: flag('verbose') ? (line) => console.error(line) : () => {},
      })
      try {
        process.exitCode = await callWithClient(`http://127.0.0.1:${deployment.port}`)
      } finally {
        await deployment.close()
      }
    }
  } else if (cmd === 'provision') {
    const fnKey = operands()[0]
    if (!fnKey) throw new Error('usage: ket provision FUNCTION --input - [--tenant KEY]')
    if (opt('input') !== '-')
      throw new Error('ket provision reads input only from stdin; pass --input - so secrets never enter argv')
    const spec = pickSpec(specs)
    if (!spec.serve) throw new Error(`deployment "${spec.name}" declares no serve block`)
    // No socket is opened here, so the records are a command's, not a server's.
    const runtime = await bootRuntime(spec, { env: process.env, role: 'cli' })
    const meta = runtime.manifest.functions[fnKey]
    if (!meta) throw new Error(`unknown function "${fnKey}"`)
    if (!meta.provision || meta.exposure !== 'internal')
      throw new Error(`function "${fnKey}" is not declared internal + provision`)
    const tenant = opt('tenant')
    if (spec.serve.tenants && !tenant)
      throw new Error(`deployment "${spec.name}" has tenant databases; pass --tenant NAME`)
    // Legacy provision still migrates as before. Artifact provision checks readiness only.
    const prepareModels = deploymentModelPreparation(spec, runtime.manifest, true)
    const adapter = spec.serve.tenants
      ? await spec.serve.tenants.open(tenant as string, runtime.config)
      : await (spec.serve.openStore ?? sqliteStore)(runtime.config)
    if (spec.serve.tenants) await adapter.open()
    try {
      await prepareModels(adapter)
      const result = await callFn(fnKey, jsonObject('-', '--input'), {
        adapter,
        manifest: runtime.manifest,
        actor: 'system:provision',
        scope: { company: null, branch: null },
        timezone: runtime.config.defaultTimezone,
      })
      console.log(JSON.stringify(result.value, null, 2))
      if (
        result.value &&
        typeof result.value === 'object' &&
        'ok' in result.value &&
        result.value.ok === false
      )
        process.exitCode = 1
    } finally {
      await adapter.close()
    }
  } else if (cmd === 'all') {
    const spec = pickSpec(specs)
    if (!spec.serve) throw new Error(`deployment "${spec.name}" declares no serve block`)
    if (!spec.worker) throw new Error(`deployment "${spec.name}" declares no worker block`)
    const deployment = await bootDeployment(spec, {
      env: process.env,
      ...(opt('port') ? { port: Number(opt('port')) } : {}),
    })
    const worker = await bootWorker(spec, { env: process.env })
    worker.start()
    console.log(await deployment.banner())
    console.log(`  worker ${worker.workerId} is running in this development process\n`)
    const close = createDevelopmentCloser(deployment, worker)
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.on(signal, () => void close().then(() => process.exit(0)))
    }
    await new Promise(() => {})
  } else if (cmd === 'jobs') {
    const [action, id] = operands()
    const spec = pickSpec(specs)
    const config = readConfig(process.env, {
      sqliteFile: `.ket/${spec.name}.db`,
      ...spec.serve?.defaults,
    })
    const tenant = opt('tenant')
    if (spec.serve?.tenants && !tenant)
      throw new Error(`deployment "${spec.name}" has tenant databases; pass --tenant NAME`)
    const adapter = spec.serve?.tenants
      ? await spec.serve.tenants.open(tenant as string, config)
      : await (spec.serve?.openStore ?? sqliteStore)(config)
    if (spec.serve?.tenants) await adapter.open()
    try {
      const queue = await createQueue(adapter)
      if (action === 'list') {
        const state = opt('state') as import('./server/queue.ts').JobState | undefined
        if (
          state &&
          ![
            'available',
            'scheduled',
            'executing',
            'retryable',
            'completed',
            'discarded',
            'cancelled',
          ].includes(state)
        )
          throw new Error(`unknown job state "${state}"`)
        const limit = opt('limit') === undefined ? undefined : Number(opt('limit'))
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1))
          throw new Error('--limit must be a positive integer')
        const rows = await queue.list({
          ...(state ? { state } : {}),
          ...(opt('queue') ? { queue: opt('queue') as string } : {}),
          ...(limit === undefined ? {} : { limit }),
        })
        console.log(JSON.stringify(rows, null, 2))
      } else if (action === 'retry') {
        if (!id) throw new Error('usage: ket jobs retry ID [--tenant NAME]')
        if (!(await queue.retryNow(id))) throw new Error(`job "${id}" is not retryable or discarded`)
        console.log(`job ${id} is available`)
      } else if (action === 'cancel') {
        if (!id) throw new Error('usage: ket jobs cancel ID [--tenant NAME]')
        if (!(await queue.cancel(id))) throw new Error(`job "${id}" cannot be cancelled`)
        console.log(`job ${id} is cancelled`)
      } else if (action === 'prune') {
        console.log(`pruned ${await queue.prune()} job(s)`)
      } else {
        throw new Error('usage: ket jobs list|retry ID|cancel ID|prune [--tenant NAME]')
      }
    } finally {
      await adapter.close()
    }
  } else if (cmd === 'check') {
    console.log(explainWorkspace(ws))
    const warnings = Object.entries(ws.deployments).flatMap(([name, manifest]) =>
      (manifest.diagnostics ?? []).map((warning) => `  [${warning.code}] ${name}: ${warning.message}`),
    )
    if (!warnings.length) console.log('\nall contracts hold')
    else {
      console.log(`\n${warnings.length} contract warning(s):\n${warnings.join('\n')}`)
      if (flag('strict')) {
        console.log('\n--strict: contract warnings fail the check')
        process.exitCode = 1
      } else console.log('\nno contract errors; pass --strict to fail on the warnings above')
    }
  } else if (cmd === 'workspace') {
    console.log(explainWorkspace(ws))
  } else if (cmd === 'modules') {
    console.log(formatModules(resolved.modulePaths, resolved.modules))
  } else if (cmd === 'manifest') {
    const [, m] = pickDeployment(ws)
    console.log(JSON.stringify(m, null, 2))
  } else if (cmd === 'openapi') {
    const [name, manifest] = pickDeployment(ws)
    const { options, out } = openApiOptions(name)
    const document = `${JSON.stringify(httpOpenApiDocument(manifest, options), null, 2)}\n`
    if (out) {
      mkdirSync(join(out, '..'), { recursive: true })
      writeFileSync(out, document)
      console.log(`wrote ${out}`)
    } else process.stdout.write(document)
  } else if (cmd === 'types') {
    const [name, m] = pickDeployment(ws)
    const out = `.ket/types.${name}.d.ts`
    writeFileSync(out, generateDts(m))
    console.log(`wrote ${out}`)
  } else if (cmd === 'permissions') {
    const module = opt('module')
    const grant = opt('grant')
    const role = opt('role')
    if (flag('json')) {
      if (module || grant || role)
        throw new Error('permissions --json cannot be combined with --module, --grant or --role')
      if (flag('all')) {
        if (opt('deployment'))
          throw new Error('permissions --json accepts either --deployment NAME or --all, not both')
        const deployments = Object.entries(ws.deployments)
          .sort(([left], [right]) => left.localeCompare(right, 'en'))
          .map(([name, manifest]) => ({ name, inventory: permissionInventory(manifest) }))
        console.log(JSON.stringify({ version: 1, deployments }, null, 2))
      } else {
        const [name, manifest] = pickDeployment(ws)
        console.log(JSON.stringify({ name, inventory: permissionInventory(manifest) }, null, 2))
      }
    } else if (flag('all')) {
      throw new Error('permissions --all requires --json')
    } else if (role) {
      const [, m] = pickDeployment(ws)
      // The one form that reads the database: a role is data, and what it grants is
      // a fact about a deployment rather than about the code.
      const spec = pickSpec(specs)
      const config = readConfig(process.env, {
        sqliteFile: `.ket/${spec.name}.db`,
        ...spec.serve?.defaults,
      })
      const adapter = await (spec.serve?.openStore ?? sqliteStore)(config)
      try {
        const keys = await grantsOfRole(adapter, role)
        console.log(`role "${role}" grants ${keys.length} function(s)\n`)
        console.log(formatReach(reachOf(m, keys)))
      } finally {
        await adapter.close()
      }
    } else if (module) {
      const [, m] = pickDeployment(ws)
      console.log(formatReach(reachOf(m, functionsOf(m, module))))
    } else if (grant) {
      const [, m] = pickDeployment(ws)
      console.log(
        formatReach(
          reachOf(
            m,
            grant
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ),
      )
    } else {
      const [, m] = pickDeployment(ws)
      console.log(formatInventory(m))
    }
  } else if (cmd === 'classification') {
    const [, m] = pickDeployment(ws)
    const inventory = classificationInventory(m)
    // JSON for an audit that has to be filed; columns for a person reading it now.
    console.log(flag('json') ? JSON.stringify(inventory, null, 2) : formatClassification(inventory))
  } else if (cmd === 'agent') {
    const [, m] = pickDeployment(ws)
    console.log(JSON.stringify(agentDescriptor(m), null, 2))
  } else if (cmd === 'snapshot') {
    const [name, m] = pickDeployment(ws)
    const out = `.ket/manifest.${name}.json`
    writeFileSync(out, JSON.stringify(m, null, 2))
    console.log(`wrote ${out}`)
  } else if (cmd === 'diff') {
    const against = opt('against')
    if (!against || !existsSync(against))
      throw new Error('pass --against <manifest.json> (make one with `ket snapshot`)')
    const [, m] = pickDeployment(ws)
    const before = JSON.parse(readFileSync(against, 'utf8')) as Manifest
    const items = diffManifests(before, m)
    console.log(formatDiff(items))
    process.exit(items.some((i) => i.severity === 'breaking') ? 1 : 0)
  } else if (cmd === 'schema') {
    const action = operands()[0]
    if (action !== 'verify')
      throw new Error('usage: ket schema verify [--deployment NAME] [--tenant NAME | --all]')

    if (flag('all')) {
      if (opt('tenant')) throw new Error('pass either --tenant NAME or --all, not both')
      const spec = pickFleetSpec(specs)
      const tenants = spec.serve?.tenants
      if (!tenants) throw new Error(`deployment "${spec.name}" serves a single datastore; drop --all`)
      const tenantExists = tenants.exists
      if (!tenantExists)
        throw new Error(
          `deployment "${spec.name}" must define serve.tenants.exists(key, config) before schema verification can inspect tenant datastores without creating them`,
        )
      const config = readConfig(process.env, {
        sqliteFile: `.ket/${spec.name}.db`,
        ...spec.serve?.defaults,
      })
      const pool = createAdapterPool({ create: (key) => tenants.open(key, config) })
      let failed = false
      try {
        const manifest = ws.deployments[spec.name] as Manifest
        const lines: string[] = []
        for (const key of await tenants.list()) {
          try {
            if (!(await tenantExists(key, config))) {
              failed = true
              lines.push(
                `FAIL  ${key.padEnd(24)} datastore does not exist; schema verification will not create it`,
              )
              continue
            }
            const report = await pool.with(key, (adapter) =>
              verifyPhysicalSchema(adapter, manifest, { deployment: spec.name }),
            )
            lines.push(formatSchemaVerification(key, report))
            failed ||= !report.ok
          } catch (error) {
            failed = true
            lines.push(`FAIL  ${key.padEnd(24)} ${(error as Error).message}`)
          }
        }
        console.log(lines.join('\n'))
      } finally {
        await pool.close()
      }
      process.exitCode = failed ? 1 : 0
    } else {
      const spec = pickSpec(specs)
      if (!spec.serve)
        throw new Error(
          `deployment "${spec.name}" declares no serve block, so there is no datastore to verify`,
        )
      const tenant = opt('tenant')
      if (spec.serve.tenants && !tenant)
        throw new Error(`deployment "${spec.name}" has tenant databases; pass --tenant NAME or --all`)
      if (!spec.serve.tenants && tenant)
        throw new Error(`deployment "${spec.name}" serves a single datastore; drop --tenant`)
      const config = readConfig(process.env, {
        sqliteFile: `.ket/${spec.name}.db`,
        ...spec.serve.defaults,
      })
      if (
        !spec.serve.tenants &&
        !spec.serve.openStore &&
        !config.databaseUrl &&
        config.sqliteFile !== ':memory:' &&
        !existsSync(config.sqliteFile)
      )
        throw new Error(
          `SQLite datastore "${config.sqliteFile}" does not exist; schema verification will not create it`,
        )
      if (spec.serve.tenants) {
        const tenantExists = spec.serve.tenants.exists
        if (!tenantExists)
          throw new Error(
            `deployment "${spec.name}" must define serve.tenants.exists(key, config) before schema verification can inspect tenant datastores without creating them`,
          )
        if (!(await tenantExists(tenant as string, config)))
          throw new Error(
            `tenant datastore "${tenant}" does not exist; schema verification will not create it`,
          )
      }
      const adapter = spec.serve.tenants
        ? await spec.serve.tenants.open(tenant as string, config)
        : await (spec.serve.openStore ?? sqliteStore)(config)
      if (spec.serve.tenants) await adapter.open()
      try {
        const report = await verifyPhysicalSchema(adapter, ws.deployments[spec.name] as Manifest, {
          deployment: spec.name,
        })
        console.log(formatSchemaVerification(tenant ?? spec.name, report))
        process.exitCode = report.ok ? 0 : 1
      } finally {
        await adapter.close()
      }
    }
  } else if (cmd === 'migrate') {
    const action = migrateAction()
    if (action) {
      // Explicit subcommands use committed history. A bare migrate keeps the legacy behavior.
      await migrateCommitted(action, ws, specs)
    } else {
      const legacy = flag('all')
        ? pickFleetSpec(specs)
        : specs.find((spec) => spec.name === pickDeployment(ws)[0])
      if (legacy?.migration !== undefined)
        throw new Error('deployment uses committed artifacts; use ket migrate generate, apply or status')
      if (flag('all')) {
        // The fleet. A deployment that ships a new module has to reach every tenant
        // database, and one that cannot be opened must not stop the others — a
        // half-migrated fleet you cannot see is worse than one you can.
        const spec = pickFleetSpec(specs)
        const tenants = spec.serve?.tenants
        if (!tenants) throw new Error(`deployment "${spec.name}" serves a single datastore; drop --all`)
        const config = readConfig(process.env, {
          sqliteFile: `.ket/${spec.name}.db`,
          ...spec.serve?.defaults,
        })
        const pool = createAdapterPool({ create: (key) => tenants.open(key, config) })
        try {
          const keys = await tenants.list()
          const m = ws.deployments[spec.name] as Manifest
          const results = await migrateFleet(pool, keys, m, {
            deployment: spec.name,
            allowDestructive: flag('allow-destructive'),
            dryRun: flag('dry-run'),
          })
          console.log(formatFleet(results))
          process.exit(results.some((r) => r.error) ? 1 : 0)
        } finally {
          await pool.close()
        }
      }
      const [name, m] = pickDeployment(ws)
      const adapter = sqliteAdapter()
      adapter.open()
      const snapPath = `.ket/schema.${name}.json`
      const prev = existsSync(snapPath) ? JSON.parse(readFileSync(snapPath, 'utf8')) : null
      const next = schemaFromManifest(m)
      const ops = planMigration(prev, next, { allowDestructive: flag('allow-destructive') })
      for (const sql of renderSql(ops, adapter)) console.log(sql + ';')
      if (flag('dry-run')) console.log(`\n-- dry run: ${ops.length} operation(s); schema snapshot unchanged`)
      else {
        writeFileSync(snapPath, JSON.stringify(next, null, 2))
        console.log(`\n-- ${ops.length} operation(s); schema snapshot written to ${snapPath}`)
      }
      adapter.close()
    }
  }
} catch (e) {
  if (e instanceof KetError) {
    console.error(JSON.stringify(e.toJSON(), null, 2))
    process.exit(1)
  }
  console.error((e as Error).message)
  process.exit(1)
}
