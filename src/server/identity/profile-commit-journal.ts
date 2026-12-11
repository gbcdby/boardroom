import type {
  ActivationRef, EvidenceRef, GuardTransition, JournalAnchor, TakeoverPlanRef,
} from "./internal/m2-durable-types.ts";

type Digest = string;
type Id = string;
type PositiveCounter = string;

export interface ProfileCommitJournalInput {
  readonly activation: ActivationRef;
  readonly takeoverPlan: TakeoverPlanRef;
  readonly physicalSource: EvidenceRef;
  readonly migrationId: Id;
  readonly s4PlanDigest: Digest;
  readonly requestId: string;
  readonly requestDigest: Digest;
  readonly predecessor: { record: { artifactId: string; digest: Digest }; sequence: number };
  readonly previousArtifact: { ref: string; sha256: Digest; bytes: string };
  readonly ownerGeneration: number;
  readonly fenceEpoch: number;
  readonly source: { readonly kind: "sqlite" | "postgres"; readonly databaseInstanceId: string; readonly identityDigest: Digest };
  readonly plan: { readonly ref: string; readonly sha256: Digest; readonly bytes: string };
  readonly activationReceipt: { readonly ref: string; readonly sha256: Digest; readonly bytes: string };
  readonly takeoverPlanArtifact: { readonly ref: string; readonly sha256: Digest; readonly bytes: string };
  readonly guardTransition: GuardTransition;
  readonly exactAllowedDelta: EvidenceRef;
  readonly plannedTargetManifest: EvidenceRef;
}

const digest = (value: unknown): value is Digest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * 提交 journal 中 takeover plan 的两种 digest 必须分离（见 ticket #153 设计裁决 7630799669）：
 * - 逻辑 plan digest：来自 CommitAInput.planDigest，写入 body.takeoverPlan.digest 与 receipt.planRef.digest；
 * - artifact 字节 sha：来自已登记 artifact ref 的 sha256，写入 bindings.takeoverPlan。
 * 二者不得相同：body 内嵌 planDigest，若令其等于 artifact 字节 sha 会形成自引用无固定点。
 */
export function profileCommitJournalTakeoverRefs(
  input: { readonly planId: string; readonly planDigest: string },
  planRef: { readonly ref: string; readonly sha256: string; readonly bytes: string },
): { readonly takeoverPlan: TakeoverPlanRef; readonly takeoverPlanArtifact: { readonly ref: string; readonly sha256: string; readonly bytes: string } } {
  if (!digest(input.planDigest) || !digest(planRef.sha256)) throw new Error("invalid_profile_commit_journal");
  if (input.planDigest === planRef.sha256) throw new Error("takeover_plan_digest_self_reference");
  return Object.freeze({
    takeoverPlan: Object.freeze({ planId: input.planId, digest: input.planDigest }),
    takeoverPlanArtifact: Object.freeze({ ref: planRef.ref, sha256: planRef.sha256, bytes: planRef.bytes }),
  });
}

/**
 * 只构造 body/bindings，不接受 ref、sha256、成功标志或任意 SQL。
 * 调用方必须把已登记 artifact 的引用与同一事务观察传给这里。
 */
export function buildProfileCommitJournal(input: ProfileCommitJournalInput) {
  if (!input || !input.activation || !digest(input.activation.digest) || !input.activation.activationId
    || !input.takeoverPlan || !digest(input.takeoverPlan.digest) || !input.takeoverPlan.planId
    || !input.physicalSource || !digest(input.physicalSource.digest) || !input.physicalSource.artifactId
    || !input.migrationId || !digest(input.s4PlanDigest) || !digest(input.requestDigest)
    || !input.predecessor || !digest(input.predecessor.record.digest) || !input.predecessor.record.artifactId
    || !input.previousArtifact || !digest(input.previousArtifact.sha256) || !input.previousArtifact.ref
    || !positive(input.predecessor.sequence) || !positive(input.ownerGeneration) || !positive(input.fenceEpoch)
    || !input.source || !digest(input.source.identityDigest) || !input.plan || !digest(input.plan.sha256)
    || !input.activationReceipt || !digest(input.activationReceipt.sha256)
    || !input.takeoverPlanArtifact || !digest(input.takeoverPlanArtifact.sha256)
    || !input.guardTransition || !input.exactAllowedDelta || !digest(input.exactAllowedDelta.digest)
    || !input.plannedTargetManifest || !digest(input.plannedTargetManifest.digest)) throw new Error("invalid_profile_commit_journal");
  const body = Object.freeze({
    formatVersion: 1 as const, eventKind: "s2_profile_committed" as const, phase: "s2_profile_committed" as const,
    activation: Object.freeze({ ...input.activation }), takeoverPlan: Object.freeze({ ...input.takeoverPlan }),
    physicalSource: Object.freeze({ ...input.physicalSource }), migrationId: input.migrationId,
    s4PlanDigest: input.s4PlanDigest, requestDigest: input.requestDigest,
    predecessor: Object.freeze({ record: Object.freeze({ ...input.predecessor.record }), sequence: input.predecessor.sequence }),
    ownerGeneration: input.ownerGeneration, fenceEpoch: input.fenceEpoch,
    guardTransition: input.guardTransition, exactAllowedDelta: Object.freeze({ ...input.exactAllowedDelta }),
    plannedTargetManifest: Object.freeze({ ...input.plannedTargetManifest }),
    after: Object.freeze({ admission: "sealed" as const, journal: "SELF" as const, terminal: null }),
  });
  return Object.freeze({ formatVersion: 4 as const, kind: "journal" as const,
    migrationId: input.migrationId, sequence: input.predecessor.sequence + 1,
    previous: Object.freeze({ ...input.previousArtifact }), source: Object.freeze({ ...input.source }),
    plan: Object.freeze({ ...input.plan }), requestId: input.requestId, requestDigest: input.requestDigest,
    fenceEpoch: input.fenceEpoch, ownerGeneration: input.ownerGeneration,
    event: "s2_profile_committed" as const, phase: "s2_profile_committed" as const,
    body, bindings: Object.freeze({ activationReceipt: Object.freeze({ ...input.activationReceipt }),
      takeoverPlan: Object.freeze({ ...input.takeoverPlanArtifact }) }) });
}
