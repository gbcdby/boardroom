import { z } from "zod";
import { canonicalJson, digestJson, sha256 } from "./canonical.ts";
import { buildPgExpectedAfter, buildPgPhysicalEvidence } from "../../identity/pg-takeover-artifacts.ts";
import { PG_TAKEOVER_DRAFT_KINDS as kinds, PG_TAKEOVER_MAX_BYTES, checkedPgValue,
  pgTakeoverContextSchema, pgExpectedAfterSchema, pgDraftRefSchema, pgPhysicalEvidenceSchema } from "../../identity/pg-takeover-contract.ts";

// EV-PG-R: detached, hypothetical value classifier only. None of these shapes
// is a registered journal/object/receipt, a native owner handle, or an O2 proof.
// No caller-supplied value (including "closed" or "fresh-owner-observation")
// can establish live authority, durable readback or the outcome of COMMIT.
const context = pgTakeoverContextSchema;
const fields = context.innerType().shape;
const hash = fields.rootDigest;
const id = fields.requestId;
const uint = fields.fenceEpoch;
const head = fields.predecessor;
const source = fields.source;
const semantic = pgExpectedAfterSchema.shape.after;
const physicalIdentity = pgPhysicalEvidenceSchema.shape.sourceIdentity;
const expectedRef = pgDraftRefSchema(kinds.expectedAfter);
const physicalRef = pgDraftRefSchema(kinds.physical);
const operation = z.enum(["A", "K"]); // distinct draft operation domains, no K command route
const rawText = z.string().min(1).max(PG_TAKEOVER_MAX_BYTES);
const intentSchema = z.object({ operation, context, requestDigest: hash, payloadDigest: hash,
  expectedAfter: pgExpectedAfterSchema, expectedAfterRef: expectedRef,
  // Control projection excludes the independently bound head/fence/owner.
  beforePhysicalCatalogDigest: hash, beforeControlDigest: hash, afterControlDigest: hash,
}).strict();
// A hypothetical anchor projection, with its own explicit non-persisted contract.
// Its canonical bytes and full reference must match the current head in this
// model; a future actual journal reader must not deserialize this draft as one.
const journalSchema = z.object({ contract: z.literal("pg-takeover-reconcile-draft/r1"), operation, context,
  requestDigest: hash, payloadDigest: hash, expectedAfterRef: expectedRef, physicalRef, afterControlDigest: hash,
}).strict();
const bindingSchema = z.object({ source, activationId: id, migrationId: id, rootDigest: hash, baselineDigest: hash,
  policyDigest: hash, sourcePlanDigest: hash, head, fenceEpoch: uint, ownerGeneration: uint,
  ownerId: id, transactionId: pgPhysicalEvidenceSchema.shape.transactionId,
}).strict();
// Positive absence is scoped to the exact attempted operation and the current
// captured observation window; it is not reusable merely because the old head
// and before-state still match. Like all fields here, it is only a draft value.
const absenceSchema = z.object({ state: z.literal("absent"), operation, context,
  requestDigest: hash, payloadDigest: hash, expectedAfterRef: expectedRef, binding: bindingSchema,
}).strict();
const observationSchema = z.object({ evidence: z.literal("detached-draft-only"),
  freshness: z.enum(["fresh-owner-observation", "unknown"]), closure: z.enum(["closed", "unknown", "denied"]),
  current: bindingSchema,
  observed: z.object({ binding: bindingSchema, sourceIdentity: physicalIdentity, semantic,
    physicalCatalogDigest: hash, controlDigest: hash }).strict(),
  anchor: z.discriminatedUnion("state", [absenceSchema,
    z.object({ state: z.literal("unknown") }).strict(), z.object({ state: z.literal("orphan") }).strict(),
    z.object({ state: z.literal("present"), journal: journalSchema, journalBytes: rawText,
      physical: pgPhysicalEvidenceSchema, physicalBytes: rawText }).strict()]),
}).strict();
const inputSchema = z.object({ intent: intentSchema, observation: observationSchema }).strict();
export type PgTakeoverReconcileDraftInput = z.input<typeof inputSchema>;
export type PgTakeoverReconcileDraftDisposition = "recover-readback-suggestion" | "retry-original-suggestion" | "blocked" | "reject";
export type PgTakeoverReconcileDraftResult = Readonly<{ disposition: PgTakeoverReconcileDraftDisposition;
  executable: false; authority: "not-issued" }>;
function result(disposition: PgTakeoverReconcileDraftDisposition): PgTakeoverReconcileDraftResult {
  return Object.freeze({ disposition, executable: false, authority: "not-issued" });
}
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

/** Classifies a hypothetical lost response without consulting or changing any
 * DB, artifact, lock, authority, journal, or control. Inputs are bounded,
 * detached and strict; this returns no receipt and no permission to retry.
 * PG-EV-05/PG-K-03 actual proofs require a fresh independently admitted O2
 * owner and actual source/transaction/readback; this is not that interface.
 */
export function classifyPgTakeoverReconcileDraft(input: unknown): PgTakeoverReconcileDraftResult {
  try {
    const { intent, observation } = checkedPgValue(inputSchema, input);
    const { context: original, expectedAfter: expected } = intent;
    const { current, observed, anchor } = observation;
    const predicted = buildPgExpectedAfter(expected);
    if (!same(original, expected.context) || !same(predicted.ref, intent.expectedAfterRef) || same(expected.before, expected.after))
      return result("reject"); // unchanged/no-op is not a committed mutation recovery
    if (observation.freshness !== "fresh-owner-observation" || observation.closure !== "closed" || anchor.state === "unknown")
      return result("blocked");
    if (anchor.state === "orphan") return result("reject");
    const { source: originalSource, activationId, migrationId, rootDigest, baselineDigest, policyDigest, sourcePlanDigest } = original;
    const { source: currentSource, activationId: currentActivation, migrationId: currentMigration,
      rootDigest: currentRoot, baselineDigest: currentBaseline, policyDigest: currentPolicy, sourcePlanDigest: currentPlan } = current;
    if (!same(current, observed.binding) || !same(originalSource, currentSource) || currentActivation !== activationId ||
      currentMigration !== migrationId || currentRoot !== rootDigest || currentBaseline !== baselineDigest ||
      currentPolicy !== policyDigest || currentPlan !== sourcePlanDigest ||
      observed.sourceIdentity.databaseInstanceId !== originalSource.databaseInstanceId ||
      digestJson(observed.sourceIdentity) !== originalSource.identityDigest) return result("reject");
    // A fresh observation's actual held owner/fence is NOT the original write's
    // immutable identity. R8 treats freshness as independent proof; absent a live
    // authority provider, do not propose even a hypothetical retry/recover from
    // equal or older scalar generations. Newer values are necessary here, not
    // sufficient for any actual proof, and are never returned as an admission.
    if (BigInt(current.fenceEpoch) <= BigInt(original.fenceEpoch) || BigInt(current.ownerGeneration) <= BigInt(original.ownerGeneration))
      return result("blocked");
    if (same(current.head, original.predecessor)) {
      return anchor.state === "absent" && anchor.operation === intent.operation && same(anchor.context, original) &&
        anchor.requestDigest === intent.requestDigest && anchor.payloadDigest === intent.payloadDigest &&
        same(anchor.expectedAfterRef, predicted.ref) && same(anchor.binding, current) && same(observed.semantic, expected.before) &&
        observed.physicalCatalogDigest === intent.beforePhysicalCatalogDigest && observed.controlDigest === intent.beforeControlDigest
        ? result("retry-original-suggestion") : result("reject");
    }
    if (anchor.state !== "present" || BigInt(current.head.sequence) !== BigInt(original.predecessor.sequence) + 1n)
      return result("reject");
    const { journal, journalBytes, physical, physicalBytes } = anchor;
    // Direct current successor only, full exact raw canonical ref/length. No
    // reverse digest search, ancestor adoption, or recovery from orphan objects.
    const actualJournalBytes = Buffer.from(journalBytes, "utf8");
    if (canonicalJson(journal) !== journalBytes || actualJournalBytes.length > PG_TAKEOVER_MAX_BYTES ||
      current.head.sha256 !== sha256(actualJournalBytes) || current.head.bytes !== String(actualJournalBytes.length) ||
      current.head.ref !== `journals/${migrationId}/${current.head.sequence}-${current.head.sha256}.json` ||
      journal.operation !== intent.operation || !same(journal.context, original) || journal.requestDigest !== intent.requestDigest ||
      journal.payloadDigest !== intent.payloadDigest || !same(journal.expectedAfterRef, predicted.ref) ||
      journal.afterControlDigest !== intent.afterControlDigest || observed.controlDigest !== intent.afterControlDigest ||
      !same(observed.semantic, expected.after) || !same(physical.sourceIdentity, observed.sourceIdentity) ||
      physical.physicalCatalogDigest !== observed.physicalCatalogDigest || physical.transactionId === current.transactionId)
      return result("reject");
    // Build actual semantic value from independent supplied observation; only
    // C's canonical bytes/ref math is reused, not predicted after as an actual.
    const observedAfter = { ...expected, after: observed.semantic };
    const physicalReadback = buildPgPhysicalEvidence(physical, observedAfter, predicted.bytes);
    if (physicalReadback.bytes.toString("utf8") !== physicalBytes || !same(physicalReadback.ref, journal.physicalRef))
      return result("reject");
    return result("recover-readback-suggestion");
  } catch {
    return result("reject");
  }
}
