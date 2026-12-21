import test from "node:test";
import assert from "node:assert/strict";
import { afterCommit } from "../src/server/db/after-commit.ts";
import type { SqliteDriver } from "../src/server/db/drivers/sqlite.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

import { registerCases } from "./helpers/after-commit-cases.ts";

registerCases("sqlite");

test("sqlite 隐式 exec 和 query RETURNING 提交后释放串行队列，回调重入不死锁", { timeout: 10_000 }, async () => {
  const f = await identityFixture("sqlite");
  try {
    await f.db.exec("CREATE TABLE callback_probe (id TEXT PRIMARY KEY)");
    const seen: string[] = [];
    (f.db as SqliteDriver).handle.function("stage_callback", (value: string) => {
      void afterCommit(f.db, async () => {
        assert.equal(f.db.currentTransactionContext(), undefined);
        assert.equal((await f.db.query("SELECT id FROM callback_probe WHERE id = ?", [value])).length, 1);
        seen.push(value);
      });
      return value;
    });
    assert.equal(await f.db.exec("INSERT INTO callback_probe VALUES (stage_callback('exec'))"), 1);
    const returned = await f.db.query<{ id: string }>("INSERT INTO callback_probe VALUES (stage_callback('returning')) RETURNING id");
    assert.deepEqual(returned, [{ id: "returning" }]);
    assert.deepEqual(seen, ["exec", "returning"]);
  } finally { await f.close(); }
});
