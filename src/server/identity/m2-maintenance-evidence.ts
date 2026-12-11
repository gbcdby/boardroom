import { z } from "zod";
import { digestJson } from "../storage/maintenance/canonical.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/);
const evidenceRef = z.object({ artifactId: z.string().min(1), digest: hash }).strict();
const artifactRef = z.object({ ref: z.string().min(1), sha256: hash, bytes: decimal }).strict();
const sourceRef = z.object({
  kind: z.enum(["sqlite", "postgres"]),
  databaseInstanceId: z.string().min(1),
  identityDigest: hash,
}).strict();
const content = z.record(z.string(), z.unknown());

/** T-EV1 / EV-D1：maintenance-native evidence 的 kind 与 contract，均不占用冻结 M2 标识。 */
export const MAINTENANCE_EVIDENCE_CONTRACTS = Object.freeze({
  physicalSource: { kind: "m2-maintenance-physical-source", contract: "m2-maintenance-physical-source-observation/r1" },
  legacyCapture: { kind: "m2-maintenance-legacy-capture", contract: "m2-maintenance-legacy-capture/r1" },
  upgradeDescriptor: { kind: "m2-maintenance-upgrade-descriptor", contract: "m2-maintenance-registered-upgrade-descriptor/r1" },
  guardTransition: { kind: "m2-maintenance-guard-transition-evidence", contract: "m2-maintenance-guard-transition/r1" },
  controlObservation: { kind: "m2-maintenance-control-observation", contract: "m2-maintenance-control-observation/r1" },
  allowedDelta: { kind: "m2-maintenance-allowed-delta", contract: "m2-maintenance-allowed-delta-manifest/r1" },
  targetRows: { kind: "m2-maintenance-target-rows", contract: "m2-maintenance-target-rows-manifest/r1" },
  profileBindingProjection: { kind: "m2-maintenance-profile-binding-projection", contract: "m2-maintenance-profile-binding-projection/r1" },
} as const);

const physicalSourceSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.physicalSource.contract),
  source: sourceRef,
  sourceIdentity: z.record(z.string(), z.unknown()),
  observedAt: z.string().min(1),
  controlRoot: z.object({
    path: z.string().min(1), device: z.string().min(1), inode: z.string().min(1), hostIdentityDigest: hash,
  }).strict(),
  sourcePlan: artifactRef,
}).strict();

const legacyCaptureSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.contract),
  captureId: z.string().min(1), sourceDigest: hash, captureJson: z.string().min(1),
  tables: z.array(z.object({ table: z.string().min(1), count: decimal, rowsDigest: hash }).strict()),
}).strict();

const upgradeDescriptorSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.upgradeDescriptor.contract),
  schemaMigration: z.literal(22), configFormat: z.literal(1),
  protocolBefore: z.literal(1), protocolAfter: z.literal(2),
  writerFormat: z.literal("s2-profile-config/v1"), writerFormatDigest: hash,
  sourceBackend: z.enum(["sqlite", "postgres"]),
  schemaBeforeDigest: hash, schemaAfterDigest: hash, guardBeforeDigest: hash, guardAfterDigest: hash,
  targetSchemaRefs: z.array(artifactRef).nonempty(),
  guardTransitionRef: evidenceRef,
}).strict();

const guardTransitionEvidenceSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.contract),
  schemaBeforeDigest: hash, schemaAfterDigest: hash, guardBeforeDigest: hash, guardAfterDigest: hash,
}).strict();

const controlObservationSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.contract),
  source: sourceRef, observedAt: z.string().min(1),
  state: z.record(z.string(), z.unknown()),
  clients: z.array(z.record(z.string(), z.unknown())),
}).strict();

const controlRuleSchema = z.object({
  kind: z.literal("m2-a-exact-control-transition/r1"),
  before: evidenceRef,
  coordinatorClientId: z.string().min(1),
  terminal: z.null(),
  anchor: z.literal("SELF_J_A"),
}).strict();

const allowedDeltaSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.contract),
  source: sourceRef, planId: z.string().min(1), seedRef: evidenceRef, beforeDigest: hash,
  beforeRef: evidenceRef, afterRef: evidenceRef, sourceToTargetRef: evidenceRef, controlBeforeRef: evidenceRef,
  targetRowsDigest: hash, upgradeRef: evidenceRef,
  schemaBeforeDigest: hash, schemaAfterDigest: hash,
  controlRule: controlRuleSchema,
}).strict().refine(value => value.beforeDigest === value.beforeRef.digest
  && value.controlRule.before.digest === value.controlBeforeRef.digest, { message: "evidence_ref_digest_mismatch" });

const targetRowsSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.targetRows.contract),
  source: sourceRef, seedRef: evidenceRef, captureRef: evidenceRef, targetRowsDigest: hash,
  rows: z.record(z.string(), z.unknown()),
}).strict();

const profileBindingProjectionSchema = z.object({
  contract: z.literal(MAINTENANCE_EVIDENCE_CONTRACTS.profileBindingProjection.contract),
  source: sourceRef,
  profiles: z.array(z.object({ agentId: z.string().min(1), legacyRuntimeId: z.string().min(1), content }).strict()),
  bindings: z.array(z.object({
    bindingId: z.string().min(1), agentId: z.string().min(1), projectId: z.string().min(1),
    groupId: z.string().min(1), memberId: z.string().min(1), originalLegacyBindingId: z.string().min(1), content,
  }).strict()),
}).strict();

const schemasByKind = new Map<string, z.ZodType>([
  [MAINTENANCE_EVIDENCE_CONTRACTS.physicalSource.kind, physicalSourceSchema],
  [MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.kind, legacyCaptureSchema],
  [MAINTENANCE_EVIDENCE_CONTRACTS.upgradeDescriptor.kind, upgradeDescriptorSchema],
  [MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.kind, guardTransitionEvidenceSchema],
  [MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.kind, controlObservationSchema],
  [MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.kind, allowedDeltaSchema],
  [MAINTENANCE_EVIDENCE_CONTRACTS.targetRows.kind, targetRowsSchema],
  [MAINTENANCE_EVIDENCE_CONTRACTS.profileBindingProjection.kind, profileBindingProjectionSchema],
]);

/** kind 与正文契约必须同时匹配；未知 kind、错 contract 或任何额外字段均 fail-closed。 */
export function parseMaintenanceEvidence(kind: string, value: unknown): unknown {
  const schema = schemasByKind.get(kind);
  if (!schema) throw new Error(`unknown_maintenance_evidence_kind:${kind}`);
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`invalid_maintenance_evidence:${kind}`);
  return parsed.data;
}

/** EV-D4：提交 A 的 requestDigest 公式；与 C3 maintenanceRequestDigest 按操作域隔离。 */
export function commitProfileTakeoverRequestDigest(input: {
  readonly source: { readonly kind: "sqlite" | "postgres"; readonly databaseInstanceId: string; readonly identityDigest: string };
  readonly takeoverPlan: { readonly planId: string; readonly digest: string };
  readonly requestId: string;
}): string {
  return digestJson({
    operation: "commit-profile-takeover",
    source: input.source,
    takeoverPlan: input.takeoverPlan,
    requestId: input.requestId,
  });
}
