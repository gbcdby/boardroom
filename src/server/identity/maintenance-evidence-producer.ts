import { z } from "zod";
import { canonicalJson, digestJson, sha256 } from "../storage/maintenance/canonical.ts";
import type { ArtifactStore } from "../storage/maintenance/objects.ts";
import type { ArtifactRef, SourceLock, SourceRef } from "../storage/maintenance/types.ts";
import type { DbDriver, DbTransaction } from "../db/driver.ts";
import { createRepositories } from "../db/repositories.ts";
import { createRuntimeRepository } from "../runtime/repository.ts";
import { STORAGE_CONTROL_TABLES, sqliteGuardManifestForTables } from "../storage/schema-guards.ts";
import { createLegacyConfigInspector, selectLegacyConfigSnapshot } from "./legacy-config-inspection.ts";
import { readLegacyConfigCapture } from "./legacy-config-capture.ts";
import { collectP1ViewsFromTx } from "./m2-p1-tx-collector.ts";
import { commitAExpectedViews } from "./m2-takeover-a-ddl.ts";
import { FROZEN_P1_UNIVERSE_DIGEST } from "./v25-takeover-migration.ts";
import { verifySqliteTargetSchema } from "./v25-takeover-target-schema.ts";
import { MAINTENANCE_EVIDENCE_CONTRACTS, parseMaintenanceEvidence } from "./m2-maintenance-evidence.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "./internal/m2-profile-writer-contract.ts";

function reject(code: string): never { throw new Error(`prepare_maintenance_evidence:${code}`); }
const refOf = (artifact: ArtifactRef) => ({ artifactId: artifact.ref, digest: artifact.sha256 });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const publishedTargetSchema = z.object({
  contract: z.literal("m2-v25-takeover-target-schema/r1"), backend: z.literal("sqlite"),
  table: z.string().min(1).max(4096), createSql: z.string().min(1).max(262144),
  createSqlSha256: hash, frozenUniverseDigest: hash, frozenColumnContractDigest: hash,
  frozenKeyContractDigest: hash, observedCatalogDigest: hash,
  source: z.object({ ref: z.string().min(1), sha256: hash, bytes: z.string().regex(/^(0|[1-9][0-9]*)$/) }).strict(),
  sourceCatalogDigest: hash,
}).strict();

/** 以同一受信事务为唯一读取视图的只读门面；不新开连接、不执行迁移、不允许写。 */
function transactionDriver(tx: DbTransaction, base: Pick<DbDriver, "kind" | "dialect">): DbDriver {
  return {
    kind: base.kind, dialect: base.dialect,
    currentTransactionContext: () => undefined,
    connect: async () => {},
    migrate: async () => reject("transaction_driver_read_only"),
    migrationState: async () => reject("transaction_driver_read_only"),
    query: (sql, params) => tx.query(sql, params),
    exec: async () => reject("transaction_driver_read_only"),
    transaction: async () => reject("transaction_driver_read_only"),
    readSnapshot: async () => reject("transaction_driver_read_only"),
    close: async () => {},
  };
}

export interface MaintenanceEvidenceProducerInput {
  readonly tx: DbTransaction;
  readonly lock: SourceLock;
  readonly db: Pick<DbDriver, "kind" | "dialect">;
  readonly store: ArtifactStore;
  readonly source: SourceRef;
  readonly plan: { readonly migrationId: string; readonly immutablePlan: ArtifactRef };
  readonly targetSchemaRefs: readonly ArtifactRef[];
  readonly requestId: string;
  readonly planId: string;
  readonly activationId: string;
  readonly now?: () => Date;
}

export interface MaintenanceEvidenceRefs {
  readonly physicalSourceRef: { readonly artifactId: string; readonly digest: string };
  readonly capture: {
    readonly captureId: string; readonly sourceDigest: string; readonly artifactDigest: string; readonly captureJson: string;
  };
  readonly captureArtifactRef: { readonly artifactId: string; readonly digest: string };
  readonly upgradeRef: { readonly artifactId: string; readonly digest: string };
  readonly profileBindingRef: { readonly artifactId: string; readonly digest: string };
  readonly guardEvidenceRef: { readonly artifactId: string; readonly digest: string };
  readonly controlObservationRef: { readonly artifactId: string; readonly digest: string };
  readonly expectedGuard: {
    readonly schemaBeforeDigest: string; readonly schemaAfterDigest: string;
    readonly guardBeforeDigest: string; readonly guardAfterDigest: string;
  };
  readonly profiles: readonly { agentId: string; legacyRuntimeId: string; content: unknown }[];
  readonly bindings: readonly {
    bindingId: string; agentId: string; projectId: string; groupId: string; memberId: string;
    originalLegacyBindingId: string; content: unknown;
  }[];
}

/**
 * T-EV2 r3（#367 DR-1/DR-7/DR-9/DR-10/DR-11/DR-12）：在 sealed 源、source lock、同一 trusted
 * transaction 内观察真实 legacy 配置与 P1 视图，登记 evidence 形状与引用。
 * targetRows 的真实业务行、allowedDelta 的历史选择与 controlRule 归 T-EV3；本命令不伪造它们。
 */
export async function prepareMaintenanceEvidence(input: MaintenanceEvidenceProducerInput): Promise<MaintenanceEvidenceRefs> {
  if (input.db.kind !== "sqlite") reject("unsupported_backend");
  const observed = await input.lock.observe();
  if (observed.state.admission !== "sealed") reject("source_not_sealed");
  if (observed.state.protocolVersion !== 1) reject("source_protocol_not_legacy");
  if (observed.source.kind !== input.source.kind
    || observed.source.databaseInstanceId !== input.source.databaseInstanceId
    || observed.source.identityDigest !== input.source.identityDigest) reject("source_identity_mismatch");
  const control = await input.tx.query<{ database_instance_id: string }>(
    "SELECT database_instance_id FROM storage_maintenance WHERE singleton = 1");
  if (control.length !== 1 || control[0]!.database_instance_id !== input.source.databaseInstanceId)
    reject("storage_instance_mismatch");

  const planRef = await input.store.resolveJsonRef("plan", input.plan.immutablePlan.sha256);
  if (planRef.ref !== input.plan.immutablePlan.ref || planRef.sha256 !== input.plan.immutablePlan.sha256)
    reject("plan_ref_mismatch");

  const facade = transactionDriver(input.tx, input.db);
  const repos = createRepositories(facade);
  const inspector = input.now
    ? createLegacyConfigInspector({ db: facade, repos, now: input.now, snapshot: input.tx })
    : createLegacyConfigInspector({ db: facade, repos, snapshot: input.tx });
  const report = await inspector.preflight();
  const capture = await readLegacyConfigCapture(input.tx);
  const blockingIssues = report.issues.filter(issue =>
    !(issue.code === "migration_mapping_required" && issue.reason === "workspace_mapping_required"));
  if (report.sourceDigest !== capture.sourceDigest || report.code !== null || blockingIssues.length > 0)
    reject("legacy_inspection_blocked");

  if (input.targetSchemaRefs.length === 0) reject("target_schema_missing");
  const resolvedTargets: ArtifactRef[] = [];
  const tables = new Set<string>();
  for (const declaration of input.targetSchemaRefs) {
    const resolved = await input.store.resolveJsonRef("v25-takeover-target-schema", declaration.sha256);
    if (resolved.ref !== declaration.ref || resolved.sha256 !== declaration.sha256) reject("target_schema_ref_mismatch");
    const parsed = publishedTargetSchema.safeParse(await input.store.readJson(resolved, "v25-takeover-target-schema"));
    if (!parsed.success || tables.has(parsed.data.table)
      || sha256(parsed.data.createSql) !== parsed.data.createSqlSha256
      || parsed.data.frozenUniverseDigest !== FROZEN_P1_UNIVERSE_DIGEST) reject("target_schema_invalid");
    const rebuilt = verifySqliteTargetSchema({ contract: parsed.data.contract, backend: parsed.data.backend,
      table: parsed.data.table, createSql: parsed.data.createSql, source: parsed.data.source,
      sourceCatalogDigest: parsed.data.sourceCatalogDigest });
    if (digestJson(rebuilt.envelope.payload) !== digestJson(parsed.data)) reject("target_schema_invalid");
    tables.add(parsed.data.table);
    resolvedTargets.push(resolved);
  }

  const views = await collectP1ViewsFromTx(input.tx);
  const shape = (columns: readonly { name: string; declaredType: string }[]) =>
    columns.map(column => ({ name: column.name, declaredType: column.declaredType }));
  const expectedByTable = new Map(views.expected.map(view => [view.table, view.columns]));
  const beforeViews = views.actual.map(view => ({ table: view.table, columns: shape(view.columns) }));
  // DR-7：after = actual 同形状；仅 control 两表替换为 protocol 2 冻结列契约，其余表保持 actual。
  // DR-25：计划阶段 A 表尚未建；用冻结 A-DDL 的 expected 视图追加到 after 投影与 guard 表集。
  const afterViews = [
    ...views.actual.map(view => ({
      table: view.table,
      columns: STORAGE_CONTROL_TABLES.includes(view.table as typeof STORAGE_CONTROL_TABLES[number])
        ? shape(expectedByTable.get(view.table) ?? view.columns) : shape(view.columns),
    })),
    ...commitAExpectedViews(),
  ].sort((left, right) => left.table.localeCompare(right.table));
  const names = (rows: readonly { table: string }[]) =>
    rows.map(row => row.table).filter(name => !STORAGE_CONTROL_TABLES.includes(name as typeof STORAGE_CONTROL_TABLES[number]));
  const expectedGuard = Object.freeze({
    schemaBeforeDigest: digestJson(beforeViews),
    schemaAfterDigest: digestJson(afterViews),
    guardBeforeDigest: sqliteGuardManifestForTables(names(beforeViews), 1),
    guardAfterDigest: sqliteGuardManifestForTables(names(afterViews), 2),
  });
  if (expectedGuard.guardBeforeDigest !== observed.state.guardManifestDigest) reject("guard_manifest_mismatch");

  const now = (input.now?.() ?? new Date()).toISOString();
  const publish = async (kind: Parameters<typeof input.store.putJson>[0], body: unknown) => {
    const artifact = await input.store.putJson(kind, body);
    await input.store.confirmDurable(artifact);
    return artifact;
  };
  const verify = async (kind: string, artifact: ArtifactRef) =>
    parseMaintenanceEvidence(kind, await input.store.readJson(artifact, kind as Parameters<typeof input.store.readJson>[1]));

  const guardEvidence = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.kind, {
    contract: MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.contract, ...expectedGuard,
  });
  await verify(MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.kind, guardEvidence);

  const controlState = await input.tx.query<Record<string, unknown>>(
    "SELECT * FROM storage_maintenance WHERE singleton = 1");
  if (!controlState[0]) reject("control_state_missing");
  const controlClients = await input.tx.query<Record<string, unknown>>(
    "SELECT * FROM storage_source_clients ORDER BY client_id");
  const controlObservation = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.kind, {
    contract: MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.contract,
    source: input.source, observedAt: now, state: controlState[0], clients: controlClients,
  });
  await verify(MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.kind, controlObservation);

  const physical = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.physicalSource.kind, {
    contract: MAINTENANCE_EVIDENCE_CONTRACTS.physicalSource.contract,
    source: input.source, sourceIdentity: observed.sourceIdentity, observedAt: now,
    controlRoot: input.store.identity, sourcePlan: planRef,
  });
  await verify(MAINTENANCE_EVIDENCE_CONTRACTS.physicalSource.kind, physical);

  const captureJson = canonicalJson(capture.rows);
  const captureTables = Object.entries(capture.rows).map(([table, rows]) => ({
    table, count: String(rows.length), rowsDigest: digestJson(rows),
  }));
  const captureId = digestJson({ sourceDigest: capture.sourceDigest, planId: input.planId,
    requestId: input.requestId, activationId: input.activationId, migrationId: input.plan.migrationId }).slice(0, 32);
  const legacyCapture = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.kind, {
    contract: MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.contract,
    captureId, sourceDigest: capture.sourceDigest, captureJson, tables: captureTables,
  });
  await verify(MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.kind, legacyCapture);

  const upgrade = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.upgradeDescriptor.kind, {
    contract: MAINTENANCE_EVIDENCE_CONTRACTS.upgradeDescriptor.contract,
    schemaMigration: 22, configFormat: 1, protocolBefore: 1, protocolAfter: 2,
    writerFormat: "s2-profile-config/v1",
    writerFormatDigest: M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest,
    sourceBackend: input.source.kind, ...expectedGuard,
    targetSchemaRefs: resolvedTargets, guardTransitionRef: refOf(guardEvidence),
  });
  await verify(MAINTENANCE_EVIDENCE_CONTRACTS.upgradeDescriptor.kind, upgrade);

  const profiles: NonNullable<MaintenanceEvidenceRefs["profiles"]>[number][] = [];
  for (const profile of report.profiles) {
    if (profile.mode === "ambiguous") reject("profile_mode_ambiguous");
    if (profile.mode === "external" || !profile.source) reject("migration_reconfirmation_required");
    const defaults = profile.source.nonDirectoryDefaults;
    profiles.push({ agentId: profile.agentId, legacyRuntimeId: profile.source.runtimeId,
      content: { preferredHost: profile.source.backend, model: defaults.model, instructions: defaults.systemPrompt,
        defaultRoleRef: null, skillSelection: [], toolSelection: [], memorySelection: [],
        maxConcurrentInstances: 1, legacyCompatibility: { tools: defaults.tools, permissionMode: defaults.permissionMode } } });
  }

  const captureRef = { captureId, sourceDigest: capture.sourceDigest, artifactDigest: legacyCapture.sha256 };
  const bindings: NonNullable<MaintenanceEvidenceRefs["bindings"]>[number][] = [];
  for (const binding of report.bindings) {
    if (binding.agentId === null || !binding.identityValid || !binding.configurationValid) reject("legacy_binding_invalid");
    const selected = selectLegacyConfigSnapshot(binding);
    if (selected.code !== null || !selected.snapshot) reject("legacy_binding_snapshot_unavailable");
    if (selected.reasons.some(reason => reason !== "workspace_mapping_required")) reject("legacy_binding_reconfirmation_required");
    const overrides = JSON.parse(binding.raw.overridesJson) as Record<string, unknown>;
    const profileOverrides: Record<string, unknown> = {};
    if (Object.hasOwn(overrides, "model")) profileOverrides["model"] = overrides["model"];
    if (Object.hasOwn(overrides, "systemPrompt")) profileOverrides["instructions"] = overrides["systemPrompt"];
    if (Object.hasOwn(overrides, "tools")) profileOverrides["legacyTools"] = overrides["tools"];
    if (Object.hasOwn(overrides, "permissionMode")) profileOverrides["legacyPermissionMode"] = overrides["permissionMode"];
    let currentAdvanced: unknown = { state: "none" };
    if (binding.advanced !== null && binding.advanced.raw !== null) {
      const original = binding.advanced.raw;
      currentAdvanced = { state: "retained_inactive", original,
        captureRef, reason: binding.advanced.validity === "invalidated_by_revision"
          ? "invalidated_by_revision" : "migration_reconfirmation_required" };
    }
    bindings.push({ bindingId: binding.bindingId, agentId: binding.agentId,
      projectId: binding.projectId, groupId: binding.groupId, memberId: binding.memberId,
      originalLegacyBindingId: binding.bindingId,
      content: { roleRef: null, profileOverrides, currentAdvanced } });
  }

  const projection = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.profileBindingProjection.kind, {
    contract: MAINTENANCE_EVIDENCE_CONTRACTS.profileBindingProjection.contract,
    source: input.source, profiles, bindings,
  });
  await verify(MAINTENANCE_EVIDENCE_CONTRACTS.profileBindingProjection.kind, projection);

  return {
    physicalSourceRef: refOf(physical),
    capture: { ...captureRef, captureJson },
    captureArtifactRef: refOf(legacyCapture),
    upgradeRef: refOf(upgrade), profileBindingRef: refOf(projection), guardEvidenceRef: refOf(guardEvidence),
    controlObservationRef: refOf(controlObservation),
    expectedGuard, profiles, bindings,
  };
}
