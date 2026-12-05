import assert from "node:assert/strict";
import Database from "better-sqlite3";
import path from "node:path";
import test from "node:test";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import { readSqliteV25TakeoverArchive } from "../src/server/identity/v25-takeover-archive.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

test("V25ARC-01: 额外列与额外表从真实库捕获为 typed cells", async () => {
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { readonly: true, fileMustExist: true });
  try {
    const source = { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: "a".repeat(64) };
    const archive = readSqliteV25TakeoverArchive(db, source, [
      { kind: "extra-column", table: "agent_profiles", name: "created_at" },
      { kind: "extra-table", table: "memory_object_refs" },
      { kind: "missing-table", table: "config_snapshots" },
    ]);
    assert.equal(archive.value.contract, "m2-v25-takeover-archive/r1");
    assert.deepEqual(archive.value.columns.map(item => item.table), ["agent_profiles"]);
    assert.deepEqual(archive.value.columns[0]!.columns, ["created_at"]);
    assert.deepEqual(archive.value.tables.map(item => item.table), ["memory_object_refs"]);
    assert.match(archive.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(readSqliteV25TakeoverArchive(db, source, [
      { kind: "extra-column", table: "agent_profiles", name: "created_at" },
      { kind: "extra-table", table: "memory_object_refs" },
      { kind: "missing-table", table: "config_snapshots" },
    ]).digest, archive.digest);
  } finally { db.close(); await f.close(); }
});

test("V25ARC-02: 不存在的列/表无法生成归档证据", async () => {
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { readonly: true, fileMustExist: true });
  try {
    const source = { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: "a".repeat(64) };
    assert.throws(() => readSqliteV25TakeoverArchive(db, source,
      [{ kind: "extra-column", table: "agent_profiles", name: "no_such_column" }]));
    assert.throws(() => readSqliteV25TakeoverArchive(db, source,
      [{ kind: "extra-table", table: "no_such_table" }]));
  } finally { db.close(); await f.close(); }
});
