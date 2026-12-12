import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { findMissingUniqueKeys, buildV25CreateIndexDdl } from "../src/server/identity/v25-create-index-ddl.ts";

const EXPECTED = [
  ["id", "group_binding_id"],
  ["id", "group_binding_id", "runtime_id"],
  ["id", "group_binding_id", "attachment_state"],
] as const;

function tuples(items: readonly { readonly columns: readonly string[] }[]): string[] {
  return items.map(item => item.columns.join(",")).sort();
}

test("V25IDX-01: 按冻结契约派生全部缺失父键唯一索引，可让 fk_check 通过", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  try {
    db.exec(`CREATE TABLE agent_runtime_bindings (id TEXT, group_binding_id TEXT,
      runtime_id TEXT, attachment_state TEXT);
      CREATE TABLE config_detach_snapshots (id TEXT, execution_binding_id TEXT, group_binding_id TEXT,
        FOREIGN KEY (id, execution_binding_id, group_binding_id)
        REFERENCES agent_runtime_bindings (id, group_binding_id, attachment_state));`);
    const keys = findMissingUniqueKeys(db, []).filter(item => item.table === "agent_runtime_bindings");
    assert.deepEqual(tuples(keys), tuples(EXPECTED.map(columns => ({ columns }))));
    for (const key of keys) {
      assert.equal(key.digest, buildV25CreateIndexDdl({ table: key.table, columns: key.columns }).sqlDigest);
      db.exec(key.sql);
    }
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { db.close(); }
});

test("V25IDX-02: 等价唯一键不重复创建，partial 与非唯一索引不满足父键", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE agent_runtime_bindings (id TEXT, group_binding_id TEXT,
      runtime_id TEXT, attachment_state TEXT);
      CREATE UNIQUE INDEX existing ON agent_runtime_bindings (id, group_binding_id);
      CREATE UNIQUE INDEX existing_partial ON agent_runtime_bindings (id, group_binding_id, runtime_id)
        WHERE attachment_state = 'attached';
      CREATE INDEX existing_plain ON agent_runtime_bindings (id, group_binding_id, attachment_state);`);
    const keys = findMissingUniqueKeys(db, []).filter(item => item.table === "agent_runtime_bindings");
    // 非 partial 的等价唯一键已存在 → 不重复创建。
    assert.ok(!keys.some(item => item.columns.join(",") === "id,group_binding_id"));
    // partial 唯一键与非唯一索引不能作为外键父键 → 仍判缺失。
    assert.ok(keys.some(item => item.columns.join(",") === "id,group_binding_id,runtime_id"));
    assert.ok(keys.some(item => item.columns.join(",") === "id,group_binding_id,attachment_state"));
  } finally { db.close(); }
});

test("V25IDX-03: 索引名含表名，跨表同列元组不撞名", () => {
  const first = buildV25CreateIndexDdl({ table: "agent_runtime_bindings", columns: ["id", "group_binding_id"] });
  const second = buildV25CreateIndexDdl({ table: "config_snapshots", columns: ["id", "group_binding_id"] });
  assert.notEqual(first.body.name, second.body.name);
  assert.match(first.sql, /^CREATE UNIQUE INDEX "m2_p1_uq_agent_runtime_bindings_[0-9a-f]{16}" ON "agent_runtime_bindings" \("id","group_binding_id"\)$/);
});

test("V25IDX-04: 非法标识符拒绝生成 DDL", () => {
  for (const table of ["", "a;b", "a-b", "a b", "x".repeat(257)]) {
    assert.throws(() => buildV25CreateIndexDdl({ table, columns: ["id"] }), /invalid_table/);
  }
  assert.throws(() => buildV25CreateIndexDdl({ table: "t", columns: [] }), /invalid_index_columns/);
  assert.throws(() => buildV25CreateIndexDdl({ table: "t", columns: ["a'b"] }), /invalid_column/);
});
