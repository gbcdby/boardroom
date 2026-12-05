import type { ActivationRef, JournalAnchor, TakeoverPlanRef } from "./internal/m2-durable-types.ts";

type Digest = string;
type EvidenceRef = { readonly artifactId: string; readonly digest: Digest };
type ArtifactRef = { readonly ref: string; readonly sha256: Digest; readonly bytes: string };

export interface ProfileCompletionInput {
  readonly activation: ActivationRef;
  readonly takeoverPlan: TakeoverPlanRef;
  readonly migrationId: string;
  readonly s4PlanDigest: Digest;
  readonly sourceIdentityDigest: Digest;
  readonly epochBefore: number;
  readonly epochAfter: number;
  readonly terminal: JournalAnchor;
}

const digest = (value: unknown): value is Digest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** 终态绑定只由同一 sealed proof 的观察派生；不接受调用方自报摘要或成功标志。 */
export function buildProfileCompletionBinding(input: ProfileCompletionInput) {
  if (!input || !input.activation || !digest(input.activation.digest) || !input.activation.activationId
    || !input.takeoverPlan || !digest(input.takeoverPlan.digest) || !input.takeoverPlan.planId
    || !input.migrationId || !digest(input.s4PlanDigest) || !digest(input.sourceIdentityDigest)
    || !nonnegative(input.epochBefore) || !nonnegative(input.epochAfter) || input.epochAfter !== input.epochBefore + 1
    || !input.terminal || !positive(input.terminal.sequence) || !input.terminal.record
    || !input.terminal.record.artifactId || !digest(input.terminal.record.digest)) throw new Error("invalid_profile_completion");
  return Object.freeze({
    activation: Object.freeze({ ...input.activation }), takeoverPlan: Object.freeze({ ...input.takeoverPlan }),
    migrationId: input.migrationId, s4PlanDigest: input.s4PlanDigest,
    sourceIdentityDigest: input.sourceIdentityDigest, epochBefore: input.epochBefore, epochAfter: input.epochAfter,
    terminal: Object.freeze({ record: Object.freeze({ ...input.terminal.record }), sequence: input.terminal.sequence }),
  });
}

export interface ProfileCompletionJournalInput extends ProfileCompletionInput {
  readonly physicalSource: EvidenceRef;
  readonly requestId: string;
  readonly requestDigest: Digest;
  readonly predecessor: JournalAnchor;
  readonly previousArtifact: ArtifactRef;
  readonly ownerGeneration: number;
  readonly sealedProof: EvidenceRef;
  readonly guardDigest: Digest;
  readonly schemaDigest: Digest;
  readonly source: { readonly kind: "sqlite" | "postgres"; readonly databaseInstanceId: string; readonly identityDigest: Digest };
  readonly plan: ArtifactRef;
  readonly sealedProofArtifact: ArtifactRef;
  readonly activationReceiptArtifact: ArtifactRef;
  readonly takeoverPlanArtifact: ArtifactRef;
}

/** v4 完成 journal：必须同时指向 terminal 绑定与 sealedProof artifact。 */
export function buildProfileCompletionJournal(input: ProfileCompletionJournalInput) {
  const binding = buildProfileCompletionBinding(input);
  if (!input.physicalSource || !digest(input.physicalSource.digest) || !input.physicalSource.artifactId
    || !input.requestId || !digest(input.requestDigest) || !input.predecessor || !positive(input.predecessor.sequence)
    || !input.predecessor.record?.artifactId || !digest(input.predecessor.record.digest)
    || !input.previousArtifact || !digest(input.previousArtifact.sha256) || !input.previousArtifact.ref
    || !positive(input.ownerGeneration) || !input.sealedProof || !digest(input.sealedProof.digest)
    || !digest(input.guardDigest) || !digest(input.schemaDigest) || !input.source || !digest(input.source.identityDigest)
    || !input.plan || !digest(input.plan.sha256) || !input.sealedProofArtifact || !digest(input.sealedProofArtifact.sha256)
    || !input.activationReceiptArtifact || !digest(input.activationReceiptArtifact.sha256)
    || !input.takeoverPlanArtifact || !digest(input.takeoverPlanArtifact.sha256)) throw new Error("invalid_profile_completion_journal");
  const body = Object.freeze({
    formatVersion: 1 as const, eventKind: "s2_profile_completed" as const, phase: "s2_profile_completed" as const,
    activation: binding.activation, takeoverPlan: binding.takeoverPlan, physicalSource: Object.freeze({ ...input.physicalSource }),
    migrationId: input.migrationId, s4PlanDigest: input.s4PlanDigest, requestDigest: input.requestDigest,
    predecessor: Object.freeze({ record: Object.freeze({ ...input.predecessor.record }), sequence: input.predecessor.sequence }),
    ownerGeneration: input.ownerGeneration, fenceEpochBefore: input.epochBefore,
    sealedProof: Object.freeze({ ...input.sealedProof }),
    after: Object.freeze({ admission: "open" as const, fenceEpoch: input.epochAfter, activeMigrationId: null,
      planDigest: null, ownerGeneration: input.ownerGeneration, protocolVersion: 2 as const,
      guardDigest: input.guardDigest, journal: "SELF" as const, completionBinding: "SELF_BINDING" as const }),
  });
  return Object.freeze({ binding, journal: Object.freeze({
    formatVersion: 4 as const, kind: "journal" as const, migrationId: input.migrationId,
    sequence: input.predecessor.sequence + 1, previous: Object.freeze({ ...input.previousArtifact }),
    source: Object.freeze({ ...input.source }), plan: Object.freeze({ ...input.plan }),
    requestId: input.requestId, requestDigest: input.requestDigest, fenceEpoch: input.epochBefore,
    ownerGeneration: input.ownerGeneration, event: "s2_profile_completed" as const,
    phase: "s2_profile_completed" as const, body,
    bindings: Object.freeze({ activationReceipt: Object.freeze({ ...input.activationReceiptArtifact }),
      takeoverPlan: Object.freeze({ ...input.takeoverPlanArtifact }) }),
  }) });
}
