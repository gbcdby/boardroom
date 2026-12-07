import assert from "node:assert/strict";
import test from "node:test";
import { buildV25TakeoverJournal, type V25TakeoverJournalInput } from "../src/server/identity/v25-takeover-journal.ts";

const h = "a".repeat(64);
const h2 = "b".repeat(64);
const artifact = { ref: "m2/x", sha256: h, bytes: "123" };
const base: V25TakeoverJournalInput = {
  migrationId: "migration", source: { kind: "sqlite", databaseInstanceId: "c".repeat(32), identityDigest: h },
  plan: artifact, requestId: "request-1", requestDigest: h2,
  predecessor: { record: { artifactId: "journals/migration/1", digest: h }, sequence: 1 },
  previousArtifact: artifact, fenceEpoch: 2, ownerGeneration: 1,
  beforeCatalogDigest: h, afterCatalogDigest: h2, frozenUniverseDigest: h, contractDigest: h2, planSummaryDigest: h,
  archives: [{ ref: "m2/archive", sha256: h, digest: h2, table: "agent_profiles", columns: ["created_at"] }],
  targetSchemas: [{ table: "config_snapshots", artifactDigest: h, createSqlSha256: h2 }],
  completionProofDigest: h,
};

test("V25JRNL-01: 合法构造绑定全部证据 digest，terminal 保持 null（不解锁提交 B）", () => {
  const j = buildV25TakeoverJournal(base);
  assert.equal(j.kind, "journal");
  assert.equal(j.formatVersion, 4);
  assert.equal(j.sequence, 2);
  assert.equal(j.event, "v25_takeover_completed");
  assert.equal(j.body.after.admission, "sealed");
  assert.equal(j.body.after.terminal, null);
  assert.equal(j.body.evidence.beforeCatalogDigest, h);
  assert.equal(j.body.evidence.frozenUniverseDigest, h);
  assert.equal(j.body.evidence.completionProofDigest, h);
  assert.deepEqual([...j.body.targetSchemas], [...base.targetSchemas]);
  assert.equal(j.bindings.archives[0]!.sha256, h);
});

test("V25JRNL-02: 非法 digest / 重复 target schema / 缺字段一律拒绝", () => {
  const rejects = (value: V25TakeoverJournalInput) => assert.throws(() => buildV25TakeoverJournal(value), /invalid_v25_takeover_journal|duplicate_v25_takeover_target_schema/);
  rejects({ ...base, requestDigest: "bad" });
  rejects({ ...base, completionProofDigest: "bad" });
  rejects({ ...base, targetSchemas: [{ table: "t", artifactDigest: h, createSqlSha256: h }, { table: "t", artifactDigest: h, createSqlSha256: h }] });
  rejects({ ...base, archives: [{ ref: "x", sha256: "bad", digest: h, table: "t", columns: [] }] });
  const { requestId: _requestId, ...missing } = base;
  rejects(missing as V25TakeoverJournalInput);
});
