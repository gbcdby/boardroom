import assert from "node:assert/strict";
import test from "node:test";
import { buildV25TakeoverActions } from "../src/server/identity/v25-takeover-actions.ts";
import { buildV25TakeoverSteps, verifiedTargetSchemaRef } from "../src/server/identity/v25-takeover-steps.ts";
import { digestJson } from "../src/server/storage/maintenance/canonical.ts";

const h = "a".repeat(64);
const ref = (id: string) => ({ ref: `m2/${id}`, sha256: h, bytes: "123" });

function verifiedFor(table: string) {
  const payload = { table, createSqlSha256: h };
  const envelope = { formatVersion: 1 as const, kind: "v25-takeover-target-schema" as const, payload };
  return verifiedTargetSchemaRef({ table, ref: { ref: `m2/target-${table}`, sha256: digestJson(payload), bytes: "256" },
    verified: { digest: digestJson(envelope), envelope } });
}

test("V25ACT-01: 六类步骤完整映射为动作计划，顺序保持，digest 稳定", () => {
  const t = verifiedFor("t"), missing = verifiedFor("missing");
  const steps = buildV25TakeoverSteps({
    beforeCatalogDigest: "b".repeat(64), afterCatalogDigest: "c".repeat(64),
    operations: [
      { kind: "archive-column", table: "t", name: "old", declaredType: "TEXT", archive: ref("old") },
      { kind: "archive-table", table: "extra", archive: ref("extra") },
      { kind: "add-column", table: "other", name: "new", declaredType: "BIGINT" },
      { kind: "create-table", table: "missing", schemaRef: missing.ref },
    ],
  }, new Map([["t", t], ["missing", missing]]));
  const built = buildV25TakeoverActions(steps);
  assert.deepEqual(built.actions.map(a => a.kind), ["archive", "archive", "rebuild-table", "alter-table", "create-table", "verify-catalog"]);
  assert.equal(built.digest, buildV25TakeoverActions(steps).digest);
  const alter = built.actions.find(a => a.kind === "alter-table")!;
  assert.equal(alter.kind === "alter-table" && alter.sql, 'ALTER TABLE "other" ADD COLUMN "new" BIGINT');
  const rebuild = built.actions.find(a => a.kind === "rebuild-table")!;
  assert.equal(rebuild.kind === "rebuild-table" && rebuild.schemaArtifactDigest, t.artifactDigest);
  assert.deepEqual(rebuild.kind === "rebuild-table" ? rebuild.preservedColumns : [], ["old"]);
});

test("V25ACT-02: rebuild 表的 add-column 被 3A 过滤，不会同时出现两个动作", () => {
  const t = verifiedFor("t");
  const steps = buildV25TakeoverSteps({
    beforeCatalogDigest: "b".repeat(64), afterCatalogDigest: "c".repeat(64),
    operations: [
      { kind: "archive-column", table: "t", name: "old", declaredType: "TEXT", archive: ref("old") },
      { kind: "add-column", table: "t", name: "new", declaredType: "TEXT" },
    ],
  }, new Map([["t", t]]));
  const built = buildV25TakeoverActions(steps);
  assert.deepEqual(built.actions.map(a => a.kind), ["archive", "rebuild-table", "verify-catalog"]);
  assert.ok(!built.actions.some(a => a.kind === "alter-table"));
});
