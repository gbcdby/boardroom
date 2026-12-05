import assert from "node:assert/strict";
import test from "node:test";
import { buildP1MigrationPlan, renderP1MigrationPlan } from "../src/server/identity/m2-p1-migration-plan.ts";

const expected = [
  { table: "t", columns: [{ name: "a", declaredType: "TEXT" }, { name: "b", declaredType: "BIGINT" }] },
];

test("P1PLAN-01: 只有缺列时给出可执行的只增列计划", () => {
  const plan = buildP1MigrationPlan(expected, [{ table: "t", columns: [{ name: "a", declaredType: "TEXT" }] }]);
  assert.equal(plan.applicable, true);
  assert.deepEqual(plan.operations, [{ kind: "add-column", table: "t", name: "b", declaredType: "BIGINT" }]);
  assert.deepEqual(plan.blockers, []);
});

test("P1PLAN-02: 多列、乱序、缺表与额外表都成为阻塞且不生成破坏性操作", () => {
  const plan = buildP1MigrationPlan(expected, [
    { table: "t", columns: [{ name: "b", declaredType: "BIGINT" }, { name: "a", declaredType: "TEXT" }, { name: "c", declaredType: "TEXT" }] },
    { table: "extra", columns: [] },
  ]);
  assert.equal(plan.applicable, false);
  assert.deepEqual(plan.operations, []);
  assert.deepEqual(plan.blockers, [
    { kind: "extra-column", table: "t", name: "c" },
    { kind: "extra-table", table: "extra" },
  ]);

  const missing = buildP1MigrationPlan(expected, []);
  assert.equal(missing.applicable, false);
  assert.deepEqual(missing.blockers, [{ kind: "missing-table", table: "t" }]);
});

test("P1PLAN-03: 计划摘要稳定且只描述计划本身", () => {
  const plan = buildP1MigrationPlan(expected, [{ table: "t", columns: [{ name: "a", declaredType: "TEXT" }] }]);
  const rendered = renderP1MigrationPlan(plan);
  assert.equal(rendered.body.contract, "m2-p1-migration-plan/r1");
  assert.match(rendered.digest, /^[a-f0-9]{64}$/);
  assert.equal(renderP1MigrationPlan(plan).digest, rendered.digest);
  const other = buildP1MigrationPlan(expected, []);
  assert.notEqual(renderP1MigrationPlan(other).digest, rendered.digest);
});
