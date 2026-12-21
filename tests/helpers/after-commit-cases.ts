import test from "node:test";
import assert from "node:assert/strict";
import { afterCommit } from "../../src/server/db/after-commit.ts";
import { identityFixture } from "./identity-fixture.ts";

export function registerCases(engine: "sqlite" | "postgres", dedicatedUrl?: string) {
  const missing = engine === "postgres" && dedicatedUrl === undefined;
  const open = () => {
    if (engine === "sqlite") return identityFixture("sqlite");
    assert.ok(dedicatedUrl, "dedicated PostgreSQL test URL required");
    assert.match(new URL(dedicatedUrl).protocol, /^postgres(?:ql)?:$/);
    return identityFixture("postgres", undefined, dedicatedUrl);
  };
  const skip = missing;
  test(`${engine} 提交回调在物理提交、上下文及连接释放后执行，可重入`, { skip, timeout: 15_000 }, async () => {
    const f = await open();
    try {
      const seen: string[] = [];
      await f.db.exec("CREATE TABLE callback_probe (id TEXT PRIMARY KEY)");
      await f.db.transaction(async () => {
        await f.db.exec("INSERT INTO callback_probe VALUES ('outer')");
        await afterCommit(f.db, async () => {
          assert.equal(f.db.currentTransactionContext(), undefined);
          assert.equal((await f.db.query("SELECT id FROM callback_probe WHERE id = 'outer'")).length, 1);
          await f.db.transaction(async () => { await f.db.exec("INSERT INTO callback_probe VALUES ('reentered')"); });
          seen.push("outer");
        });
        await f.db.transaction(async () => {
          await afterCommit(f.db, () => { seen.push("nested"); });
        });
        assert.deepEqual(seen, [], "保存点释放不是物理提交");
      });
      assert.deepEqual(seen, ["outer", "nested"]);
      assert.equal((await f.db.query("SELECT id FROM callback_probe")).length, 2);
    } finally { await f.close(); }
  });

  test(`${engine} 提交回调随外层和保存点回滚丢弃，观察者异常不改变提交`, { skip }, async () => {
    const f = await open();
    try {
      const seen: string[] = [];
      await f.db.exec("CREATE TABLE callback_probe (id TEXT PRIMARY KEY)");
      await assert.rejects(f.db.transaction(async () => {
        await afterCommit(f.db, () => { seen.push("rollback"); });
        throw new Error("outer_rollback");
      }), /outer_rollback/);
      const result = await f.db.transaction(async () => {
        await f.db.exec("INSERT INTO callback_probe VALUES ('persisted')");
        await afterCommit(f.db, () => { seen.push("parent"); });
        await assert.rejects(f.db.transaction(async () => {
          await afterCommit(f.db, () => { seen.push("nested_rollback"); });
          throw new Error("nested_rollback");
        }), /nested_rollback/);
        await afterCommit(f.db, () => { throw new Error("observer_failure"); });
        await afterCommit(f.db, () => { seen.push("after_failure"); });
        return "committed";
      });
      assert.equal(result, "committed");
      assert.deepEqual(seen, ["parent", "after_failure"]);
      assert.equal((await f.db.query("SELECT id FROM callback_probe")).length, 1);
    } finally { await f.close(); }
  });

  test(`${engine} 只读一致快照不发布业务提交回调，读隔离约束保留`, { skip }, async () => {
    const f = await open();
    try {
      let notified = false;
      await f.db.readSnapshot(async snapshot => {
        await snapshot.query("SELECT id FROM projects");
        await afterCommit(f.db, () => { notified = true; });
        await assert.rejects(snapshot.query("INSERT INTO projects(id,name,created_at,updated_at) VALUES ('forbidden','x','t','t')"));
      }).catch(error => {
        // PostgreSQL 的只读写入拒绝会中止该只读事务；SQLite 保持只读事务可继续。
        if (engine !== "postgres") throw error;
        assert.match(String(error), /aborted|read.only/i);
      });
      assert.equal(notified, false);
      assert.equal((await f.db.query("SELECT id FROM projects WHERE id = 'forbidden'")).length, 0);
    } finally { await f.close(); }
  });
}
