import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalJson, digestJson } from "../src/server/storage/maintenance/canonical.ts";
import { buildPgExpectedAfter, decodePgExpectedAfter, buildPgTakeoverPlan, decodePgTakeoverPlan,
  buildPgPhysicalEvidence, decodePgPhysicalEvidence, verifyPgPlanBindings } from "../src/server/identity/pg-takeover-artifacts.ts";

const h = (digit: string) => digit.repeat(64);
const stable = { formatVersion: 1, kind: "postgres", systemIdentifier: "18446744073709551615", databaseOid: "20",
  databaseName: "boardroom", schemaOid: "21", schemaName: "public", serverAddress: "127.0.0.1", serverPort: 55432,
  descriptorDigest: h("a"), databaseInstanceId: "instance-1" };
const source = { kind: "postgres", databaseInstanceId: stable.databaseInstanceId, identityDigest: digestJson(stable) };
const context = { source, activationId: "activation-1", requestId: "request-1", planId: "plan-1", migrationId: "migration-1",
  rootDigest: h("b"), baselineDigest: h("c"), policyDigest: h("d"), sourcePlanDigest: h("e"),
  predecessor: { sequence: "3", ref: `journals/migration-1/3-${h("f")}.json`, sha256: h("f"), bytes: "42" },
  fenceEpoch: "5", ownerGeneration: "6" };
const draft = { formatVersion: 1, backend: "postgres", encoding: "canonical-pg-json/r1" };
const expected = { ...draft, contract: "m2-maintenance-pg-expected-after/r1", context,
  before: { catalogDigest: h("1"), guardDigest: h("2"), rowsDigest: h("3") },
  after: { catalogDigest: h("4"), guardDigest: h("5"), rowsDigest: h("6") } };
const profiles = [{ agentId: "a", legacyRuntimeId: "r", content: { cwd: "/synthetic" } }];
const bindings = [{ bindingId: "b", agentId: "a", projectId: "p", groupId: "g", memberId: "m", originalLegacyBindingId: "old", content: {} }];
const receiptBody = { requestId: context.requestId, schemaBeforeDigest: expected.before.catalogDigest,
  schemaAfterDigest: expected.after.catalogDigest, committedAuthority: "profile" };
const P = digestJson({ activationId: context.activationId, requestId: context.requestId, planId: context.planId,
  migrationId: context.migrationId, profiles, bindings });
const payloadDigest = digestJson({ ...receiptBody, planRef: { planId: context.planId, digest: P } });
const requestDigest = digestJson({ operation: "commit-profile-takeover", source, takeoverPlan: { planId: context.planId, digest: P }, requestId: context.requestId });
function planInput() {
  return { ...draft, contract: "m2-maintenance-pg-takeover-plan/r1", context,
    expectedAfterRef: buildPgExpectedAfter(expected).ref, profiles, bindings, receiptBody, planDigest: P, payloadDigest, requestDigest };
}
function physicalInput() {
  return { ...draft, contract: "m2-maintenance-pg-physical-observation/r1", context,
    observedAfterRef: buildPgExpectedAfter(expected).ref, sourceIdentity: stable, transactionId: "42", physicalCatalogDigest: h("7") };
}
function rawSha(bytes: Uint8Array) { return createHash("sha256").update(bytes).digest("hex"); }
function reject(fn: () => unknown) { assert.throws(fn, /invalid_pg_takeover_contract/); }

test("expected semantic after produces prospective exact bytes/ref and strict detached readback", () => {
  const e = buildPgExpectedAfter(expected);
  assert.equal(e.bytes.toString("utf8"), canonicalJson(expected));
  assert.equal(e.ref.sha256, rawSha(e.bytes));
  assert.deepEqual(e.ref, { kind: "m2-maintenance-pg-expected-after", contract: expected.contract, encoding: draft.encoding,
    ref: `snapshots/${e.ref.sha256}/m2-maintenance-pg-expected-after.json`, sha256: e.ref.sha256, bytes: String(e.bytes.length) });
  assert.deepEqual(decodePgExpectedAfter(e.bytes, e.ref).value, e.value);
  assert.ok(Object.isFrozen(e.value.context));
  reject(() => buildPgExpectedAfter({ ...expected, transactionId: "42" }));
  reject(() => buildPgExpectedAfter({ ...expected, after: { ...expected.after, newlyAllocatedOid: "123" } }));
});

test("plan logical P, raw A, payload and request digest remain disjoint and bind expected body", () => {
  const e = buildPgExpectedAfter(expected), plan = buildPgTakeoverPlan(planInput(), e.bytes);
  assert.equal(plan.value.planDigest, P); assert.equal(plan.value.payloadDigest, payloadDigest); assert.equal(plan.value.requestDigest, requestDigest);
  assert.equal(plan.ref.sha256, rawSha(plan.bytes)); assert.notEqual(plan.ref.sha256, P);
  assert.deepEqual(decodePgTakeoverPlan(plan.bytes, plan.ref, e.bytes).value, plan.value);
  const binding = { receiptPlanRef: { planId: context.planId, digest: P }, journalTakeoverPlan: { planId: context.planId, digest: P },
    takeoverPlanArtifactSha256: plan.ref.sha256, payloadDigest, requestDigest };
  assert.doesNotThrow(() => verifyPgPlanBindings(plan.bytes, plan.ref, e.bytes, binding));
  reject(() => verifyPgPlanBindings(plan.bytes, plan.ref, e.bytes, { ...binding, takeoverPlanArtifactSha256: P }));
  reject(() => verifyPgPlanBindings(plan.bytes, plan.ref, e.bytes, { ...binding, receiptPlanRef: { planId: context.planId, digest: plan.ref.sha256 } }));
  reject(() => buildPgTakeoverPlan({ ...planInput(), requestDigest: digestJson({ operation: "capture", source, requestId: context.requestId }) }, e.bytes));
  reject(() => buildPgTakeoverPlan({ ...planInput(), context: { ...context, rootDigest: h("0") } }, e.bytes));
  reject(() => buildPgTakeoverPlan({ ...planInput(), receiptBody: { ...receiptBody, planRef: { digest: P } } }, e.bytes));
  reject(() => buildPgTakeoverPlan({ ...planInput(), receiptBody: { ...receiptBody, ref: {} } }, e.bytes));
  reject(() => buildPgTakeoverPlan({ ...planInput(), planDigest: plan.ref.sha256 }, e.bytes));
  reject(() => buildPgTakeoverPlan({ ...planInput(), payloadDigest: h("0") }, e.bytes));
});

test("physical observation is separate and requires independently supplied matching semantic after", () => {
  const e = buildPgExpectedAfter(expected);
  const p = buildPgPhysicalEvidence(physicalInput(), expected, e.bytes);
  assert.notEqual(p.ref.sha256, e.ref.sha256);
  assert.equal(p.value.observedAfterRef.sha256, e.ref.sha256);
  assert.equal(p.value.sourceIdentity.systemIdentifier, stable.systemIdentifier);
  assert.deepEqual(decodePgPhysicalEvidence(p.bytes, p.ref, expected, e.bytes).value, p.value);
  reject(() => buildPgPhysicalEvidence(physicalInput(), { ...expected, after: { ...expected.after, rowsDigest: h("9") } }, e.bytes));
  reject(() => buildPgPhysicalEvidence({ ...physicalInput(), sourceIdentity: { ...stable, schemaOid: "22" } }, expected, e.bytes));
  reject(() => buildPgPhysicalEvidence({ ...physicalInput(), transactionId: "0" }, expected, e.bytes));
  reject(() => buildPgPhysicalEvidence({ ...physicalInput(), sourceIdentity: { ...stable, databaseOid: "4294967296" } }, expected, e.bytes));
  reject(() => decodePgExpectedAfter(p.bytes, p.ref));
});

test("canonical bounds, strict version routes and forged refs reject without legacy fallback", () => {
  const e = buildPgExpectedAfter(expected);
  for (const candidate of [ { ...expected, backend: "sqlite" }, { ...expected, formatVersion: 2 },
    { ...expected, encoding: "canonical-payload/r2" }, { ...expected, contract: "m2-v25-takeover-migration/r2" },
    { ...expected, context: { ...context, source: { ...source, kind: "sqlite" } } },
    { ...expected, context: { ...context, predecessor: { ...context.predecessor, ref: "../wrong.json" } } },
    { ...expected, context: { ...context, fenceEpoch: "01" } }, { ...expected, unexpected: true } ]) reject(() => buildPgExpectedAfter(candidate));
  for (const ref of [{ ...e.ref, kind: "m2-maintenance-guard-transition-evidence" }, { ...e.ref, contract: "r2" },
    { ...e.ref, encoding: "canonical-payload/r2" }, { ...e.ref, bytes: "1" }, { ...e.ref, sha256: h("0") },
    { ...e.ref, ref: "../" + e.ref.ref }]) reject(() => decodePgExpectedAfter(e.bytes, ref));
  for (const bytes of [e.bytes.subarray(0, e.bytes.length - 1), Buffer.concat([Buffer.from("\ufeff"), e.bytes]),
    Buffer.from(e.bytes.toString("utf8").replace('"backend":"postgres"', '"backend":"postgres","backend":"postgres"')),
    Buffer.concat([Buffer.from(" "), e.bytes]), Buffer.from([0xff])]) {
    const sha = rawSha(bytes); reject(() => decodePgExpectedAfter(bytes, { ...e.ref, sha256: sha, bytes: String(bytes.length), ref: `snapshots/${sha}/${e.ref.kind}.json` }));
  }
  const oversized = Buffer.alloc(1024 * 1024 + 1); Object.defineProperty(oversized, "length", { get() { throw Error("accessor executed"); } });
  reject(() => decodePgExpectedAfter(oversized, e.ref));
  const getter = { ...expected }; Object.defineProperty(getter, "context", { get() { throw Error("accessor executed"); }, enumerable: true });
  reject(() => buildPgExpectedAfter(getter));
  reject(() => buildPgExpectedAfter(new Proxy(expected, { ownKeys() { throw Error("proxy executed"); } })));
  reject(() => buildPgExpectedAfter({ ...expected, context: { ...context, planId: "\ud800" } }));
  reject(() => buildPgTakeoverPlan({ ...planInput(), profiles: [profiles[0], profiles[0]] }, e.bytes));
});

test("explicit profile/binding order is positively checked, never silently sorted or deduplicated", () => {
  const e = buildPgExpectedAfter(expected);
  const second = { agentId: "z", legacyRuntimeId: "other-runtime", content: { number: 1.25 } };
  const secondBinding = { ...bindings[0]!, bindingId: "z", memberId: "other-member", originalLegacyBindingId: "other-binding" };
  function withMappings(ps: readonly unknown[], bs: readonly unknown[]) {
    const P2 = digestJson({ activationId: context.activationId, requestId: context.requestId, planId: context.planId,
      migrationId: context.migrationId, profiles: ps, bindings: bs });
    return { ...planInput(), profiles: ps, bindings: bs, planDigest: P2,
      payloadDigest: digestJson({ ...receiptBody, planRef: { planId: context.planId, digest: P2 } }),
      requestDigest: digestJson({ operation: "commit-profile-takeover", source, takeoverPlan: { planId: context.planId, digest: P2 }, requestId: context.requestId }) };
  }
  assert.doesNotThrow(() => buildPgTakeoverPlan(withMappings([...profiles, second], [...bindings, secondBinding]), e.bytes));
  for (const pair of [ [[second, ...profiles], bindings], [[profiles[0], profiles[0]], bindings],
    [profiles, [secondBinding, ...bindings]], [profiles, [bindings[0], bindings[0]]] ] as const) {
    reject(() => buildPgTakeoverPlan(withMappings(pair[0], pair[1]), e.bytes));
  }
});

test("hostile byte buffers and detached value shadows fail closed before interpretation", () => {
  const e = buildPgExpectedAfter(expected);
  const plain = new Uint8Array(e.bytes);
  assert.deepEqual(decodePgExpectedAfter(plain, e.ref).value, e.value);
  const fake = new Uint8Array(1024 * 1024 + 1);
  Object.defineProperty(fake, "byteLength", { get() { throw Error("accessor executed"); } });
  reject(() => decodePgExpectedAfter(fake, e.ref));
  const shared = new Uint8Array(new SharedArrayBuffer(e.bytes.length)); shared.set(e.bytes);
  reject(() => decodePgExpectedAfter(shared, e.ref));
  class SubArray extends Uint8Array {}
  reject(() => decodePgExpectedAfter(new SubArray(e.bytes), e.ref));
  const forged = new Uint8Array(e.bytes); forged[0] = 0xff;
  reject(() => decodePgExpectedAfter(forged, e.ref));
  const mutable = buildPgExpectedAfter(expected); mutable.bytes[0] = 0xff;
  reject(() => decodePgExpectedAfter(mutable.bytes, mutable.ref));
  const deceptive = { ...expected, after: { ...expected.after, rowsDigest: "9".repeat(63) + "\n" } };
  reject(() => buildPgExpectedAfter(deceptive));
  const extra = { ...expected }; Object.defineProperty(extra, "invisible", { value: "hidden", enumerable: false });
  reject(() => buildPgExpectedAfter(extra));
  const cyc = { ...expected, context: {} as unknown }; cyc.context = cyc;
  reject(() => buildPgExpectedAfter(cyc));
});

test("DR5 nonempty mapping and frozen unique/FK links reject even with recomputed P/payload/request", () => {
  const e = buildPgExpectedAfter(expected);
  function rehash(ps: readonly unknown[], bs: readonly unknown[]) {
    const planDigest = digestJson({ activationId: context.activationId, requestId: context.requestId, planId: context.planId,
      migrationId: context.migrationId, profiles: ps, bindings: bs });
    return { ...planInput(), profiles: ps, bindings: bs, planDigest,
      payloadDigest: digestJson({ ...receiptBody, planRef: { planId: context.planId, digest: planDigest } }),
      requestDigest: digestJson({ operation: "commit-profile-takeover", source,
        takeoverPlan: { planId: context.planId, digest: planDigest }, requestId: context.requestId }) };
  }
  const p2 = { ...profiles[0]!, agentId: "z", legacyRuntimeId: "r" };
  const b2 = { ...bindings[0]!, bindingId: "z", memberId: "other", originalLegacyBindingId: "old" };
  reject(() => buildPgTakeoverPlan(rehash([], bindings), e.bytes));
  reject(() => buildPgTakeoverPlan(rehash(profiles, []), e.bytes));
  reject(() => buildPgTakeoverPlan(rehash([...profiles, p2], bindings), e.bytes));
  reject(() => buildPgTakeoverPlan(rehash(profiles, [...bindings, b2]), e.bytes));
  reject(() => buildPgTakeoverPlan(rehash(profiles, [...bindings, { ...b2, memberId: bindings[0]!.memberId, originalLegacyBindingId: "different" }]), e.bytes));
  reject(() => buildPgTakeoverPlan(rehash(profiles, [{ ...bindings[0]!, agentId: "missing-profile" }]), e.bytes));
});

test("DR13 draft receipt projection binds request, before/after and profile authority, rejects opaque reserved fields", () => {
  const e = buildPgExpectedAfter(expected);
  function rehash(body: Record<string, unknown>) {
    return { ...planInput(), receiptBody: body, payloadDigest: digestJson({ ...body, planRef: { planId: context.planId, digest: P } }) };
  }
  for (const body of [ { ...receiptBody, requestId: "other-request" }, { ...receiptBody, schemaBeforeDigest: h("0") },
    { ...receiptBody, schemaAfterDigest: h("0") }, { ...receiptBody, committedAuthority: "legacy" },
    { ...receiptBody, source: { kind: "postgres", identityDigest: h("0") } }, { ...receiptBody, activationId: "other" },
    { ...receiptBody, guardTransition: { guardBeforeDigest: h("0") } }, { ...receiptBody, planDigest: h("0") },
    { ...receiptBody, unknownOpaque: true }, { requestId: context.requestId } ]) {
    reject(() => buildPgTakeoverPlan(rehash(body), e.bytes));
  }
  // A raw, canonically rehashed conflicting plan must also fail the decoder.
  const body = rehash({ ...receiptBody, requestId: "other-request" });
  const bytes = Buffer.from(canonicalJson(body)); const sha = rawSha(bytes);
  const good = buildPgTakeoverPlan(planInput(), e.bytes);
  reject(() => decodePgTakeoverPlan(bytes, { ...good.ref, sha256: sha, bytes: String(bytes.length),
    ref: `snapshots/${sha}/${good.ref.kind}.json` }, e.bytes));
});
