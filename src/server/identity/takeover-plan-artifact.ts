import { z } from "zod";
import { digestJson } from "../storage/maintenance/canonical.ts";
import type { CommitAInput } from "./config-takeover-commit.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceRef = z.object({ artifactId: z.string().min(1), digest: hash }).strict();
const content = z.record(z.string(), z.unknown());
const sourceRef = z.object({
  kind: z.enum(["sqlite", "postgres"]),
  databaseInstanceId: z.string().min(1),
  identityDigest: hash,
}).strict();

/** 受信维护入口唯一接受的提交 A 计划体；正文只能来自 ArtifactStore 中已登记的 artifact。 */
export const takeoverPlanSchema = z.object({
  // 与冻结的 M2 durable TakeoverPlan（m2-durable-types.ts:104）隔离：两者字段集不同，不得共用 contract。
  contract: z.literal("m2-maintenance-takeover-plan/r1"),
  activationId: z.string().min(1), requestId: z.string().min(1), planId: z.string().min(1), planDigest: hash,
  source: sourceRef, afterEvidenceRef: evidenceRef,
  physicalSourceRef: evidenceRef, snapshotReceiptRef: evidenceRef,
  captureRef: z.object({ captureId: z.string().min(1), sourceDigest: hash, artifactDigest: hash, captureJson: z.string().min(1) }).strict(),
  receiptBody: content, payloadDigest: hash,
  s4PlanDigest: hash, requestDigest: hash,
  predecessor: z.object({ record: evidenceRef, sequence: z.number().int().positive() }).strict(),
  previousArtifact: z.object({ ref: z.string().min(1), sha256: hash, bytes: z.string().regex(/^(0|[1-9][0-9]*)$/) }).strict(),
  guardTransition: z.object({ protocolBefore: z.literal(1), protocolAfter: z.literal(2),
    guardBeforeDigest: hash, guardAfterDigest: hash, schemaBeforeDigest: hash, schemaAfterDigest: hash,
    writerFormat: z.literal("s2-profile-config/v1"), writerFormatDigest: hash,
    registeredUpgrade: evidenceRef }).strict(),
  exactAllowedDelta: evidenceRef, plannedTargetManifest: evidenceRef,
  profiles: z.array(z.object({ agentId: z.string().min(1), legacyRuntimeId: z.string().min(1), content }).strict()),
  bindings: z.array(z.object({ bindingId: z.string().min(1), agentId: z.string().min(1), projectId: z.string().min(1),
    groupId: z.string().min(1), memberId: z.string().min(1), originalLegacyBindingId: z.string().min(1), content }).strict()),
}).strict();

export type TakeoverPlanArtifact = z.infer<typeof takeoverPlanSchema>;

/**
 * 把已登记的 takeover plan 投影成提交 A 输入；payloadDigest 必须等于 body 的 canonical digest，
 * 不接受调用方自带的表决、成功标志或 ref 覆盖。
 */
export function buildCommitAInputFromTakeoverPlan(value: unknown): CommitAInput {
  const parsed = takeoverPlanSchema.safeParse(value);
  if (!parsed.success) throw new Error("invalid_takeover_plan");
  const plan = parsed.data;
  if (Object.hasOwn(plan.receiptBody, "ref")) throw new Error("takeover_plan_ref_override");
  const body = { ...plan.receiptBody, planRef: { planId: plan.planId, digest: plan.planDigest } };
  if (digestJson(body) !== plan.payloadDigest) throw new Error("takeover_plan_payload_digest_mismatch");
  return {
    activationId: plan.activationId, requestId: plan.requestId, planId: plan.planId, planDigest: plan.planDigest,
    physicalSourceRef: plan.physicalSourceRef, snapshotReceiptRef: plan.snapshotReceiptRef, capture: plan.captureRef,
    receiptBody: plan.receiptBody, payloadDigest: plan.payloadDigest,
    profiles: plan.profiles, bindings: plan.bindings,
  };
}
