import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, digestJson, sha256 } from "../src/server/storage/maintenance/canonical.ts";
import { buildPgExpectedAfter, buildPgPhysicalEvidence } from "../src/server/identity/pg-takeover-artifacts.ts";
import { classifyPgTakeoverReconcileDraft } from "../src/server/storage/maintenance/pg-takeover-reconcile.ts";

const h = (v: string) => v.repeat(64);
const sourceIdentity = { formatVersion: 1, kind: "postgres", systemIdentifier: "10", databaseOid: "20", databaseName: "synthetic",
  schemaOid: "21", schemaName: "public", serverAddress: "127.0.0.1", serverPort: 55432,
  descriptorDigest: h("a"), databaseInstanceId: "instance-1" };
const source = { kind: "postgres", databaseInstanceId: "instance-1", identityDigest: digestJson(sourceIdentity) };
const context = { source, activationId: "activation-1", requestId: "request-1", planId: "plan-1", migrationId: "migration-1",
  rootDigest: h("b"), baselineDigest: h("c"), policyDigest: h("d"), sourcePlanDigest: h("e"),
  predecessor: { sequence: "3", ref: `journals/migration-1/3-${h("f")}.json`, sha256: h("f"), bytes: "42" },
  fenceEpoch: "5", ownerGeneration: "6" };
const envelope = { formatVersion: 1, backend: "postgres", encoding: "canonical-pg-json/r1" };
const before = { catalogDigest: h("1"), guardDigest: h("2"), rowsDigest: h("3") };
const after = { catalogDigest: h("4"), guardDigest: h("5"), rowsDigest: h("6") };
const expected = { ...envelope, contract: "m2-maintenance-pg-expected-after/r1", context, before, after };
const expectedRef = buildPgExpectedAfter(expected).ref;
const physical = { ...envelope, contract: "m2-maintenance-pg-physical-observation/r1", context,
  observedAfterRef: expectedRef, sourceIdentity, transactionId: "42", physicalCatalogDigest: h("7") };
const physicalEncoded = buildPgPhysicalEvidence(physical, expected, buildPgExpectedAfter(expected).bytes);
function fixture(operation: "A" | "K" = "A", committed = true) {
  const intent = { operation, context, requestDigest: h("8"), payloadDigest: h("9"), expectedAfter: expected, expectedAfterRef: expectedRef,
    beforePhysicalCatalogDigest: h("0"), beforeControlDigest: h("1"), afterControlDigest: h("2") };
  const journal = { contract: "pg-takeover-reconcile-draft/r1", operation, context, requestDigest: intent.requestDigest,
    payloadDigest: intent.payloadDigest, expectedAfterRef: expectedRef, physicalRef: physicalEncoded.ref, afterControlDigest: intent.afterControlDigest };
  const journalBytes = canonicalJson(journal), sha = sha256(journalBytes);
  const head = committed ? { sequence: "4", ref: `journals/migration-1/4-${sha}.json`, sha256: sha, bytes: String(Buffer.byteLength(journalBytes)) } : context.predecessor;
  const binding = { source, activationId: context.activationId, migrationId: context.migrationId, rootDigest: context.rootDigest,
    baselineDigest: context.baselineDigest, policyDigest: context.policyDigest, sourcePlanDigest: context.sourcePlanDigest,
    head, fenceEpoch: "6", ownerGeneration: "7", ownerId: "fresh-owner", transactionId: "43" };
  const observation = { evidence: "detached-draft-only", freshness: "fresh-owner-observation", closure: "closed", current: binding,
    observed: { binding, sourceIdentity, semantic: committed ? after : before,
      physicalCatalogDigest: committed ? h("7") : h("0"), controlDigest: committed ? h("2") : h("1") },
    anchor: committed ? { state: "present" as const, journal, journalBytes, physical, physicalBytes: physicalEncoded.bytes.toString("utf8") } : { state: "absent" as const, operation, context, requestDigest: intent.requestDigest, payloadDigest: intent.payloadDigest, expectedAfterRef: expectedRef, binding },
  };
  return structuredClone({ intent, observation });
}
function result(input: unknown) { return classifyPgTakeoverReconcileDraft(input); }
function noAction(input: unknown) {
  const r = result(input);
  assert.ok(r.disposition === "reject" || r.disposition === "blocked", JSON.stringify(r));
  assert.equal(r.executable, false); assert.equal(r.authority, "not-issued");
}

test("A and K lost-response exact current anchored observation suggests read-only recovery, never executable", () => {
  for (const op of ["A", "K"] as const) {
    const input = fixture(op), original = structuredClone(input), r = result(input);
    assert.deepEqual(r, { disposition: "recover-readback-suggestion", executable: false, authority: "not-issued" });
    assert.deepEqual(input, original); assert.ok(Object.isFrozen(r));
    assert.deepEqual(result(input), r, "repeated classification never creates an effect");
  }
});

test("only untouched predecessor and observed absent operation anchor suggests retry", () => {
  for (const op of ["A", "K"] as const) {
    const input = fixture(op, false);
    assert.deepEqual(result(input), { disposition: "retry-original-suggestion", executable: false, authority: "not-issued" });
    noAction({ ...input, observation: { ...input.observation, anchor: { state: "orphan" } } });
    noAction({ ...input, observation: { ...input.observation, anchor: { state: "unknown" } } });
    for (const changed of [{ semantic: after }, { physicalCatalogDigest: h("7") }, { controlDigest: h("2") }])
      noAction({ ...input, observation: { ...input.observation, observed: { ...input.observation.observed, ...changed } } });
  }
});

test("wrong operation, request, payload, source, predecessor, expected reference, and fence cannot recover", () => {
  const input = fixture();
  for (const changes of [{ operation: "K" }, { requestDigest: h("0") }, { payloadDigest: h("0") },
    { context: { ...context, requestId: "other" } }, { context: { ...context, rootDigest: h("0") } },
    { context: { ...context, source: { ...source, databaseInstanceId: "other" } } },
    { context: { ...context, predecessor: { ...context.predecessor, bytes: "43" } } },
    { context: { ...context, fenceEpoch: "4" } }, { expectedAfterRef: { ...expectedRef, bytes: "1" } }])
    noAction({ ...input, intent: { ...input.intent, ...changes } });
});

test("current fresh binding must agree with observed window and never substitute successor or stale fence", () => {
  for (const committed of [true, false]) {
    const input = fixture("A", committed), current = input.observation.current;
    for (const changes of [{ head: { ...current.head, sequence: "5", ref: `journals/migration-1/5-${current.head.sha256}.json` } },
      { fenceEpoch: "4" }, { ownerGeneration: "5" }, { source: { ...source, identityDigest: h("0") } }, { rootDigest: h("0") }]) {
      const binding = { ...current, ...changes };
      noAction({ ...input, observation: { ...input.observation, current: binding, observed: { ...input.observation.observed, binding } } });
    }
    noAction({ ...input, observation: { ...input.observation, observed: { ...input.observation.observed, binding: { ...current, fenceEpoch: "7" } } } });
  }
});

test("actual semantic, physical identity and bound raw journal/evidence readback cannot be substituted", () => {
  const input = fixture(), observation = input.observation;
  assert.equal(observation.anchor.state, "present");
  for (const change of [{ semantic: { ...after, rowsDigest: h("0") } }, { physicalCatalogDigest: h("0") },
    { sourceIdentity: { ...sourceIdentity, schemaOid: "22" } }, { controlDigest: h("0") }])
    noAction({ ...input, observation: { ...observation, observed: { ...observation.observed, ...change } } });
  for (const anchor of [{ state: "absent" }, { state: "unknown" }, { state: "orphan" },
    { ...observation.anchor, journalBytes: "{}" }, { ...observation.anchor, physicalBytes: "{}" },
    { ...observation.anchor, physical: { ...physical, transactionId: "43" } },
    { ...observation.anchor, journal: { ...observation.anchor.journal, expectedAfterRef: { ...expectedRef, bytes: "1" } } }])
    noAction({ ...input, observation: { ...observation, anchor } });
});

test("unknown/denied authority, missing or forged fields and nonplain input fail closed", () => {
  const input = fixture(), { observation } = input;
  for (const changed of [{ freshness: "unknown" }, { closure: "unknown" }, { closure: "denied" }, { evidence: "trusted" },
    { executable: true }, { authority: "issued" }, { freshOwner: true }, { observed: null }])
    noAction({ ...input, observation: { ...observation, ...changed } });
  let getterCalled = false;
  const hostile = { ...input, get observation() { getterCalled = true; throw new Error("should not happen"); } };
  noAction(hostile); assert.equal(getterCalled, false);
  noAction(new Proxy(input, {})); noAction(null);
});

test("rehashing a wrong immutable journal context cannot transform it into current matching evidence", () => {
  const input = fixture();
  assert.equal(input.observation.anchor.state, "present");
  const anchor = input.observation.anchor;
  for (const change of [{ operation: "K" }, { requestDigest: h("0") }, { payloadDigest: h("0") },
    { context: { ...context, requestId: "other" } }, { context: { ...context, predecessor: { ...context.predecessor, bytes: "43" } } },
    { context: { ...context, fenceEpoch: "7" } }, { context: { ...context, ownerGeneration: "8" } },
    { context: { ...context, source: { ...source, identityDigest: h("0") } } }, { physicalRef: { ...physicalEncoded.ref, bytes: "1" } }]) {
    const journal = { ...anchor.journal, ...change }, journalBytes = canonicalJson(journal), digest = sha256(journalBytes);
    const head = { sequence: "4", ref: `journals/migration-1/4-${digest}.json`, sha256: digest, bytes: String(Buffer.byteLength(journalBytes)) };
    const current = { ...input.observation.current, head };
    noAction({ ...input, observation: { ...input.observation, current, observed: { ...input.observation.observed, binding: current },
      anchor: { ...anchor, journal, journalBytes } } });
  }
});

test("fresh detached generation and owner/transaction tags must not be equal or incoherent", () => {
  const input = fixture(); const { current, observed } = input.observation;
  for (const change of [{ fenceEpoch: context.fenceEpoch }, { ownerGeneration: context.ownerGeneration }, { transactionId: physical.transactionId }]) {
    const updated = { ...current, ...change };
    noAction({ ...input, observation: { ...input.observation, current: updated, observed: { ...observed, binding: updated } } });
  }
  for (const change of [{ ownerId: "wrong-owner" }, { transactionId: "44" }])
    noAction({ ...input, observation: { ...input.observation, observed: { ...observed, binding: { ...current, ...change } } } });
});

test("positive absence belongs to exactly one operation, request, context and expected ref", () => {
  const input = fixture("A", false);
  // These values are independently rehashed rather than merely corrupting a
  // reference: the modified intent remains internally consistent, but its old
  // absence observation cannot establish absence of the new attempted action.
  const otherContext = { ...context, requestId: "request-2" };
  const otherExpected = { ...expected, context: otherContext };
  const newExpected = { ...expected, after: { ...after, rowsDigest: h("0") } };
  const variants = [
    { operation: "K" }, { requestDigest: digestJson({ request: "other" }) }, { payloadDigest: digestJson({ payload: "other" }) },
    { context: otherContext, expectedAfter: otherExpected, expectedAfterRef: buildPgExpectedAfter(otherExpected).ref,
      requestDigest: digestJson({ operation: "A", requestId: "request-2" }), payloadDigest: digestJson({ payload: "request-2" }) },
    { expectedAfter: newExpected, expectedAfterRef: buildPgExpectedAfter(newExpected).ref },
  ];
  const classifications = variants.map(changes => result({ ...input, intent: { ...input.intent, ...changes } }).disposition);
  assert.deepEqual(classifications, variants.map(() => "reject"));
});


test("unscoped or window-stale absence is not positive evidence", () => {
  const input = fixture("A", false), { observation } = input;
  assert.equal(observation.anchor.state, "absent");
  noAction({ ...input, observation: { ...observation, anchor: { state: "absent" } } });
  for (const change of [{ operation: "K" }, { requestDigest: h("0") }, { payloadDigest: h("0") },
    { context: { ...context, predecessor: { ...context.predecessor, bytes: "43" } } },
    { expectedAfterRef: { ...expectedRef, bytes: "1" } }, { binding: { ...observation.current, ownerId: "other" } }])
    noAction({ ...input, observation: { ...observation, anchor: { ...observation.anchor, ...change } } });
  const current = { ...observation.current, transactionId: "44" };
  noAction({ ...input, observation: { ...observation, current, observed: { ...observation.observed, binding: current } } });
});
