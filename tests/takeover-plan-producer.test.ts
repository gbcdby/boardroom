import assert from "node:assert/strict";
import test from "node:test";
import { digestJson, sha256, canonicalJson } from "../src/server/storage/maintenance/canonical.ts";
import { buildTakeoverPlanBody, takeoverPlanLogicalDigest, type TakeoverPlanBodyInput } from "../src/server/identity/takeover-plan-producer.ts";
import { buildCommitAInputFromTakeoverPlan } from "../src/server/identity/takeover-plan-artifact.ts";
import type { CommitAInput } from "../src/server/identity/config-takeover-commit.ts";

const hash = (n: number) => String(n).padStart(64, "0");
const evidence = (id: string, n: number) => ({ artifactId: id, digest: hash(n) });
const source = { kind: "sqlite" as const, databaseInstanceId: "db", identityDigest: hash(30) };
const afterEvidenceRef = evidence("guard-evidence", 31);
const guardTransition = {
  protocolBefore: 1 as const, protocolAfter: 2 as const, guardBeforeDigest: hash(8), guardAfterDigest: hash(9),
  schemaBeforeDigest: hash(10), schemaAfterDigest: hash(11), writerFormat: "s2-profile-config/v1" as const,
  writerFormatDigest: hash(12), registeredUpgrade: evidence("upgrade", 13),
};
const profiles = [{ agentId: "agent", legacyRuntimeId: "runtime", content: { preferredHost: "claude-code" } }];
const bindings = [{ bindingId: "binding", agentId: "agent", projectId: "project", groupId: "group", memberId: "member",
  originalLegacyBindingId: "binding", content: { roleRef: null } }];
// 独立计算 P（裁决元组），不调用 producer 函数，避免自证。
const P = () => digestJson({ activationId: "activation", requestId: "request", planId: "plan",
  migrationId: "migration", profiles, bindings });

// 独立计算 requestDigest（提交公式字面量），不调用实现函数，避免自证。
const requestDigest = () => digestJson({
  operation: "commit-profile-takeover",
  source,
  takeoverPlan: { planId: "plan", digest: P() },
  requestId: "request",
});

function baseInput(): TakeoverPlanBodyInput {
  const body = { requestId: "request", physicalSourceRef: evidence("physical", 1), snapshotReceiptRef: evidence("snapshot", 2),
    captureRef: { captureId: "capture", sourceDigest: hash(3), artifactDigest: hash(4) },
    schemaBeforeDigest: hash(10), schemaAfterDigest: hash(11), guardTransition,
    allowedDeltaManifest: evidence("delta", 14), targetRowsDigest: hash(15),
    sourceToTargetManifest: evidence("mapping", 16), committedAuthority: "profile" };
  const input: CommitAInput = {
    activationId: "activation", requestId: "request", planId: "plan", planDigest: P(),
    physicalSourceRef: evidence("physical", 1), snapshotReceiptRef: evidence("snapshot", 2),
    capture: { captureId: "capture", sourceDigest: hash(3), artifactDigest: hash(4), captureJson: "{}" },
    receiptBody: body, payloadDigest: digestJson({ ...body, planRef: { planId: "plan", digest: P() } }),
    profiles, bindings,
  };
  return {
    input, s4PlanDigest: hash(4), requestDigest: requestDigest(),
    predecessor: { record: evidence("journal", 6), sequence: 7 },
    previousArtifact: { ref: `journals/m/7-${hash(6)}.json`, sha256: hash(6), bytes: "123" },
    guardTransition, exactAllowedDelta: evidence("delta", 14), plannedTargetManifest: evidence("target", 17),
    migrationId: "migration", source, afterEvidenceRef,
  };
}

test("TPP-01: 构造的 body 通过严格 schema，P/payloadDigest 等式成立，可被消费者投影", () => {
  const args = baseInput();
  const body = buildTakeoverPlanBody(args);
  // P 按裁决元组独立断言（不自证）
  assert.equal(body.planDigest, P());
  assert.equal(takeoverPlanLogicalDigest(args), P());
  // payloadDigest 按消费者公式独立断言
  assert.equal(body.payloadDigest, digestJson({ ...args.input.receiptBody, planRef: { planId: "plan", digest: P() } }));
  // 消费者投影后 planDigest 是语义上的 P
  const projected = buildCommitAInputFromTakeoverPlan(body);
  assert.equal(projected.planDigest, P());
  assert.equal(projected.activationId, "activation");
  assert.deepEqual(body.source, source);
  assert.deepEqual(body.afterEvidenceRef, afterEvidenceRef);
  assert.equal(body.requestDigest, requestDigest());
});

test("TPP-02: 逻辑 digest P 稳定，且与写入后的 artifact 字节 sha A 不同（无固定点）", () => {
  const body = buildTakeoverPlanBody(baseInput());
  assert.equal(body.planDigest, P());
  const A = sha256(canonicalJson(body));
  assert.notEqual(P(), A, "P 与 A 必须不同，否则自引用无固定点");
  assert.ok(!canonicalJson(body).includes(A), "body 不得内嵌 artifact 字节 sha");
});

test("TPP-03: 逻辑 digest 随计划逻辑内容变化（不是常量）", () => {
  const a = P();
  const changed = digestJson({ activationId: "activation", requestId: "request", planId: "plan",
    migrationId: "migration", profiles: [{ agentId: "agent", legacyRuntimeId: "runtime", content: { preferredHost: "codex" } }], bindings });
  assert.notEqual(a, changed);
});

test("TPP-04: 坏 evidence / 前态 / receiptBody 自带 ref 一律 fail-closed", () => {
  assert.throws(() => buildTakeoverPlanBody({ ...baseInput(), s4PlanDigest: "bad" }), /invalid_evidence_digest/);
  assert.throws(() => buildTakeoverPlanBody({ ...baseInput(), predecessor: { record: { artifactId: "j", digest: hash(6) }, sequence: 0 } }), /invalid_predecessor/);
  assert.throws(() => buildTakeoverPlanBody({ ...baseInput(), previousArtifact: { ref: "x", sha256: "bad", bytes: "1" } }), /invalid_previous_artifact/);
  const withRef = baseInput();
  assert.throws(() => buildTakeoverPlanBody({ ...withRef,
    input: { ...withRef.input, receiptBody: { ...withRef.input.receiptBody, ref: {} } } }), /receipt_body_ref_override/);
});

test("TPP-06: requestDigest 不符合 commit-profile-takeover 公式时拒绝", () => {
  const base = baseInput();
  assert.throws(() => buildTakeoverPlanBody({ ...base, requestDigest: hash(5) }), /request_digest_mismatch/);
});

test("TPP-05: 调用方提供不一致 planDigest/payloadDigest 一律拒绝（REQ-001）", () => {
  const base = baseInput();
  assert.throws(() => buildTakeoverPlanBody({ ...base,
    input: { ...base.input, planDigest: hash(99) } }), /input_plan_digest_mismatch/);
  assert.throws(() => buildTakeoverPlanBody({ ...base,
    input: { ...base.input, payloadDigest: hash(0) } }), /input_payload_digest_mismatch/);
});
