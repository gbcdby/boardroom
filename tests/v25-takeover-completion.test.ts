import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { buildAllP1SqliteColumnContracts } from "../src/server/identity/m2-history-column-contracts.ts";
import { assessV25TakeoverCompletion } from "../src/server/identity/v25-takeover-completion.ts";
import { FROZEN_KEY_ENTRIES, collectV25KeyObservation, type V25KeyObservation } from "../src/server/identity/v25-key-views.ts";
import type { P1TableView } from "../src/server/identity/m2-p1-schema-gap.ts";
import type { DbTransaction } from "../src/server/db/driver.ts";

const expected: readonly P1TableView[] = buildAllP1SqliteColumnContracts().map(item => ({
  table: item.table, columns: item.value.columns.map(c => ({ name: c.name, declaredType: c.declaredType })),
}));

/** 全量观察基线：冻结 uniqueKeys/FK 全部存在、无缺失、fk_check 无违规。 */
function observation(overrides: Partial<V25KeyObservation> = {}): V25KeyObservation {
  const observed = FROZEN_KEY_ENTRIES.map(entry => ({
    table: entry.table,
    uniqueKeys: entry.uniqueKeys.filter(key => !key.partial && !key.deferrable).map(key => [...key.columns]),
    foreignKeys: entry.foreignKeys.map(key => ({ columns: [...key.columns],
      targetTable: key.targetTable, targetColumns: [...key.targetColumns] })),
  }));
  return {
    tables: observed.map(view => view.table), observed,
    missingUniqueKeys: [], missingForeignKeys: [],
    checkedTables: observed.map(view => view.table),
    fkCheckViolations: [], fkCheckErrors: [],
    ...overrides,
  };
}

test("V25CMP-01: 列齐、uniqueKeys 齐、fk_check 空才判定完成，digest 稳定", () => {
  const keys = observation();
  const done = assessV25TakeoverCompletion(expected, expected, keys);
  assert.equal(done.complete, true);
  assert.equal(done.proof.contract, "m2-v25-takeover-completion/r2");
  assert.equal(done.proof.divergenceCount, 0);
  assert.equal(done.proof.extraTableCount, 0);
  assert.equal(done.proof.uniqueKeys.complete, true);
  assert.equal(done.proof.fkCheck.complete, true);
  assert.equal(done.proof.fkCheck.checkedTables.length + done.proof.fkCheck.skippedTables.length, keys.tables.length);
  assert.equal(done.proof.p1ForeignKeyComplete, true);
  assert.equal(done.proof.missingForeignKeys.length, 0);
  assert.equal(done.proof.exemptIndexes.length, 3);
  assert.equal(done.digest, assessV25TakeoverCompletion(expected, expected, observation()).digest);
  assert.match(done.digest, /^[a-f0-9]{64}$/);
  assert.match(done.proof.exemptionsDigest, /^[a-f0-9]{64}$/);
});

test("V25CMP-02: 缺列/额外列/额外表/乱序均判定未完成", () => {
  const keys = observation();
  const missing = expected.map((t, i) => i === 0
    ? { table: t.table, columns: t.columns.slice(1) } : t);
  assert.equal(assessV25TakeoverCompletion(expected, missing, keys).complete, false);

  const extra = expected.map((t, i) => i === 0
    ? { table: t.table, columns: [...t.columns, { name: "rogue", declaredType: "TEXT" }] } : t);
  assert.equal(assessV25TakeoverCompletion(expected, extra, keys).complete, false);

  const withExtraTable = [...expected, { table: "rogue_table", columns: [{ name: "id", declaredType: "TEXT" }] }];
  const r = assessV25TakeoverCompletion(expected, withExtraTable, keys);
  assert.equal(r.complete, false);
  assert.equal(r.proof.extraTableCount, 1);

  const reordered = expected.map((t, i) => i === 0 ? { table: t.table, columns: [...t.columns].reverse() } : t);
  assert.equal(assessV25TakeoverCompletion(expected, reordered, keys).complete, false);
});

test("V25CMP-03: 同名列声明类型不同判定未完成（防同名异型错误解锁提交 B）", () => {
  const wrongType = expected.map((t, i) => i === 0
    ? { table: t.table, columns: t.columns.map((c, j) => j === 0 ? { name: c.name, declaredType: c.declaredType === "TEXT" ? "INTEGER" : "TEXT" } : c) }
    : t);
  const r = assessV25TakeoverCompletion(expected, wrongType, observation());
  assert.equal(r.complete, false);
  assert.equal(r.proof.typeMismatchCount, 1);
  assert.equal(r.typeMismatches[0]!.table, expected[0]!.table);
  assert.equal(r.proof.typeMismatches[0]!.column, expected[0]!.columns[0]!.name);
});

test("V25CMP-04: 冻结 uniqueKeys 缺失判定未完成", () => {
  const base = observation();
  const table = "agent_runtime_bindings";
  const missingKey = { table, columns: ["id", "group_binding_id", "attachment_state"] };
  const r = assessV25TakeoverCompletion(expected, expected, observation({
    missingUniqueKeys: [missingKey],
    observed: base.observed.map(view => view.table === table
      ? { ...view, uniqueKeys: view.uniqueKeys.filter(key => key.join(",") !== missingKey.columns.join(",")) }
      : view),
  }));
  assert.equal(r.complete, false);
  assert.equal(r.proof.uniqueKeys.complete, false);
  assert.equal(r.proof.uniqueKeys.missingCount, 1);
  assert.deepEqual(r.proof.uniqueKeys.missing[0]!.columns, missingKey.columns);
});

test("V25CMP-05: legacy 额外唯一键不影响包含性判定（不得用集合相等）", () => {
  const base = observation();
  const r = assessV25TakeoverCompletion(expected, expected, observation({
    observed: base.observed.map(view => view.table === "agent_profiles"
      ? { ...view, uniqueKeys: [...view.uniqueKeys, ["legacy_runtime_id", "extra"]] }
      : view),
  }));
  assert.equal(r.complete, true);
  assert.equal(r.proof.uniqueKeys.complete, true);
});

test("V25CMP-06: 缺失 FK 与 partial 索引机械登记为豁免，complete 仍可为真", () => {
  const missingForeignKey = { table: "config_snapshots", columns: ["id", "execution_binding_id", "group_binding_id"],
    targetTable: "agent_runtime_bindings", targetColumns: ["id", "group_binding_id", "attachment_state"] };
  const base = observation();
  const r = assessV25TakeoverCompletion(expected, expected, observation({
    missingForeignKeys: [missingForeignKey],
    checkedTables: base.checkedTables.filter(table => table !== "config_snapshots"),
  }));
  assert.equal(r.complete, true);
  assert.equal(r.proof.p1ForeignKeyComplete, false);
  assert.deepEqual(r.proof.fkCheck.skippedTables, ["config_snapshots"]);
  assert.equal(r.proof.missingForeignKeys.length, 1);
  assert.equal(r.proof.missingForeignKeys[0]!.releaseCondition, "提交 B 前补齐");
  assert.equal(r.proof.missingForeignKeys[0]!.ownerTicket, "#385");
  assert.equal(r.proof.exemptIndexes.length, 3);
  for (const index of r.proof.exemptIndexes) {
    assert.ok(index.reason.length > 0);
    assert.equal(index.releaseCondition, "提交 B 前补齐");
    assert.equal(index.ownerTicket, "#385");
    assert.ok(index.predicate);
  }
  assert.notEqual(r.proof.exemptionsDigest, assessV25TakeoverCompletion(expected, expected, observation()).proof.exemptionsDigest);
});

test("V25CMP-07: fk_check 违规或报错判定未完成", () => {
  const violation = assessV25TakeoverCompletion(expected, expected, observation({
    fkCheckViolations: [{ table: "config_snapshots", rowid: 1, parent: "agent_runtime_bindings", fkid: 0 }],
  }));
  assert.equal(violation.complete, false);
  assert.equal(violation.proof.fkCheck.complete, false);
  assert.equal(violation.proof.fkCheck.violationCount, 1);

  const error = assessV25TakeoverCompletion(expected, expected, observation({
    fkCheckErrors: [{ table: "config_snapshots", message: "no such table: main.missing" }],
  }));
  assert.equal(error.complete, false);
  assert.equal(error.proof.fkCheck.errors.length, 1);
});

test("V25CMP-08: collectV25KeyObservation 精确派生缺失键、跳过表与 fk_check 违规", async () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  try {
    db.exec(`CREATE TABLE agent_runtime_bindings (id TEXT, group_binding_id TEXT,
        runtime_id TEXT, attachment_state TEXT);
      CREATE UNIQUE INDEX ar_b1 ON agent_runtime_bindings (id, group_binding_id);
      CREATE UNIQUE INDEX ar_b2 ON agent_runtime_bindings (id, group_binding_id, runtime_id);
      CREATE UNIQUE INDEX ar_b3_partial ON agent_runtime_bindings (id, group_binding_id, attachment_state)
        WHERE attachment_state = 'attached';
      CREATE TABLE config_detach_snapshots (id TEXT, execution_binding_id TEXT, group_binding_id TEXT,
        runtime_id TEXT, content_digest TEXT,
        FOREIGN KEY (execution_binding_id, group_binding_id, runtime_id)
          REFERENCES agent_runtime_bindings (id, group_binding_id, runtime_id));
      CREATE UNIQUE INDEX cds_1 ON config_detach_snapshots (execution_binding_id);
      CREATE UNIQUE INDEX cds_2 ON config_detach_snapshots (id, content_digest);
      CREATE UNIQUE INDEX cds_3 ON config_detach_snapshots (id, execution_binding_id, group_binding_id);
      CREATE TABLE parent_table (id TEXT UNIQUE);
      CREATE TABLE child_table (id TEXT, parent_id TEXT REFERENCES parent_table (id));
      INSERT INTO child_table (id, parent_id) VALUES ('c1', 'missing-parent');`);
    db.pragma("foreign_keys = ON");
    const tx: DbTransaction = {
      query: (async (sql: string) => db.prepare(sql).all()) as DbTransaction["query"],
      exec: async () => 0,
    };
    const keys = await collectV25KeyObservation(tx);
    assert.deepEqual(keys.missingUniqueKeys.map(item => [item.table, item.columns.join(",")]), [
      ["agent_runtime_bindings", "id,group_binding_id,attachment_state"],
    ]);
    assert.equal(keys.missingForeignKeys.filter(item => item.table === "agent_runtime_bindings").length, 4);
    assert.equal(keys.missingForeignKeys.filter(item => item.table === "config_detach_snapshots").length, 12);
    assert.deepEqual([...keys.checkedTables].sort(), ["child_table", "parent_table"]);
    assert.deepEqual(keys.fkCheckErrors, []);
    assert.deepEqual(keys.fkCheckViolations.map(item => [item.table, item.rowid, item.parent]), [
      ["child_table", 1, "parent_table"],
    ]);
  } finally { db.close(); }
});
