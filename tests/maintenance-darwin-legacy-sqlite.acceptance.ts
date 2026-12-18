import test from "node:test";
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { assertDarwinSqliteSource, bindDarwinSqliteSource } from "../src/server/storage/maintenance/darwin.ts";

// Historical explicit SQLite source proof; never registered by the host-only preflight.
assert.equal(process.platform, "darwin", "requires the actual macOS runner");
assert.equal(process.arch, "arm64", "requires the accepted macOS arm64 target");
async function temporary() { return mkdtemp(path.join(path.dirname(process.cwd()), "br-macos-maintenance-")); }

test("#152 macOS verifies the actual SQLite connection when its opened source is exchanged", async () => {
  const dir = await temporary(); const file = path.join(dir, "source.sqlite"); const db = new Database(file);
  try {
    db.exec("CREATE TABLE original(value)"); bindDarwinSqliteSource(db); assertDarwinSqliteSource(db);
    await rename(file, file + ".moved");
    const replacement = new Database(file); replacement.exec("CREATE TABLE replacement(value)"); replacement.close();
    assert.throws(() => assertDarwinSqliteSource(db), /source_changed/);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});
