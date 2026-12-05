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
  readonly requestDigest: Digest;
  readonly predecessor: JournalAnchor;
  readonly ownerGeneration: PositiveCounter;
  readonly fenceEpoch: PositiveCounter;
  readonly guardTransition: GuardTransition;
  readonly exactAllowedDelta: EvidenceRef;
  readonly plannedTargetManifest: EvidenceRef;
}

const digest = (value: unknown): value is Digest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const counter = (value: unknown): value is PositiveCounter => typeof value === "string" && /^[1-9][0-9]*$/.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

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
    || !positive(input.predecessor.sequence) || !counter(input.ownerGeneration) || !counter(input.fenceEpoch)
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
    migrationId: input.migrationId, event: "s2_profile_committed" as const, phase: "s2_profile_committed" as const,
    body, bindings: Object.freeze({}) });
}
