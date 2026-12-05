import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import { readSqliteV25TakeoverArchive } from "../src/server/identity/v25-takeover-archive.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

(process.platform === "linux" ? test : test.skip)("V25ART-01: 归档与合同 artifact 可耐久发布并回读", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "v25-takeover-artifact-"));
  const source = { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: "a".repeat(64) };
  const store = await ArtifactStore.create(path.join(dir, "control"), source);
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { readonly: true, fileMustExist: true });
  try {
    const archive = readSqliteV25TakeoverArchive(db, source, [
      { kind: "extra-column", table: "agent_profiles", name: "created_at" },
      { kind: "extra-table", table: "memory_object_refs" },
      { kind: "missing-table", table: "config_snapshots" },
    ]);
    const archiveRef = await store.putJson("v25-takeover-archive", archive.value);
    await store.confirmDurable(archiveRef);
    assert.deepEqual(await store.readJson(archiveRef, "v25-takeover-archive"), archive.value);

    const h = "a".repeat(64);
    const body = { contract: "m2-v25-takeover-migration/r1", backend: "sqlite" as const, source,
      baseVersion: 25 as const, targetUniverseDigest: "a18825bd529e22dd5b395f0416d3a26b90d5da773ea2ad4aa22efa20d7c27323",
      beforeCatalogDigest: h, afterCatalogDigest: h, guardBeforeDigest: h, guardAfterDigest: h,
      operations: [{ kind: "archive-table" as const, table: "memory_object_refs", archive: archiveRef }] };
    const contractRef = await store.putJson("v25-takeover-migration", body);
    await store.confirmDurable(contractRef);
    assert.deepEqual(await store.readJson(contractRef, "v25-takeover-migration"), body);
  } finally { db.close(); await f.close(); await rm(dir, { recursive: true, force: true }); }
});
