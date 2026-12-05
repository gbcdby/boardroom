import assert from "node:assert/strict";
import test from "node:test";
import { compareP1Schema, findP1ExtraTables } from "../src/server/identity/m2-p1-schema-gap.ts";

const expected = [{ table: "t", columns: [{ name: "a", declaredType: "TEXT" }, { name: "b", declaredType: "TEXT" }] }];

test("P1GAP-01: 只报告真实差异，不把顺序一致但类型不同的列当差异", () => {
  assert.deepEqual(compareP1Schema(expected, [{ table: "t", columns: expected[0]!.columns }]), []);
  assert.deepEqual(compareP1Schema(expected, [{ table: "t", columns: [
    { name: "b", declaredType: "TEXT" }, { name: "a", declaredType: "TEXT" },
  ] }]), [{ table: "t", expectedCount: 2, actualCount: 2, missing: [], extra: [], reordered: true }]);
  assert.deepEqual(compareP1Schema(expected, [{ table: "t", columns: [
    { name: "a", declaredType: "TEXT" }, { name: "c", declaredType: "TEXT" },
  ] }]), [{ table: "t", expectedCount: 2, actualCount: 2, missing: ["b"], extra: ["c"], reordered: false }]);
});

test("P1GAP-02: 实际库中的额外表不会被静默忽略", () => {
  assert.deepEqual(findP1ExtraTables(expected, [{ table: "extra", columns: [] }]), ["extra"]);
  assert.deepEqual(findP1ExtraTables(expected, expected), []);
});
