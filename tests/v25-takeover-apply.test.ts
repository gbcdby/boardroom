import assert from "node:assert/strict";
import Database from "better-sqlite3";
import test from "node:test";
import type { DbRow, DbTransaction } from "../src/server/db/driver.ts";
import { digestJson, sha256 } from "../src/server/storage/maintenance/canonical.ts";
import type { V25TakeoverAction } from "../src/server/identity/v25-takeover-actions.ts";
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

test("V25APPLY-02: 循环 FK 两表在同事务重建成功（defer_foreign_keys）", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec("CREATE TABLE a(id TEXT PRIMARY KEY, b_id TEXT REFERENCES b(id))");
    db.exec("CREATE TABLE b(id TEXT PRIMARY KEY, a_id TEXT REFERENCES a(id))");
    db.exec("INSERT INTO a VALUES('a1',NULL); INSERT INTO b VALUES('b1','a1'); UPDATE a SET b_id='b1'");
    const createA = "CREATE TABLE a(id TEXT PRIMARY KEY, b_id TEXT REFERENCES b(id))";
    const createB = "CREATE TABLE b(id TEXT PRIMARY KEY, a_id TEXT REFERENCES a(id))";
    const plan = planOf([
      { kind: "rebuild-table", table: "a", schemaRef: "m2/a", schemaArtifactDigest: h, createSqlSha256: sha256(createA), preservedColumns: [] },
      { kind: "rebuild-table", table: "b", schemaRef: "m2/b", schemaArtifactDigest: h, createSqlSha256: sha256(createB), preservedColumns: [] },
    ]);
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await applyV25TakeoverActions(s, plan, new Map([[sha256(createA), createA],[sha256(createB), createB]]));
      db.exec("COMMIT");
      assert.deepEqual([...result.recreated], ["a", "b"]);
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    assert.equal(fkCheck(db), 0);
    // 执行器只重建 schema；数据回填由 service 层从归档恢复，此处只验证结构存在。
    assert.equal((db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('a','b')").get() as { n: number }).n, 2);
  } finally { s.close(); }
});

test("V25APPLY-03: 缺 createSql / digest 不符 / 计划伪造一律拒绝", async () => {
  const db = new Database(":memory:"); const s = session(db);
  try {
    db.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
    const sql = "CREATE TABLE t (id TEXT PRIMARY KEY, x TEXT)";
    const makePlan = (createSqlSha256: string) => planOf([
      { kind: "rebuild-table", table: "t", schemaRef: "m2/t", schemaArtifactDigest: h, createSqlSha256, preservedColumns: [] },
    ]);
    await assert.rejects(applyV25TakeoverActions(s, makePlan(sha256(sql)), new Map()), /missing_create_sql/);
    await assert.rejects(applyV25TakeoverActions(s, makePlan(h), new Map([[h, sql]])), /create_sql_digest_mismatch/);
    const forged = { ...makePlan(sha256(sql)), digest: h };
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
