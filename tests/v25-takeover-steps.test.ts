import assert from "node:assert/strict";
import test from "node:test";
import { buildV25TakeoverSteps } from "../src/server/identity/v25-takeover-steps.ts";

const h = "a".repeat(64);
const ref = (id: string) => ({ ref: `m2/${id}`, sha256: h, bytes: "123" });

test("V25STEP-01: 归档先于重建，有额外列的表必须走冻结 schema 重建", () => {
  const plan = {
    beforeCatalogDigest: "b".repeat(64), afterCatalogDigest: "c".repeat(64),
    operations: [
      { kind: "add-column" as const, table: "t", name: "new", declaredType: "TEXT" },
      { kind: "archive-column" as const, table: "t", name: "old", declaredType: "TEXT", archive: ref("old") },
      { kind: "archive-table" as const, table: "extra", archive: ref("extra") },
      { kind: "create-table" as const, table: "missing", schemaRef: ref("missing") },
    ],
  };
  const steps = buildV25TakeoverSteps(plan, new Map([["t", ref("target")]]));
  assert.deepEqual(steps.map(step => step.kind), ["archive-column", "archive-table", "rebuild-table", "create-table", "verify-catalog"]);
  const rebuild = steps[2]!;
  assert.equal(rebuild.kind, "rebuild-table");
  assert.deepEqual(rebuild.preservedColumns, ["old"]);
  assert.throws(() => buildV25TakeoverSteps(plan, new Map()));
});
