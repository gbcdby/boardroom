import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "../src/server/storage/maintenance/canonical.ts";
import { buildV25TakeoverSteps, verifiedTargetSchemaRef } from "../src/server/identity/v25-takeover-steps.ts";

const h = "a".repeat(64);
const ref = (id: string) => ({ ref: `m2/${id}`, sha256: h, bytes: "123" });

function verifiedFor(table: string) {
  const payload = { table, createSqlSha256: h };
  const envelope = { formatVersion: 1 as const, kind: "v25-takeover-target-schema" as const, payload };
  const refValue = { ref: `m2/target-${table}`, sha256: digestJson(payload), bytes: "256" };
  return verifiedTargetSchemaRef({ table, ref: refValue,
    verified: { digest: digestJson(envelope), envelope } });
}

const plan = {
  beforeCatalogDigest: "b".repeat(64), afterCatalogDigest: "c".repeat(64),
  operations: [
    { kind: "add-column" as const, table: "t", name: "new", declaredType: "TEXT" },
    { kind: "archive-column" as const, table: "t", name: "old", declaredType: "TEXT", archive: ref("old") },
    { kind: "archive-table" as const, table: "extra", archive: ref("extra") },
    { kind: "create-table" as const, table: "missing", schemaRef: ref("missing") },
  ],
};

test("V25STEP-01: 归档先于重建，有额外列的表必须走冻结 schema 重建", () => {
  const t = verifiedFor("t"), missing = verifiedFor("missing");
  const planWithCreate = { ...plan, operations: plan.operations.map(op =>
    op.kind === "create-table" ? { ...op, schemaRef: missing.ref } : op) };
  const steps = buildV25TakeoverSteps(planWithCreate, new Map([["t", t], ["missing", missing]]));
  assert.deepEqual(steps.map(step => step.kind), ["archive-column", "archive-table", "rebuild-table", "create-table", "verify-catalog"]);
  const rebuild = steps[2]!;
  assert.equal(rebuild.kind, "rebuild-table");
  if (rebuild.kind === "rebuild-table") {
    assert.deepEqual(rebuild.preservedColumns, ["old"]);
    assert.match(rebuild.targetSchema.artifactDigest, /^[a-f0-9]{64}$/);
  }
  assert.throws(() => buildV25TakeoverSteps(planWithCreate, new Map([["missing", missing]])));
});

test("V25STEP-02: 建表步骤的 schemaRef 必须是已验证 artifact，拒绝任意 ref", () => {
  const missing = verifiedFor("missing");
  const planWithCreate = { ...plan, operations: plan.operations.map(op =>
    op.kind === "create-table" ? { ...op, schemaRef: ref("unverified") } : op) };
  assert.throws(() => buildV25TakeoverSteps(planWithCreate, new Map([["missing", missing]])), /unverified_create_schema_ref/);
  assert.throws(() => buildV25TakeoverSteps(planWithCreate, new Map()), /missing_create_target_schema/);
});

test("V25STEP-03: 绑定构造拒绝伪造 envelope/错 ref/错表/非法 digest", () => {
  const payload = { table: "t", createSqlSha256: h };
  const envelope = { formatVersion: 1 as const, kind: "v25-takeover-target-schema" as const, payload };
  const goodDigest = digestJson(envelope);
  const goodRef = { ref: "x", sha256: digestJson(payload), bytes: "256" };
  // 伪造 verified.digest（envelope 重算不一致）
  assert.throws(() => verifiedTargetSchemaRef({ table: "t", ref: goodRef,
    verified: { digest: h, envelope } }), /verified_schema_digest_mismatch/);
  // ref 指向的 sha256 不是已验证 payload 的 digest
  assert.throws(() => verifiedTargetSchemaRef({ table: "t", ref: ref("wrong"),
    verified: { digest: goodDigest, envelope } }), /verified_schema_ref_mismatch/);
  // 表名不一致
  assert.throws(() => verifiedTargetSchemaRef({ table: "other", ref: goodRef,
    verified: { digest: goodDigest, envelope } }), /verified_schema_table_mismatch/);
  // envelope kind 非法
  assert.throws(() => verifiedTargetSchemaRef({ table: "t", ref: goodRef,
    verified: { digest: goodDigest, envelope: { ...envelope, kind: "journal" } } as never }), /invalid_verified_schema_envelope/);
});
