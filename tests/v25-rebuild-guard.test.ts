import assert from "node:assert/strict";
import test from "node:test";
import { buildP1SqliteColumnContract } from "../src/server/identity/m2-history-column-contracts.ts";
import { assertRebuildColumnsAreExtra } from "../src/server/identity/v25-rebuild-guard.ts";
import type { P1TableView } from "../src/server/identity/m2-p1-schema-gap.ts";

const table = "agent_profiles";
const frozen = buildP1SqliteColumnContract(table).value.columns.map(c => ({ name: c.name, declaredType: c.declaredType }));
const actual: P1TableView[] = [{ table, columns: [...frozen, { name: "created_at", declaredType: "TEXT" }] }];

test("V25GUARD-01: 真实额外列通过校验", () => {
  const r = assertRebuildColumnsAreExtra(table, ["created_at"], actual);
  assert.equal(r.table, table);
  assert.deepEqual([...r.extraColumns], ["created_at"]);
});

test("V25GUARD-02: 冻结列/不存在列/未知表/空列一律拒绝（R3B-003）", () => {
  assert.throws(() => assertRebuildColumnsAreExtra(table, [frozen[0]!.name], actual), /rebuild_guard:frozen_column/);
  assert.throws(() => assertRebuildColumnsAreExtra(table, ["no_such_column"], actual), /rebuild_guard:not_in_actual/);
  assert.throws(() => assertRebuildColumnsAreExtra("no_such_table", ["x"], actual), /rebuild_guard:unknown_frozen_table/);
  assert.throws(() => assertRebuildColumnsAreExtra(table, [], actual), /rebuild_guard:empty_columns/);
});
