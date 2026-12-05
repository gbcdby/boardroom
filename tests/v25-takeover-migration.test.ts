import assert from "node:assert/strict";
import test from "node:test";
import { buildV25TakeoverArtifact, buildV25TakeoverContract, buildV25TakeoverOperations,
  FROZEN_P1_UNIVERSE_DIGEST } from "../src/server/identity/v25-takeover-migration.ts";
import type { P1MigrationPlan } from "../src/server/identity/m2-p1-migration-plan.ts";

const h = "a".repeat(64);
const ref = (id: string) => ({ ref: `m2/${id}`, sha256: h, bytes: "123" });
const source = { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: h };
const base = {
  contract: "m2-v25-takeover-migration/r1" as const, backend: "sqlite" as const, source,
  baseVersion: 25 as const, targetUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST,
  beforeCatalogDigest: h, afterCatalogDigest: h, guardBeforeDigest: h, guardAfterDigest: h,
  operations: [{ kind: "add-column" as const, table: "t", name: "c", declaredType: "TEXT" }],
};

test("V25M-01: 合同只接受冻结基准与合法摘要，拒绝重复操作", () => {
  const built = buildV25TakeoverContract(base);
  assert.match(built.digest, /^[a-f0-9]{64}$/);
  assert.equal(buildV25TakeoverContract(base).digest, built.digest);
  assert.throws(() => buildV25TakeoverContract({ ...base, targetUniverseDigest: "b".repeat(64) as unknown as typeof FROZEN_P1_UNIVERSE_DIGEST }));
  assert.throws(() => buildV25TakeoverContract({ ...base, operations: [...base.operations, ...base.operations] }));
  assert.throws(() => buildV25TakeoverArtifact({ ...base, beforeCatalogDigest: "bad" }));
});

test("V25M-02: 额外列/表必须有归档，缺表必须有冻结 schema 引用", () => {
  const plan: P1MigrationPlan = { applicable: false,
    operations: [{ kind: "add-column", table: "t", name: "c", declaredType: "TEXT" }],
    blockers: [
      { kind: "extra-column", table: "t", name: "old" },
      { kind: "extra-table", table: "extra" },
      { kind: "missing-table", table: "missing" },
    ] };
  const actual = [{ table: "t", columns: [{ name: "old", declaredType: "TEXT" }] }];
  const archives = new Map([["archive-column:t:old", ref("old")], ["archive-table:extra", ref("extra")]]);
  const schemas = new Map<string, { ref: string; sha256: string; bytes: string }>([["missing", ref("schema")]]);
  const ops = buildV25TakeoverOperations(plan, actual, archives, schemas);
  assert.deepEqual(ops.map(op => op.kind), ["add-column", "archive-column", "archive-table", "create-table"]);
  assert.throws(() => buildV25TakeoverOperations(plan, actual, new Map(), schemas));
  assert.throws(() => buildV25TakeoverOperations(plan, actual, archives, new Map()));
  assert.throws(() => buildV25TakeoverOperations({ ...plan, blockers: [{ kind: "order-mismatch", table: "t" }] }, actual, archives, schemas));
});
