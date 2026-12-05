import assert from "node:assert/strict";
import test from "node:test";
import { buildProfileCommitJournal } from "../src/server/identity/profile-commit-journal.ts";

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
