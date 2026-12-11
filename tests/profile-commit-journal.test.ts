import assert from "node:assert/strict";
import test from "node:test";
import { buildProfileCommitJournal, profileCommitJournalTakeoverRefs } from "../src/server/identity/profile-commit-journal.ts";

const hash = (n: number) => String(n).padStart(64, "0");
const evidence = (id: string, n: number) => ({ artifactId: id, digest: hash(n) });
const base = {
  activation: { activationId: "activation", digest: hash(1) },
  takeoverPlan: { planId: "plan", digest: hash(2) },
  physicalSource: evidence("physical", 3), migrationId: "migration", s4PlanDigest: hash(4),
  requestDigest: hash(5), predecessor: { record: { artifactId: "journal", digest: hash(6) }, sequence: 7 },
  previousArtifact: { ref: `journals/m/7-${hash(6)}.json`, sha256: hash(6), bytes: "123" },
  ownerGeneration: 1, fenceEpoch: 2, requestId: "request",
  source: { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: hash(7) },
  plan: { ref: `plans/${hash(4)}.json`, sha256: hash(4), bytes: "123" },
  activationReceipt: { ref: `snapshots/${hash(2)}/m2-activation-receipt.json`, sha256: hash(2), bytes: "123" },
  takeoverPlanArtifact: { ref: `snapshots/${hash(3)}/m2-takeover-plan.json`, sha256: hash(3), bytes: "123" },
  guardTransition: { protocolBefore: 1 as const, protocolAfter: 2 as const, guardBeforeDigest: hash(8),
    guardAfterDigest: hash(9), schemaBeforeDigest: hash(10), schemaAfterDigest: hash(11),
    writerFormat: "s2-profile-config/v1" as const, writerFormatDigest: hash(12), registeredUpgrade: evidence("upgrade", 13) },
  exactAllowedDelta: evidence("delta", 14), plannedTargetManifest: evidence("target", 15),
};

test("PCJ-01: 提交 journal 只接受已登记引用与规范状态", () => {
  const record = buildProfileCommitJournal(base);
  assert.equal(record.formatVersion, 4);
  assert.equal(record.body.eventKind, "s2_profile_committed");
  assert.deepEqual(record.body.after, { admission: "sealed", journal: "SELF", terminal: null });
});

test("PCJ-02: 缺引用、坏摘要或非正数计数一律拒绝", () => {
  assert.throws(() => buildProfileCommitJournal({ ...base, activation: { activationId: "a", digest: "bad" } }));
  assert.throws(() => buildProfileCommitJournal({ ...base, predecessor: { record: { artifactId: "journal", digest: hash(1) }, sequence: 0 } }));
  assert.throws(() => buildProfileCommitJournal({ ...base, exactAllowedDelta: undefined as never }));
});

test("PCJ-03: takeover plan 的逻辑 digest 与 artifact 字节 sha 分离（TP-D1/D3）", () => {
  const planRef = { ref: `snapshots/${hash(3)}/m2-takeover-plan.json`, sha256: hash(3), bytes: "123" };
  const refs = profileCommitJournalTakeoverRefs({ planId: "plan", planDigest: hash(2) }, planRef);
  // journal body 用逻辑 digest（= receipt.planRef.digest），bindings 用 artifact 字节 sha。
  assert.equal(refs.takeoverPlan.digest, hash(2));
  assert.equal(refs.takeoverPlan.planId, "plan");
  assert.equal(refs.takeoverPlanArtifact.sha256, hash(3));
  assert.notEqual(refs.takeoverPlan.digest, refs.takeoverPlanArtifact.sha256);
  // 用同一个 journal builder 后，两者落在 body 与 bindings 的正确位置。
  const record = buildProfileCommitJournal({ ...base,
    takeoverPlan: refs.takeoverPlan, takeoverPlanArtifact: refs.takeoverPlanArtifact });
  assert.equal(record.body.takeoverPlan.digest, hash(2));
  assert.equal(record.bindings.takeoverPlan.sha256, hash(3));
});

test("PCJ-04: digest 自引用（逻辑 digest == 字节 sha）fail-closed", () => {
  assert.throws(() => profileCommitJournalTakeoverRefs(
    { planId: "plan", planDigest: hash(9) },
    { ref: `snapshots/${hash(9)}/m2-takeover-plan.json`, sha256: hash(9), bytes: "1" }),
    /takeover_plan_digest_self_reference/);
  assert.throws(() => profileCommitJournalTakeoverRefs(
    { planId: "plan", planDigest: "bad" },
    { ref: "x", sha256: hash(9), bytes: "1" }),
    /invalid_profile_commit_journal/);
  // planRef.sha256 非法也必须拒绝（第二类 digest 的校验回归）
  assert.throws(() => profileCommitJournalTakeoverRefs(
    { planId: "plan", planDigest: hash(2) },
    { ref: "x", sha256: "bad", bytes: "1" }),
    /invalid_profile_commit_journal/);
});
