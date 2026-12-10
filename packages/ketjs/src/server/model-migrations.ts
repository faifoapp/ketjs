import { isDeepStrictEqual } from 'node:util'
import { migrateOne } from '../data/fleet.ts'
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
    return async (adapter: Adapter) =>
      migrate ? (await migrateOne(adapter, manifest, { deployment: spec.name })).length : 0
  const chain = deploymentArtifactChain(spec, manifest)
  return async (adapter: Adapter) => {
    const command = `ket migrate apply --deployment ${spec.name}${spec.serve?.tenants ? ' --tenant KEY' : ''}`
    try {
      const status = await migrationArtifactStatus(adapter, chain)
      if (status.phase === 'legacy') throw new Error('the legacy schema must be baselined first')
      if (status.pending.length)
        throw new Error(`${status.pending.length} committed migration(s) are pending`)
    } catch (error) {
      throw new Error(
        `deployment "${spec.name}" model schema is not ready: ${(error as Error).message}. Run ${command} after resolving the reported state.`,
        { cause: error },
      )
    }
    return 0
  }
}
