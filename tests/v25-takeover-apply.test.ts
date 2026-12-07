import assert from "node:assert/strict";
import Database from "better-sqlite3";
import test from "node:test";
import type { DbRow, DbTransaction } from "../src/server/db/driver.ts";
import { digestJson, sha256 } from "../src/server/storage/maintenance/canonical.ts";
import { buildV25TakeoverActions, type V25TakeoverAction } from "../src/server/identity/v25-takeover-actions.ts";
import { applyV25TakeoverActions } from "../src/server/identity/v25-takeover-apply.ts";

interface Session extends DbTransaction { close(): void }
function session(db: Database.Database): Session {
  db.pragma("foreign_keys = ON");
  return {
    async query<T extends DbRow>(sql: string, params: readonly unknown[] = []) { return db.prepare(sql).all(...params) as T[]; },
    async exec(sql: string, params: readonly unknown[] = []) { if (params.length) return db.prepare(sql).run(...params).changes; db.exec(sql); return 0; },
    close() { db.close(); },
  };
}
function planOf(actions: readonly V25TakeoverAction[]) {
  const body = { contract: "m2-v25-takeover-actions/r1" as const, actions };
  return { body, digest: digestJson(body) };
}
const h = "a".repeat(64);
const fkCheck = (db: Database.Database) => (db.pragma("foreign_key_check") as unknown[]).length;

test("V25APPLY-01: alter-table 动作在事务内执行并校验 SQL digest", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
    const sql = 'ALTER TABLE "t" ADD COLUMN "note" TEXT';
    const plan = planOf([
      { kind: "alter-table", table: "t", name: "note", sql, ddlDigest: sha256(sql) },
      { kind: "verify-catalog", beforeCatalogDigest: h, afterCatalogDigest: h },
    ]);
    const result = await applyV25TakeoverActions(s, plan, new Map());
    assert.equal(result.executed.length, 1);
    const cols = (db.prepare("PRAGMA table_info(t)").all() as { name: string }[]).map(c => c.name);
    assert.deepEqual(cols, ["id", "note"]);
  } finally { s.close(); }
});

test("V25APPLY-02: 额外列表按 DROP COLUMN 重建，保留冻结列数据且不破坏循环 FK", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec("CREATE TABLE a(id TEXT PRIMARY KEY, b_id TEXT REFERENCES b(id), extra TEXT)");
    db.exec("CREATE TABLE b(id TEXT PRIMARY KEY, a_id TEXT REFERENCES a(id))");
    db.exec("INSERT INTO b VALUES('b1',NULL); INSERT INTO a VALUES('a1','b1','junk'); UPDATE b SET a_id='a1'");
    const plan = planOf([
      { kind: "rebuild-table", table: "a", schemaRef: "m2/a", schemaArtifactDigest: h, createSqlSha256: h, preservedColumns: ["extra"] },
    ]);
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await applyV25TakeoverActions(s, plan, new Map());
      db.exec("COMMIT");
      assert.deepEqual([...result.recreated], ["a"]);
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    assert.equal(fkCheck(db), 0);
    const cols = (db.prepare("PRAGMA table_info(a)").all() as { name: string }[]).map(c => c.name);
    assert.deepEqual(cols, ["id", "b_id"]); // extra 已移除，冻结列保留
    assert.deepEqual(db.prepare("SELECT * FROM a").get(), { id: "a1", b_id: "b1" }); // 数据保留
    assert.deepEqual(db.prepare("SELECT a_id FROM b").get(), { a_id: "a1" }); // 循环 FK 未破坏
  } finally { s.close(); }
});

test("V25APPLY-03: create-table 缺 createSql / digest 不符 / 空 rebuild 列 / 计划伪造一律拒绝", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
    const sql = "CREATE TABLE missing (id TEXT PRIMARY KEY, x TEXT)";
    const makeCreatePlan = (createSqlSha256: string) => planOf([
      { kind: "create-table", table: "missing", schemaRef: "m2/missing", schemaArtifactDigest: h, createSqlSha256 },
    ]);
    await assert.rejects(applyV25TakeoverActions(s, makeCreatePlan(sha256(sql)), new Map()), /missing_create_sql/);
    await assert.rejects(applyV25TakeoverActions(s, makeCreatePlan(h), new Map([[h, sql]])), /create_sql_digest_mismatch/);
    const emptyRebuild = planOf([
      { kind: "rebuild-table", table: "t", schemaRef: "m2/t", schemaArtifactDigest: h, createSqlSha256: h, preservedColumns: [] },
    ]);
    await assert.rejects(applyV25TakeoverActions(s, emptyRebuild, new Map()), /empty_rebuild_columns/);
    const forged = { ...makeCreatePlan(sha256(sql)), digest: h };
    await assert.rejects(applyV25TakeoverActions(s, forged, new Map([[sha256(sql), sql]])), /plan_digest_mismatch/);
  } finally { s.close(); }
});

test("V25APPLY-04: 预检存在悬空 FK 时拒绝执行", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec("CREATE TABLE a(id TEXT PRIMARY KEY); CREATE TABLE b(id TEXT PRIMARY KEY, a_id TEXT REFERENCES a(id))");
    db.pragma("foreign_keys = OFF");
    db.exec("INSERT INTO b VALUES('b1','ghost')");
    db.pragma("foreign_keys = ON");
    const sql = 'ALTER TABLE "a" ADD COLUMN "x" TEXT';
    const plan = planOf([{ kind: "alter-table", table: "a", name: "x", sql, ddlDigest: sha256(sql) }]);
    db.exec("BEGIN IMMEDIATE");
    try { await assert.rejects(applyV25TakeoverActions(s, plan, new Map()), /precheck_foreign_key_violation/); }
    finally { db.exec("ROLLBACK"); }
  } finally { s.close(); }
});

test("V25APPLY-05: 构造器产出计划可直接被执行器接受（ddlDigest 契约一致，R3B-001 回归）", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec('CREATE TABLE "t" ("id" TEXT PRIMARY KEY)');
    // 用真实的 3A 步骤 → 3B 构造器产出动作计划（不手工构造 ddlDigest）
    const steps = [
      { kind: "add-column" as const, table: "t", name: "note", declaredType: "TEXT" },
      { kind: "verify-catalog" as const, beforeCatalogDigest: h, afterCatalogDigest: h },
    ];
    const plan = buildV25TakeoverActions(steps);
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await applyV25TakeoverActions(s, plan, new Map());
      db.exec("COMMIT");
      assert.equal(result.executed.length, 1);
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    const cols = (db.prepare('PRAGMA table_info("t")').all() as { name: string }[]).map(c => c.name);
    assert.deepEqual(cols, ["id", "note"]);
  } finally { s.close(); }
});

test("V25APPLY-06: DDL 执行失败被包装为带上下文的错误码（R3B-004）", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec('CREATE TABLE "t" ("id" TEXT PRIMARY KEY, "extra" TEXT)');
    db.exec('CREATE INDEX "ix_extra" ON "t"("extra")');
    const plan = planOf([
      { kind: "rebuild-table", table: "t", schemaRef: "m2/t", schemaArtifactDigest: h, createSqlSha256: h, preservedColumns: ["extra"] },
    ]);
    db.exec("BEGIN IMMEDIATE");
    try {
      await assert.rejects(applyV25TakeoverActions(s, plan, new Map()), /ddl_execution_failed:drop-column:t\.extra/);
    } finally { db.exec("ROLLBACK"); }
  } finally { s.close(); }
});
