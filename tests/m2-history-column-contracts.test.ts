import assert from "node:assert/strict";
import test from "node:test";
import { buildAllP1SqliteColumnContracts, buildP1SqliteColumnContract } from "../src/server/identity/m2-history-column-contracts.ts";
import { M2_HISTORY_TABLES } from "../src/server/identity/m2-history-contracts.ts";

test("CHC-01: P1 column contract 只由冻结 catalog 派生且列序连续", () => {
  const all = buildAllP1SqliteColumnContracts();
  assert.equal(all.length, M2_HISTORY_TABLES.length);
  let total = 0;
  for (const item of all) {
    total += item.value.columns.length;
    assert.equal(item.value.contract, "m2-pc-column-contract/r1");
    assert.equal(item.value.stage, "schema22");
    assert.equal(item.value.rowid, "signed-int64");
    item.value.columns.forEach((column, index) => assert.equal(column.ordinal, index + 1));
    assert.equal(buildP1SqliteColumnContract(item.table).valueDigest, item.valueDigest);
  }
  assert.equal(total, 763);
  assert.throws(() => buildP1SqliteColumnContract("unknown_table"));
});
