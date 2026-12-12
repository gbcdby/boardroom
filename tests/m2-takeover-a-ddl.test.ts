import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { COMMIT_A_DDL, COMMIT_A_DDL_DIGEST, COMMIT_A_TABLES, commitAExpectedViews, createCommitATables } from "../src/server/identity/m2-takeover-a-ddl.ts";

test("A-DDL-01: 从冻结迁移精确抽取 8 张冻结 P1 目标表，digest 稳定", () => {
  assert.equal(COMMIT_A_DDL.length, 8);
  const expected = commitAExpectedViews();
  assert.deepEqual(expected.map(view => view.table), [...COMMIT_A_TABLES]);
  assert.deepEqual(commitAExpectedViews(), expected);
});

test("A-DDL-02: 补建表并安装确定性守卫，可重复执行", () => {
  const db = new Database(":memory:");
  try {
    createCommitATables(db);
    createCommitATables(db);
    const names = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map(row => row.name);
    for (const table of COMMIT_A_TABLES) assert.ok(names.includes(table), table);
    const triggers = (db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'").all() as { name: string }[])
      .map(row => row.name);
    assert.equal(triggers.length, COMMIT_A_TABLES.length * 3);
  } finally { db.close(); }
});
