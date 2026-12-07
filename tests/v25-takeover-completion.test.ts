import assert from "node:assert/strict";
import test from "node:test";
import { buildAllP1SqliteColumnContracts } from "../src/server/identity/m2-history-column-contracts.ts";
import { assessV25TakeoverCompletion } from "../src/server/identity/v25-takeover-completion.ts";
import type { P1TableView } from "../src/server/identity/m2-p1-schema-gap.ts";

const expected: readonly P1TableView[] = buildAllP1SqliteColumnContracts().map(item => ({
  table: item.table, columns: item.value.columns.map(c => ({ name: c.name, declaredType: c.declaredType })),
}));

test("V25CMP-01: 逐列一致且无额外表才判定迁移完成，digest 稳定", () => {
  const done = assessV25TakeoverCompletion(expected, expected);
  assert.equal(done.complete, true);
  assert.equal(done.proof.divergenceCount, 0);
  assert.equal(done.proof.extraTableCount, 0);
  assert.equal(done.digest, assessV25TakeoverCompletion(expected, expected).digest);
  assert.match(done.digest, /^[a-f0-9]{64}$/);
});

test("V25CMP-02: 缺列/额外列/额外表/乱序均判定未完成", () => {
  const missing = expected.map((t, i) => i === 0
    ? { table: t.table, columns: t.columns.slice(1) } : t);
  assert.equal(assessV25TakeoverCompletion(expected, missing).complete, false);

  const extra = expected.map((t, i) => i === 0
    ? { table: t.table, columns: [...t.columns, { name: "rogue", declaredType: "TEXT" }] } : t);
  assert.equal(assessV25TakeoverCompletion(expected, extra).complete, false);

  const withExtraTable = [...expected, { table: "rogue_table", columns: [{ name: "id", declaredType: "TEXT" }] }];
  const r = assessV25TakeoverCompletion(expected, withExtraTable);
  assert.equal(r.complete, false);
  assert.equal(r.proof.extraTableCount, 1);

  const reordered = expected.map((t, i) => i === 0 ? { table: t.table, columns: [...t.columns].reverse() } : t);
  assert.equal(assessV25TakeoverCompletion(expected, reordered).complete, false);
});

test("V25CMP-03: 同名列声明类型不同判定未完成（防同名异型错误解锁提交 B）", () => {
  const wrongType = expected.map((t, i) => i === 0
    ? { table: t.table, columns: t.columns.map((c, j) => j === 0 ? { name: c.name, declaredType: c.declaredType === "TEXT" ? "INTEGER" : "TEXT" } : c) }
    : t);
  const r = assessV25TakeoverCompletion(expected, wrongType);
  assert.equal(r.complete, false);
  assert.equal(r.proof.typeMismatchCount, 1);
  assert.equal(r.typeMismatches[0]!.table, expected[0]!.table);
  assert.equal(r.proof.typeMismatches[0]!.column, expected[0]!.columns[0]!.name);
});
