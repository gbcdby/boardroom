import assert from "node:assert/strict";
import test from "node:test";
import { projectedAfterViews, takeoverSchemaDigest, verifyTakeoverEvidenceBeforeCommit,
  type GuardEvidenceLike, type TakeoverEvidenceCheck } from "../src/server/identity/m2-takeover-evidence-verifier.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

const column = (name: string) => ({ name, declaredType: "TEXT", nullable: true, primaryKeyOrdinal: 0,
  hidden: 0, generated: null, identity: null, defaultExpression: null, collation: null });
const before = [
  { table: "agents", columns: [column("id")] },
  { table: "storage_maintenance", columns: [column("singleton"), column("protocol_version")] },
];
const expected = [
  { table: "agents", columns: [column("id")] },
  { table: "storage_maintenance", columns: [column("singleton"), column("protocol_version")] },
];
const digests: GuardEvidenceLike = { schemaBeforeDigest: "1".repeat(64), schemaAfterDigest: "2".repeat(64),
  guardBeforeDigest: "3".repeat(64), guardAfterDigest: "4".repeat(64) };

function baseInput(): TakeoverEvidenceCheck {
  return { guardEvidence: digests, planGuardTransition: digests,
    actualBeforeDigest: digests.schemaBeforeDigest, actualAfterDigest: digests.schemaAfterDigest,
    actualGuardBeforeDigest: digests.guardBeforeDigest, actualGuardAfterDigest: digests.guardAfterDigest,
    expectedCoordinatorClientId: "client-1", actualCoordinatorHex: Buffer.from("client-1").toString("hex"),
    controlObservationState: { admission: "sealed", protocol_version: 1, fence_epoch: 2,
      guard_manifest_digest: digests.guardBeforeDigest, journal_digest: "5".repeat(64) },
    actualControl: { admission: "sealed", protocol_version: 1, fence_epoch: 2,
      guard_manifest_digest: digests.guardBeforeDigest, journal_digest: "5".repeat(64) } };
}

test("TEV-01: after 投影只替换 control 两表，且 digest 在同结构域可重算", () => {
  const projected = projectedAfterViews(before, expected, ["storage_maintenance"]);
  assert.equal(projected[0]!.columns.length, 1);
  assert.equal(projected[1]!.columns.length, 2);
  assert.equal(takeoverSchemaDigest(projected), takeoverSchemaDigest(projected));
  assert.equal(takeoverSchemaDigest(projected), takeoverSchemaDigest(before));
  const wrongTarget = [{ table: "agents", columns: [column("id")] },
    { table: "storage_maintenance", columns: [column("singleton")] }];
  assert.throws(() => projectedAfterViews(before, wrongTarget, ["storage_maintenance"]), /control_schema_after/);
});

test("TEV-02: 全部证据一致时通过", () => {
  assert.doesNotThrow(() => verifyTakeoverEvidenceBeforeCommit(baseInput()));
});

test("TEV-03: plan 与 evidence digest 不一致 fail-closed", () => {
  const input = baseInput();
  const mutated: TakeoverEvidenceCheck = { ...input,
    planGuardTransition: { ...input.planGuardTransition, schemaAfterDigest: "9".repeat(64) } };
  assert.throws(() => verifyTakeoverEvidenceBeforeCommit(mutated), /plan_schemaAfterDigest/);
});

test("TEV-04: DDL 后真实回读摘要不一致 fail-closed", () => {
  const after = baseInput();
  assert.throws(() => verifyTakeoverEvidenceBeforeCommit({ ...after, actualAfterDigest: "9".repeat(64) }), /schema_after/);
  const guard = baseInput();
  assert.throws(() => verifyTakeoverEvidenceBeforeCommit({ ...guard, actualGuardAfterDigest: "9".repeat(64) }), /guard_after/);
});

test("TEV-05: coordinator 与 control 观察不一致 fail-closed", () => {
  const coordinator = baseInput();
  assert.throws(() => verifyTakeoverEvidenceBeforeCommit({ ...coordinator,
    actualCoordinatorHex: Buffer.from("client-2").toString("hex") }), /coordinator/);
  const control = baseInput();
  assert.throws(() => verifyTakeoverEvidenceBeforeCommit({ ...control,
    actualControl: { ...control.actualControl, fence_epoch: 3 } }), /control_fence_epoch/);
});

test("TEV-06: mismatch 在事务内抛出时后续 control 写入回滚", async () => {
  const f = await identityFixture("sqlite");
  try {
    const before = (await f.db.query<{ owner_generation: number }>(
      "SELECT owner_generation FROM storage_maintenance WHERE singleton = 1"))[0]!.owner_generation;
    await assert.rejects(f.db.transaction(async tx => {
      await tx.exec("UPDATE storage_maintenance SET owner_generation = owner_generation + 1");
      verifyTakeoverEvidenceBeforeCommit({ ...baseInput(), actualAfterDigest: "9".repeat(64) });
    }), /schema_after/);
    const after = (await f.db.query<{ owner_generation: number }>(
      "SELECT owner_generation FROM storage_maintenance WHERE singleton = 1"))[0]!.owner_generation;
    assert.equal(after, before, "失败尝试不得推进 control");
  } finally { await f.close(); }
});
