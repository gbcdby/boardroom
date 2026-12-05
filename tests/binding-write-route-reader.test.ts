import assert from "node:assert/strict";
import Database from "better-sqlite3";
import path from "node:path";
import test from "node:test";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import { readSqliteBindingWriteRoute } from "../src/server/identity/binding-write-route-reader.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

test("BWR-03: 没有权威行且封写时，真实库路由拒绝写入", async () => {
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(readSqliteBindingWriteRoute(db), { route: "reject", code: "maintenance_write_closed" });
  } finally { db.close(); await f.close(); }
});
