import assert from "node:assert/strict";
import Database from "better-sqlite3";
import path from "node:path";
import test from "node:test";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import { computeV25CatalogDigests } from "../src/server/identity/v25-catalog-digests.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

test("V25DIG-01: 四个 digest 均来自真实观察，guard 前后相等且 before/after catalog 不同", async () => {
  const f = await identityFixture("sqlite", 22);
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { readonly: true, fileMustExist: true });
  try {
    const d = computeV25CatalogDigests(db);
    for (const value of [d.beforeCatalogDigest, d.afterCatalogDigest, d.guardBeforeDigest, d.guardAfterDigest])
      assert.match(value, /^[a-f0-9]{64}$/);
    assert.equal(d.guardBeforeDigest, d.guardAfterDigest);
    assert.notEqual(d.beforeCatalogDigest, d.afterCatalogDigest);
    assert.equal(computeV25CatalogDigests(db).beforeCatalogDigest, d.beforeCatalogDigest); // 确定性
  } finally { db.close(); await f.close(); }
});
