import { canonicalJson, digestJson, parseCanonical, sha256 } from "../storage/maintenance/canonical.ts";
import { z } from "zod";
import {
  PG_TAKEOVER_DRAFT_KINDS as kinds, PG_TAKEOVER_DRAFT_ENCODING, PG_TAKEOVER_MAX_BYTES, checkedPgValue, boundedPgByteCopy, pgDraftRefSchema, assertSamePgDraft,
  assertPgPlanDigests, assertPgReceiptProjection, failPgContract, pgExpectedAfterSchema, pgTakeoverPlanSchema, pgPhysicalEvidenceSchema, pgPlanBindingSchema,
} from "./pg-takeover-contract.ts";
import type { PgDraftRef, PgTakeoverDraftKind } from "./pg-takeover-contract.ts";

// Private codec mechanics; externally callable builders/readers below always
// select one fixed schema and perform the appropriate semantic cross-checks.
function encodePgDraft<T, K extends PgTakeoverDraftKind>(kind: K, value: T) {
  const bytes = Buffer.from(canonicalJson(value), "utf8");
  if (!bytes.length || bytes.length > PG_TAKEOVER_MAX_BYTES) return failPgContract();
  const digest = sha256(bytes);
  const ref: PgDraftRef<K> = Object.freeze({ kind, contract: `${kind}/r1`, encoding: PG_TAKEOVER_DRAFT_ENCODING,
    ref: `snapshots/${digest}/${kind}.json`, sha256: digest, bytes: String(bytes.length) });
  return Object.freeze({ value, bytes, ref });
}
function decodePgDraft<T extends z.ZodTypeAny, K extends PgTakeoverDraftKind>(kind: K, schema: T, input: Uint8Array, reference: unknown) {
  const ref = checkedPgValue(pgDraftRefSchema(kind), reference);
  const actual = boundedPgByteCopy(input);
  if (String(actual.length) !== ref.bytes || sha256(actual) !== ref.sha256) return failPgContract();
  let value: unknown;
  try { value = parseCanonical(actual); } catch { return failPgContract(); }
  const decoded = encodePgDraft(kind, checkedPgValue(schema, value));
  // parseCanonical's TextDecoder may remove a BOM; compare actual bytes too.
  if (!decoded.bytes.equals(actual) || canonicalJson(decoded.ref) !== canonicalJson(ref)) return failPgContract();
  return decoded;
}

/** Pure prospective bytes/ref calculation, not ArtifactStore publication. */
export function buildPgExpectedAfter(input: unknown) {
  return encodePgDraft(kinds.expectedAfter, checkedPgValue(pgExpectedAfterSchema, input));
}
export function decodePgExpectedAfter(bytes: Uint8Array, reference: unknown) {
  return decodePgDraft(kinds.expectedAfter, pgExpectedAfterSchema, bytes, reference);
}

/** Commit A operation-domain P/payload/request formula, A raw SHA outside body.
 * The supplied expected bytes are only a value-level readback; caller has not
 * established persistence, trusted observations, source lock or authority. */
export function buildPgTakeoverPlan(input: unknown, expectedAfterBytes: Uint8Array) {
  const plan = checkedPgValue(pgTakeoverPlanSchema, input);
  const expected = decodePgExpectedAfter(expectedAfterBytes, plan.expectedAfterRef);
  assertSamePgDraft(plan.context, expected.value.context);
  assertPgReceiptProjection(plan, expected.value);
  assertPgPlanDigests(plan);
  const encoded = encodePgDraft(kinds.plan, plan);
  if (encoded.ref.sha256 === plan.planDigest) return failPgContract();
  return encoded;
}
export function decodePgTakeoverPlan(bytes: Uint8Array, reference: unknown, expectedAfterBytes: Uint8Array) {
  const plan = decodePgDraft(kinds.plan, pgTakeoverPlanSchema, bytes, reference);
  const expected = decodePgExpectedAfter(expectedAfterBytes, plan.value.expectedAfterRef);
  assertSamePgDraft(plan.value.context, expected.value.context);
  assertPgReceiptProjection(plan.value, expected.value);
  assertPgPlanDigests(plan.value);
  if (plan.ref.sha256 === plan.value.planDigest) return failPgContract();
  return plan;
}

/** Strict detached projection only: NOT a journal or receipt decoder, and not
 * the final persisted reader. The historical r1/r2 routes remain untouched. */
export function verifyPgPlanBindings(bytes: Uint8Array, reference: unknown, expectedAfterBytes: Uint8Array, input: unknown): void {
  const plan = decodePgTakeoverPlan(bytes, reference, expectedAfterBytes);
  const binding = checkedPgValue(pgPlanBindingSchema, input);
  const logical = { planId: plan.value.context.planId, digest: plan.value.planDigest };
  assertSamePgDraft(binding.receiptPlanRef, logical);
  assertSamePgDraft(binding.journalTakeoverPlan, logical);
  if (binding.takeoverPlanArtifactSha256 !== plan.ref.sha256 || binding.payloadDigest !== plan.value.payloadDigest ||
      binding.requestDigest !== plan.value.requestDigest) return failPgContract();
}

/** Independent semantic after value is mandatory, not inferred from physical
 * digest or copied from expected bytes. Future O/A supplies real same-xact
 * observations+physical catalog evidence; this codec only compares shape,
 * exact canonical body/ref and source identity digest, never trust or durability. */
export function buildPgPhysicalEvidence(input: unknown, observedAfter: unknown, expectedAfterBytes: Uint8Array) {
  const physical = checkedPgValue(pgPhysicalEvidenceSchema, input);
  const expected = decodePgExpectedAfter(expectedAfterBytes, physical.observedAfterRef);
  const observed = buildPgExpectedAfter(observedAfter);
  if (!expected.bytes.equals(observed.bytes)) return failPgContract();
  assertSamePgDraft(observed.ref, physical.observedAfterRef);
  assertSamePgDraft(physical.context, observed.value.context);
  if (physical.sourceIdentity.databaseInstanceId !== physical.context.source.databaseInstanceId ||
      digestJson(physical.sourceIdentity) !== physical.context.source.identityDigest) return failPgContract();
  return encodePgDraft(kinds.physical, physical);
}
export function decodePgPhysicalEvidence(bytes: Uint8Array, reference: unknown, observedAfter: unknown, expectedAfterBytes: Uint8Array) {
  const physical = decodePgDraft(kinds.physical, pgPhysicalEvidenceSchema, bytes, reference);
  const rebuilt = buildPgPhysicalEvidence(physical.value, observedAfter, expectedAfterBytes);
  if (!physical.bytes.equals(rebuilt.bytes)) return failPgContract();
  return physical;
}
