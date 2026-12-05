import assert from "node:assert/strict";
import test from "node:test";
import { buildProfileCompletionBinding, buildProfileCompletionJournal } from "../src/server/identity/profile-completion-artifacts.ts";

const h = (n: number) => String(n).padStart(64, "0");
const evidence = (id: string, n: number) => ({ artifactId: id, digest: h(n) });
const artifact = (id: string, n: number) => ({ ref: `snapshots/${h(n)}/${id}.json`, sha256: h(n), bytes: "123" });
const base = {
  activation: { activationId: "activation", digest: h(1) }, takeoverPlan: { planId: "plan", digest: h(2) },
  migrationId: "migration", s4PlanDigest: h(3), sourceIdentityDigest: h(4), epochBefore: 2, epochAfter: 3,
  terminal: { record: evidence("journal", 5), sequence: 9 },
  physicalSource: evidence("physical", 6), requestId: "request", requestDigest: h(7),
  predecessor: { record: evidence("journal", 8), sequence: 8 },
  previousArtifact: { ref: `journals/migration/8-${h(8)}.json`, sha256: h(8), bytes: "123" },
  ownerGeneration: 2, sealedProof: evidence("proof", 9), guardDigest: h(10), schemaDigest: h(11),
  source: { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: h(4) },
  plan: artifact("plan", 12), sealedProofArtifact: artifact("proof", 9), activationReceiptArtifact: artifact("receipt", 3),
  takeoverPlanArtifact: artifact("takeover", 2),
};

test("PCA-01: 终态绑定只认递增 epoch 与真实 terminal anchor", () => {
  const binding = buildProfileCompletionBinding(base);
  assert.equal(binding.epochAfter, 3);
  assert.equal(binding.terminal.sequence, 9);
  assert.throws(() => buildProfileCompletionBinding({ ...base, epochAfter: 2 }));
  assert.throws(() => buildProfileCompletionBinding({ ...base, epochAfter: 4 }));
  assert.equal(buildProfileCompletionBinding({ ...base, epochBefore: 0, epochAfter: 1 }).epochBefore, 0);
  assert.throws(() => buildProfileCompletionBinding({ ...base, terminal: { record: evidence("j", 1), sequence: 0 } }));
});

test("PCA-02: 完成 journal 固定 open 后态并绑定 sealedProof", () => {
  const { journal } = buildProfileCompletionJournal(base);
  assert.equal(journal.formatVersion, 4);
  assert.equal(journal.event, "s2_profile_completed");
  assert.deepEqual(journal.body.after, { admission: "open", fenceEpoch: 3, activeMigrationId: null,
    planDigest: null, ownerGeneration: 2, protocolVersion: 2, guardDigest: h(10), journal: "SELF", completionBinding: "SELF_BINDING" });
  assert.throws(() => buildProfileCompletionJournal({ ...base, sealedProofArtifact: { ...artifact("proof", 9), sha256: "bad" } }));
});
