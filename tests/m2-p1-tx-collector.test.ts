import assert from "node:assert/strict";
import Database from "better-sqlite3";
import test from "node:test";
import type { DbRow, DbTransaction } from "../src/server/db/driver.ts";
import { collectP1ViewsFromTx } from "../src/server/identity/m2-p1-tx-collector.ts";

function session(db: Database.Database): DbTransaction {
  return {
    async query<T extends DbRow>(sql: string) { return db.prepare(sql).all() as T[]; },
    async exec(sql: string) { db.exec(sql); return 0; },
  };
}

test("V25TXCOL-01: 事务内采集与只读采集同语义，能看到事务内 DDL", async () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, created_at TEXT)");
  const tx = session(db);

  db.exec("BEGIN IMMEDIATE");
  try {
    let views = await collectP1ViewsFromTx(tx);
    const t = views.actual.find(v => v.table === "t")!;
    assert.deepEqual(t.columns.map(c => c.name), ["id", "created_at"]);
    // 事务内 DROP COLUMN 后立即回读可见
    tx.exec('ALTER TABLE t DROP COLUMN created_at');
    views = await collectP1ViewsFromTx(tx);
    const t2 = views.actual.find(v => v.table === "t")!;
    assert.deepEqual(t2.columns.map(c => c.name), ["id"]);
  } finally { db.exec("ROLLBACK"); db.close(); }
});
