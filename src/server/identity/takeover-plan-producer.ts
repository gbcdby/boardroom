import { digestJson } from "../storage/maintenance/canonical.ts";
import { commitProfileTakeoverRequestDigest } from "./m2-maintenance-evidence.ts";
import type { CommitAInput } from "./config-takeover-commit.ts";
import type { GuardTransition } from "./internal/m2-durable-types.ts";
import { takeoverPlanSchema, type TakeoverPlanArtifact } from "./takeover-plan-artifact.ts";

/**
 * 上层 A 准备阶段的核心确定性投影（ticket #153 设计裁决 7630799669，producer）。
 *
 * 职责边界：把"已由受信 A 准备流程观察/构造好的"输入投影成符合 takeoverPlanSchema
 * 的 body，并保证两类 digest 的关系等式：
 *   P（逻辑 plan digest）= digestJson(计划逻辑内容)，不含、不依赖 artifact 字节 sha；
 *   body.planDigest = receipt.planRef.digest = journal.body.takeoverPlan.digest = P；
 *   payloadDigest = digestJson({...receiptBody, planRef:{planId, digest:P}})；
 *   A（artifact 字节 sha）= sha256(canonical(body))，由 ArtifactStore.putJson 在写入时产生，
 *   写入 bindings.takeoverPlan.sha256，绝不写进 body（否则自引用无固定点）。
 *
 * 这不是完整 service：它不做 IO、不接触真实库、不发布 artifact。真实 observation
 * （journal anchor、guard transition、evidence digests、profiles/bindings）由调用方
 * 从受信 A 准备流程提供。fail-closed：任何字段不合 schema 或 digest 关系不成立即拒绝。
 */
export interface TakeoverPlanBodyInput {
  readonly input: CommitAInput;
  readonly s4PlanDigest: string;
  readonly requestDigest: string;
  readonly predecessor: { readonly record: { readonly artifactId: string; readonly digest: string }; readonly sequence: number };
  readonly previousArtifact: { readonly ref: string; readonly sha256: string; readonly bytes: string };
  readonly guardTransition: GuardTransition;
  readonly exactAllowedDelta: { readonly artifactId: string; readonly digest: string };
  readonly plannedTargetManifest: { readonly artifactId: string; readonly digest: string };
  readonly migrationId: string;
  readonly source: { readonly kind: "sqlite" | "postgres"; readonly databaseInstanceId: string; readonly identityDigest: string };
  readonly afterEvidenceRef: { readonly artifactId: string; readonly digest: string };
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function fail(detail: string): never { throw new Error(`build_takeover_plan:${detail}`); }

/** 逻辑 plan digest：仅由计划逻辑内容派生，不含 artifact 字节 sha，无固定点。 */
export function takeoverPlanLogicalDigest(input: TakeoverPlanBodyInput): string {
  return digestJson({
    activationId: input.input.activationId,
    requestId: input.input.requestId,
    planId: input.input.planId,
    migrationId: input.migrationId,
    profiles: input.input.profiles,
    bindings: input.input.bindings,
  });
}

export function buildTakeoverPlanBody(args: TakeoverPlanBodyInput): TakeoverPlanArtifact {
  const { input } = args;
  if (!isHash(args.s4PlanDigest) || !isHash(args.requestDigest)) fail("invalid_evidence_digest");
  if (!isHash(args.predecessor.record.digest) || !(args.predecessor.sequence > 0)) fail("invalid_predecessor");
  if (!isHash(args.previousArtifact.sha256) || !/^[0-9]+$/.test(args.previousArtifact.bytes)) fail("invalid_previous_artifact");
  if (!isHash(args.exactAllowedDelta.digest) || !isHash(args.plannedTargetManifest.digest)) fail("invalid_manifest_digest");
  if (Object.hasOwn(input.receiptBody, "ref")) fail("receipt_body_ref_override");

  const planDigest = takeoverPlanLogicalDigest(args);
  if (!isHash(planDigest)) fail("invalid_logical_digest");
  const payloadDigest = digestJson({ ...input.receiptBody, planRef: { planId: input.planId, digest: planDigest } });
  // fail-closed：调用方提供的 CommitAInput 必须与确定性计算值一致，不得静默覆盖。
  if (input.planDigest !== planDigest) fail("input_plan_digest_mismatch");
  if (input.payloadDigest !== payloadDigest) fail("input_payload_digest_mismatch");
  const expectedRequestDigest = commitProfileTakeoverRequestDigest({
    source: args.source,
    takeoverPlan: { planId: input.planId, digest: planDigest },
    requestId: input.requestId,
  });
  if (args.requestDigest !== expectedRequestDigest) fail("request_digest_mismatch");

  const body = {
    contract: "m2-maintenance-takeover-plan/r1" as const,
    activationId: input.activationId,
    requestId: input.requestId,
    planId: input.planId,
    planDigest,
    source: args.source,
    afterEvidenceRef: args.afterEvidenceRef,
    physicalSourceRef: input.physicalSourceRef,
    snapshotReceiptRef: input.snapshotReceiptRef,
    captureRef: {
      captureId: input.capture.captureId, sourceDigest: input.capture.sourceDigest,
      artifactDigest: input.capture.artifactDigest, captureJson: input.capture.captureJson,
    },
    receiptBody: input.receiptBody,
    payloadDigest,
    s4PlanDigest: args.s4PlanDigest,
    requestDigest: args.requestDigest,
    predecessor: { record: args.predecessor.record, sequence: args.predecessor.sequence },
    previousArtifact: args.previousArtifact,
    guardTransition: args.guardTransition,
    exactAllowedDelta: args.exactAllowedDelta,
    plannedTargetManifest: args.plannedTargetManifest,
    profiles: input.profiles,
    bindings: input.bindings,
  };
  // fail-closed：构造结果必须满足消费者侧的严格 schema。
  const parsed = takeoverPlanSchema.safeParse(body);
  if (!parsed.success) fail("schema_mismatch");
  return parsed.data;
}
