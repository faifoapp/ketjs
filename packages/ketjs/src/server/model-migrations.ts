import { isDeepStrictEqual } from 'node:util'
import { migrateOne } from '../data/fleet.ts'
import {
  mysqlMigrationError,
  prepareMysqlJobs,
  prepareMysqlSchedules,
  prepareMysqlSequences,
} from '../data/mysql-migrations.ts'
import { readMigrationArtifacts } from '../data/migration-artifacts.ts'
import { migrationArtifactStatus } from '../data/migration-runner.ts'
import { schemaFromManifest } from '../data/migrate.ts'
import type { DeploymentSpec } from '../kernel/workspace.ts'
import type { Adapter, Manifest } from '../types.ts'

export function deploymentArtifactChain(spec: DeploymentSpec, manifest: Manifest) {
  if (spec.migration?.mode !== 'artifact')
    throw new Error(`deployment "${spec.name}" must select migration.mode "artifact"`)
  const chain = readMigrationArtifacts(spec.migration, spec.datastore ?? 'main')
  const tip = chain.at(-1)!.metadata
  if (!isDeepStrictEqual(tip.target.deployments[spec.name], schemaFromManifest(manifest)))
    throw new Error(
      `deployment "${spec.name}" does not match the committed artifact tip; run ket migrate generate and ship its output`,
    )
  return chain
}

/** Build once per process. Opting in always checks readiness, even with KET_MIGRATE=0. */
export function deploymentModelPreparation(spec: DeploymentSpec, manifest: Manifest, migrate: boolean) {
  if (spec.migration === undefined)
    return async (adapter: Adapter) => {
      if (adapter.name === 'mysql')
        mysqlMigrationError('MySQL deployments require migration.mode "artifact" with dialect "mysql"')
      return migrate ? (await migrateOne(adapter, manifest, { deployment: spec.name })).length : 0
    }
  const chain = deploymentArtifactChain(spec, manifest)
  const jobs = Object.values(manifest.jobs)
  return async (adapter: Adapter) => {
    if (adapter.name === 'mysql') {
      if (spec.serve?.rateLimit) mysqlMigrationError('database rate limiting is not supported on MySQL 8.4')
      if (spec.serve?.resolveStream && !spec.serve.streamStore)
        mysqlMigrationError(
          'configure a custom streamStore; the database stream store is not supported on MySQL 8.4',
        )
    }
    const target = `--deployment ${spec.name}${spec.serve?.tenants ? ' --tenant KEY' : ''}`
    const command =
      adapter.name === 'mysql'
        ? `Apply the reviewed SQL externally, then run ket migrate status ${target}`
        : `Run ket migrate apply ${target}`
    try {
      const status = await migrationArtifactStatus(adapter, chain)
      if (status.phase === 'legacy') throw new Error('the legacy schema must be baselined first')
      if (status.pending.length)
        throw new Error(`${status.pending.length} committed migration(s) are pending`)
      if (adapter.name === 'mysql') {
        // Framework tables are created outside any transaction, after the model
        // catalog matched, so no business transaction ever needs DDL.
        await prepareMysqlSequences(adapter)
        if (jobs.length) await prepareMysqlJobs(adapter)
        if (jobs.some((job) => job.schedule)) await prepareMysqlSchedules(adapter)
      }
    } catch (error) {
      throw new Error(
        `deployment "${spec.name}" model schema is not ready: ${(error as Error).message}. ${command} after resolving the reported state.`,
        { cause: error },
      )
    }
    return 0
  }
}
