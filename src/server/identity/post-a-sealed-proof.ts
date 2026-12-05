import type { ActivationRef, EvidenceRef, JournalAnchor, TakeoverPlanRef } from "./internal/m2-durable-types.ts";

type Digest = string;
const digest = (value: unknown): value is Digest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export interface PostASealedProofInput {
  readonly activation: ActivationRef;
  readonly takeoverPlan: TakeoverPlanRef;
  readonly physicalSource: EvidenceRef;
  readonly migrationId: string;
  readonly s4PlanDigest: Digest;
  readonly predecessor: JournalAnchor;
  readonly ownerGeneration: number;
  readonly fenceEpoch: number;
  readonly guardDigest: Digest;
  readonly schemaDigest: Digest;
  readonly frozenBusinessManifest: EvidenceRef;
  readonly preAnchorControlManifest: EvidenceRef;
  readonly sourceClientsManifest: EvidenceRef;
  readonly fullDataBeforeB: EvidenceRef;
  readonly sourceFilesManifest: EvidenceRef;
  readonly exactAllowedDeltaCheck: EvidenceRef;
}

const evidence = (value: unknown): value is EvidenceRef =>
  !!value && typeof value === "object" && typeof (value as EvidenceRef).artifactId === "string"
  && !!(value as EvidenceRef).artifactId && digest((value as EvidenceRef).digest);
const anchor = (value: unknown): value is JournalAnchor =>
  !!value && typeof value === "object" && evidence((value as JournalAnchor).record)
  && positive((value as JournalAnchor).sequence);

/**
 * 纯值构造器：A 后 sealedProof 的每一项都必须由同一事务观察派生；不这里生成 ref/bytes。
 */
export function buildPostASealedProof(input: PostASealedProofInput) {
  if (!input || !input.activation || !digest(input.activation.digest) || !input.activation.activationId
    || !input.takeoverPlan || !digest(input.takeoverPlan.digest) || !input.takeoverPlan.planId
    || !evidence(input.physicalSource) || !input.migrationId || !digest(input.s4PlanDigest)
    || !anchor(input.predecessor) || !positive(input.ownerGeneration) || !positive(input.fenceEpoch)
    || !digest(input.guardDigest) || !digest(input.schemaDigest)
    || !evidence(input.frozenBusinessManifest) || !evidence(input.preAnchorControlManifest)
    || !evidence(input.sourceClientsManifest) || !evidence(input.fullDataBeforeB)
    || !evidence(input.sourceFilesManifest) || !evidence(input.exactAllowedDeltaCheck)) throw new Error("invalid_post_a_sealed_proof");
  return Object.freeze({
    activation: Object.freeze({ ...input.activation }), takeoverPlan: Object.freeze({ ...input.takeoverPlan }),
    physicalSource: Object.freeze({ ...input.physicalSource }), migrationId: input.migrationId,
    s4PlanDigest: input.s4PlanDigest,
    predecessor: Object.freeze({ record: Object.freeze({ ...input.predecessor.record }), sequence: input.predecessor.sequence }),
    ownerGeneration: input.ownerGeneration, fenceEpoch: input.fenceEpoch, protocolVersion: 2 as const,
    guardDigest: input.guardDigest, schemaDigest: input.schemaDigest,
    frozenBusinessManifest: Object.freeze({ ...input.frozenBusinessManifest }),
    preAnchorControlManifest: Object.freeze({ ...input.preAnchorControlManifest }),
    sourceClientsManifest: Object.freeze({ ...input.sourceClientsManifest }),
    fullDataBeforeB: Object.freeze({ ...input.fullDataBeforeB }),
    sourceFilesManifest: Object.freeze({ ...input.sourceFilesManifest }),
    exactAllowedDeltaCheck: Object.freeze({ ...input.exactAllowedDeltaCheck }),
  });
}
