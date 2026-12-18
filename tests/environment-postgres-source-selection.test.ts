import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectLegacyStorage, resolveBoardroomEnvironment } from "../src/server/environment.ts";

// This marker exercises the read-only inventory only; no SQLite client is constructed.
const legacyHeader = Buffer.from("SQLite format 3\0");
const testDescriptor = "postgres://fixture:fixture@127.0.0.1:1/selection_is_not_a_connection";

test("a selected config or directory does not silently switch an already discovered legacy database", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "boardroom-pg-selection-"));
  try {
    const cwd = path.join(root, "cwd");
    const legacy = path.join(root, "legacy");
    const oldData = path.join(legacy, "data");
    const config = path.join(root, "selected.json");
    const freshData = path.join(root, "new");
    const oldFile = path.join(oldData, "agent-studio.db");
    const home = path.join(root, "home");
    await mkdir(cwd);
    await mkdir(oldData, { recursive: true });
    await writeFile(oldFile, legacyHeader);
    await writeFile(config, JSON.stringify({ dataDir: freshData, pgConnectionString: testDescriptor }));
    for (const select of [
      { AGENT_STUDIO_CONFIG: config },
      { AGENT_STUDIO_DATA_DIR: freshData, AGENT_STUDIO_PG_CONNECTION_STRING: testDescriptor },
    ]) {
      await assert.rejects(resolveBoardroomEnvironment({
        cwd, knownLegacyCwds: [legacy], env: { BOARDROOM_HOME: home, ...select },
      }), { code: "legacy_migration_required" });
    }
    const explicit = await resolveBoardroomEnvironment({ cwd, knownLegacyCwds: [legacy],
      env: { BOARDROOM_HOME: home, AGENT_STUDIO_CONFIG: config, AGENT_STUDIO_DB_DRIVER: "postgres" } });
    assert.equal(explicit.databaseDescriptor.kind, "postgres");
    assert.ok(explicit.writable);
    assert.ok(explicit.inventory.sources.some(source => source.database.kind === "sqlite"));
    assert.deepEqual(await readFile(oldFile), legacyHeader);
    assert.deepEqual(await readdir(oldData), ["agent-studio.db"]);
    assert.deepEqual((await readdir(root)).sort(), ["cwd", "legacy", "selected.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("inspect-storage retains read-only legacy selection without asking for a PostgreSQL connection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "boardroom-pg-inspection-"));
  try {
    const dataDir = path.join(root, "old");
    const oldFile = path.join(dataDir, "agent-studio.db");
    const config = path.join(root, "selected.json");
    await mkdir(dataDir);
    await writeFile(oldFile, legacyHeader);
    await writeFile(config, JSON.stringify({ dataDir }));
    const inventory = await inspectLegacyStorage({ cwd: root, env: {
      BOARDROOM_HOME: path.join(root, "home"), AGENT_STUDIO_CONFIG: config,
    } });
    assert.equal(inventory.startupState, "legacy_found");
    assert.equal(inventory.sources.length, 1);
    assert.equal(inventory.sources[0]!.id, inventory.selectedSourceId);
    assert.equal(inventory.sources[0]!.database.kind, "sqlite");
    assert.deepEqual(await readFile(oldFile), legacyHeader);
    assert.deepEqual(await readdir(dataDir), ["agent-studio.db"]);
    assert.deepEqual((await readdir(root)).sort(), ["old", "selected.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
