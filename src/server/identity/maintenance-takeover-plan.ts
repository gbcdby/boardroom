import { canonicalJson, digestJson } from "../storage/maintenance/canonical.ts";
import type { ArtifactRef } from "../storage/maintenance/types.ts";
import type { CommitAInput } from "./config-takeover-commit.ts";
import { buildTakeoverPlanBody } from "./takeover-plan-producer.ts";
import { commitProfileTakeoverRequestDigest, MAINTENANCE_EVIDENCE_CONTRACTS, parseMaintenanceEvidence } from "./m2-maintenance-evidence.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "./internal/m2-profile-writer-contract.ts";
import { prepareMaintenanceEvidence, type MaintenanceEvidenceProducerInput, type MaintenanceEvidenceRefs } from "./maintenance-evidence-producer.ts";

function reject(code: string): never { throw new Error(`prepare_takeover_plan:${code}`); }
const refOf = (artifact: ArtifactRef) => ({ artifactId: artifact.ref, digest: artifact.sha256 });

export interface MaintenanceTargetRowsInput {
  readonly source: MaintenanceEvidenceProducerInput["source"];
  readonly physicalSourceRef: { readonly artifactId: string; readonly digest: string };
  readonly seedRef: { readonly artifactId: string; readonly digest: string };
  readonly captureRef: { readonly artifactId: string; readonly digest: string };
  readonly capture: MaintenanceEvidenceRefs["capture"];
  readonly snapshotReceiptRef: { readonly artifactId: string; readonly digest: string };
  readonly profiles: MaintenanceEvidenceRefs["profiles"];
  readonly bindings: MaintenanceEvidenceRefs["bindings"];
}

/** T-EV3 / DR-15：提交 A 实际写入的目标业务行；时间列不进入清单比较。 */
export function buildMaintenanceTargetRows(input: MaintenanceTargetRowsInput) {
  const profileRows = input.profiles.map(profile => ({
    agent_id: profile.agentId, current_revision: 1, legacy_runtime_id: profile.legacyRuntimeId, compat_runtime_revision: 1,
  }));
  const profileVersionRows = input.profiles.map(profile => ({
    agent_id: profile.agentId, revision: 1, content_json: canonicalJson(profile.content),
    content_digest: digestJson(profile.content), default_role_id: null, default_role_revision: null, compat_runtime_revision: 1,
  }));
  const bindingRows = input.bindings.map(binding => ({
    id: binding.bindingId, project_id: binding.projectId, group_id: binding.groupId, member_id: binding.memberId,
    agent_id: binding.agentId, current_revision: 1, original_legacy_binding_id: binding.originalLegacyBindingId,
    current_attachment_id: null, current_attachment_state: null, current_compat_binding_revision: null,
  }));
  const bindingVersionRows = input.bindings.map(binding => ({
    binding_id: binding.bindingId, revision: 1, content_json: canonicalJson(binding.content),
    content_digest: digestJson(binding.content), role_id: null, role_revision: null,
    compat_execution_binding_id: null, compat_binding_revision: null,
  }));
  const compatRows = [
    ...input.profiles.map(profile => ({ scope: "profile", subject_id: profile.agentId, revision: 1, compat_revision: 1 })),
    ...input.bindings.map(binding => ({ scope: "binding", subject_id: binding.bindingId, revision: 1, compat_revision: 1 })),
  ];
  const captureRow = {
    id: input.capture.captureId, physical_source_ref: canonicalJson(input.physicalSourceRef),
    source_digest: input.capture.sourceDigest, artifact_digest: input.capture.artifactDigest,
    capture_json: input.capture.captureJson, snapshot_receipt_ref: canonicalJson(input.snapshotReceiptRef),
  };
  const rows = {
    contract: "m2-maintenance-transformed-business-rows/r1",
    source: input.source,
    comparisonRule: "business-columns-only-timestamps-excluded/r1",
    newTables: [
      { table: "agent_profiles", columns: ["agent_id", "current_revision", "legacy_runtime_id", "compat_runtime_revision"], rows: profileRows, count: String(profileRows.length) },
      { table: "agent_profile_versions", columns: ["agent_id", "revision", "content_json", "content_digest", "default_role_id", "default_role_revision", "compat_runtime_revision"], rows: profileVersionRows, count: String(profileVersionRows.length) },
      { table: "group_bindings", columns: ["id", "project_id", "group_id", "member_id", "agent_id", "current_revision", "original_legacy_binding_id", "current_attachment_id", "current_attachment_state", "current_compat_binding_revision"], rows: bindingRows, count: String(bindingRows.length) },
      { table: "group_binding_config_versions", columns: ["binding_id", "revision", "content_json", "content_digest", "role_id", "role_revision", "compat_execution_binding_id", "compat_binding_revision"], rows: bindingVersionRows, count: String(bindingVersionRows.length) },
      { table: "config_compat_revisions", columns: ["scope", "subject_id", "revision", "compat_revision"], rows: compatRows, count: String(compatRows.length) },
      { table: "legacy_config_captures", columns: ["id", "physical_source_ref", "source_digest", "artifact_digest", "capture_json", "snapshot_receipt_ref"], rows: [captureRow], count: "1" },
    ],
    executionReferences: [] as unknown[],
    auditAdditions: { table: "audit_log", columns: [] as string[], rows: [] as unknown[], count: "0" },
  };
  return { body: { contract: MAINTENANCE_EVIDENCE_CONTRACTS.targetRows.contract, source: input.source,
    seedRef: input.seedRef, captureRef: input.captureRef, targetRowsDigest: digestJson(rows), rows }, rows };
}

export interface MaintenanceAllowedDeltaInput {
  readonly source: MaintenanceEvidenceProducerInput["source"];
  readonly planId: string;
  readonly seedRef: { readonly artifactId: string; readonly digest: string };
  readonly beforeRef: { readonly artifactId: string; readonly digest: string };
  readonly afterRef: { readonly artifactId: string; readonly digest: string };
  readonly sourceToTargetRef: { readonly artifactId: string; readonly digest: string };
  readonly controlBeforeRef: { readonly artifactId: string; readonly digest: string };
  readonly targetRowsDigest: string;
  readonly upgradeRef: { readonly artifactId: string; readonly digest: string };
  readonly schemaBeforeDigest: string;
  readonly schemaAfterDigest: string;
  readonly coordinatorClientId: string;
}

export function buildMaintenanceAllowedDelta(input: MaintenanceAllowedDeltaInput) {
  return { contract: MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.contract, source: input.source,
    planId: input.planId, seedRef: input.seedRef, beforeDigest: input.beforeRef.digest,
    beforeRef: input.beforeRef, afterRef: input.afterRef, sourceToTargetRef: input.sourceToTargetRef,
    controlBeforeRef: input.controlBeforeRef, targetRowsDigest: input.targetRowsDigest,
    upgradeRef: input.upgradeRef, schemaBeforeDigest: input.schemaBeforeDigest, schemaAfterDigest: input.schemaAfterDigest,
    controlRule: { kind: "m2-a-exact-control-transition/r1", before: input.controlBeforeRef,
      coordinatorClientId: input.coordinatorClientId, terminal: null, anchor: "SELF_J_A" } };
}

export interface PrepareTakeoverPlanInput extends MaintenanceEvidenceProducerInput {
  readonly snapshotReceiptRef: { readonly artifactId: string; readonly digest: string };
  readonly s4PlanDigest: string;
}

export interface PrepareTakeoverPlanResult {
  readonly plan: ArtifactRef;
  readonly evidence: MaintenanceEvidenceRefs;
  readonly targetRows: ArtifactRef;
  readonly allowedDelta: ArtifactRef;
  readonly receiptBody: Record<string, unknown>;
}

/** T-EV3 / DR-13~DR-20：同一受信事务内完成 evidence、目标行、delta、receiptBody 与 plan。 */
export async function prepareTakeoverPlan(input: PrepareTakeoverPlanInput): Promise<PrepareTakeoverPlanResult> {
  if (input.s4PlanDigest !== input.plan.immutablePlan.sha256) reject("s4_plan_digest_mismatch");
  const evidence = await prepareMaintenanceEvidence(input);
  const publish = async (kind: Parameters<typeof input.store.putJson>[0], body: unknown) => {
    const artifact = await input.store.putJson(kind, body);
    await input.store.confirmDurable(artifact);
    return artifact;
  };

  const targetRowsBody = buildMaintenanceTargetRows({ source: input.source, physicalSourceRef: evidence.physicalSourceRef,
    seedRef: evidence.captureArtifactRef, captureRef: evidence.captureArtifactRef, capture: evidence.capture,
    snapshotReceiptRef: input.snapshotReceiptRef, profiles: evidence.profiles, bindings: evidence.bindings }).body;
  const targetRows = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.targetRows.kind, targetRowsBody);
  parseMaintenanceEvidence(MAINTENANCE_EVIDENCE_CONTRACTS.targetRows.kind,
    await input.store.readJson(targetRows, MAINTENANCE_EVIDENCE_CONTRACTS.targetRows.kind));

  const control = (await input.tx.query<{ journal_record_ref: string | null; journal_digest: string | null; journal_sequence: number }>(
    "SELECT journal_record_ref, journal_digest, journal_sequence FROM storage_maintenance WHERE singleton = 1"))[0];
  if (!control?.journal_record_ref || !control.journal_digest || !control.journal_sequence)
    reject("journal_anchor_missing");
  const clients = await input.lock.observeSourceClients();
  const coordinator = clients.rows.find(row => row.client_id[0] === "text" && row.entrypoint[0] === "text"
    && Buffer.from(row.entrypoint[1], "hex").toString("utf8") === "maintenance-controller");
  if (!coordinator) reject("coordinator_missing");
  const coordinatorClientId = Buffer.from(coordinator.client_id[1], "hex").toString("utf8");

  const allowedDelta = await publish(MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.kind,
    buildMaintenanceAllowedDelta({ source: input.source, planId: input.planId, seedRef: evidence.captureArtifactRef,
      beforeRef: evidence.captureArtifactRef, afterRef: refOf(targetRows), sourceToTargetRef: evidence.profileBindingRef,
      controlBeforeRef: evidence.controlObservationRef, targetRowsDigest: targetRowsBody.targetRowsDigest,
      upgradeRef: evidence.upgradeRef, schemaBeforeDigest: evidence.expectedGuard.schemaBeforeDigest,
      schemaAfterDigest: evidence.expectedGuard.schemaAfterDigest, coordinatorClientId }));
  parseMaintenanceEvidence(MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.kind,
    await input.store.readJson(allowedDelta, MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.kind));

  const previousArtifact = await input.store.readAnchoredJournal({ ref: control.journal_record_ref, sha256: control.journal_digest });
  const planDigest = digestJson({ activationId: input.activationId, requestId: input.requestId, planId: input.planId,
    migrationId: input.plan.migrationId, profiles: evidence.profiles, bindings: evidence.bindings });
  const guardTransition = { protocolBefore: 1 as const, protocolAfter: 2 as const,
    ...evidence.expectedGuard, writerFormat: "s2-profile-config/v1" as const,
    writerFormatDigest: M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest,
    registeredUpgrade: evidence.upgradeRef };
  // DR-13：receiptBody 由 producer 在发布 evidence 后自行装配，不接受调用方不透明输入。
  const receiptBody: Record<string, unknown> = {
    requestId: input.requestId,
    physicalSourceRef: evidence.physicalSourceRef,
    snapshotReceiptRef: input.snapshotReceiptRef,
    captureRef: { captureId: evidence.capture.captureId, sourceDigest: evidence.capture.sourceDigest,
      artifactDigest: evidence.capture.artifactDigest },
    schemaBeforeDigest: evidence.expectedGuard.schemaBeforeDigest,
    schemaAfterDigest: evidence.expectedGuard.schemaAfterDigest,
    guardTransition,
    allowedDeltaManifest: refOf(allowedDelta),
    targetRowsDigest: targetRowsBody.targetRowsDigest,
    sourceToTargetManifest: evidence.profileBindingRef,
    committedAuthority: "profile",
  };
  const payloadDigest = digestJson({ ...receiptBody, planRef: { planId: input.planId, digest: planDigest } });
  const commitInput: CommitAInput = {
    activationId: input.activationId, requestId: input.requestId, planId: input.planId,
    planDigest, physicalSourceRef: evidence.physicalSourceRef, snapshotReceiptRef: input.snapshotReceiptRef,
    capture: evidence.capture, receiptBody, payloadDigest,
    profiles: evidence.profiles, bindings: evidence.bindings,
  };
  const requestDigest = commitProfileTakeoverRequestDigest({ source: input.source,
    takeoverPlan: { planId: input.planId, digest: planDigest }, requestId: input.requestId });
  const body = buildTakeoverPlanBody({ input: commitInput, s4PlanDigest: input.s4PlanDigest, requestDigest,
    predecessor: { record: { artifactId: control.journal_record_ref, digest: control.journal_digest },
      sequence: control.journal_sequence },
    previousArtifact, guardTransition, exactAllowedDelta: refOf(allowedDelta),
    plannedTargetManifest: refOf(targetRows), migrationId: input.plan.migrationId,
    source: input.source, afterEvidenceRef: evidence.guardEvidenceRef });
  const plan = await publish("m2-takeover-plan", body);
  return { plan, evidence, targetRows, allowedDelta, receiptBody };
}
