import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { migrations } from "../src/server/db/migrations/index.ts";
import { runMigrations } from "../src/server/db/migrate.ts";
import { readSqliteSourceClients } from "../src/server/storage/maintenance/sqlite-source-clients.ts";
import { MaintenanceFailure } from "../src/server/storage/maintenance/error.ts";

const marker = "1".repeat(32);
const v1Columns = ["client_id", "database_instance_id", "entrypoint", "build_id", "protocol_version", "host_identity_json",
  "process_identity_json", "db_sessions_json", "registered_epoch", "observed_epoch", "drain_epoch", "drain_state",
  "drain_receipt_digest", "registered_at", "last_observed_at", "ended_at"];

async function fixture(v2: boolean) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "br-format-sqlite-")));
  const db = new Database(join(directory, "source.db"));
  try {
    db.pragma("encoding='UTF-8'"); runMigrations(db, migrations);
    if (v2) {
      db.exec("ALTER TABLE storage_source_clients ADD COLUMN writer_format_digest TEXT");
      db.exec("ALTER TABLE storage_maintenance ADD COLUMN profile_takeover_terminal_json TEXT");
    }
    db.prepare("UPDATE storage_maintenance SET database_instance_id=?").run(marker);
    const columns = v2 ? [...v1Columns, "writer_format_digest"] : v1Columns;
    const values = v1Columns.map(() => "?").concat(v2 ? ["?"] : []);
    db.prepare(`INSERT INTO storage_source_clients(${columns.join(",")}) VALUES(${values.join(",")})`).run(
      "client", marker, "maintenance-controller", "boardroom-maintenance-control-v1", 1,
      "{}", "{}", "{}", 1, 1, null, "none", null, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", null,
      ...v2 ? [null] : []);
    return { db, async close() { db.close(); await rm(directory, { recursive: true }); } };
  } catch (error) { db.close(); await rm(directory, { recursive: true }); throw error; }
}

test("SC-L05: native SQLite reader accepts stable v1 and additive v2 catalogs", async () => {
  const v1 = await fixture(false), v2 = await fixture(true);
  try {
    const before = readSqliteSourceClients(v1.db);
    assert.equal(before.rows.length, 1);
    assert.equal(Object.keys(before.rows[0]!).length, 16);
    assert.equal(before.rows[0]!.protocol_version[1], "1");

    const after = readSqliteSourceClients(v2.db);
    assert.equal(after.rows.length, 1);
    assert.equal(Object.keys(after.rows[0]!).length, 17);
    assert.equal(after.rows[0]!.protocol_version[1], "1");
    assert.deepEqual((after.rows[0]! as unknown as Record<string, unknown>).writer_format_digest, ["null"]);
    assert.notEqual(after.schemaManifestDigest, before.schemaManifestDigest);
  } finally { await v1.close(); await v2.close(); }
});

test("SC-L06: a mixed catalog is rejected rather than guessed", async () => {
  const fixtureV2 = await fixture(true);
  try {
    fixtureV2.db.exec("ALTER TABLE storage_source_clients DROP COLUMN writer_format_digest");
    fixtureV2.db.exec("ALTER TABLE storage_source_clients ADD COLUMN writer_format_digest TEXT");
    fixtureV2.db.exec("ALTER TABLE storage_source_clients ADD COLUMN unexpected TEXT");
    assert.throws(() => readSqliteSourceClients(fixtureV2.db), error =>
      error instanceof MaintenanceFailure && error.code === "schema_guard_incomplete");
  } finally { await fixtureV2.close(); }
});

test("SC-L07: v2 manifest/client binding succeeds and cross-version binding is rejected", async () => {
  const { bindSourceClientManifestRows } = await import("../src/server/storage/maintenance/control-candidate/rows.ts");
  const { readSqliteManifests } = await import("../src/server/storage/maintenance/sqlite-manifests.ts");
  const { buildSourceClientsRoster } = await import("../src/server/storage/maintenance/source-clients.ts");
  const hash = "b".repeat(64);
  const source = { kind: "sqlite" as const, databaseInstanceId: marker, identityDigest: hash };
  const plan = { ref: `plans/${hash}.json`, sha256: hash, bytes: "123" };
  const roster = (rows: readonly unknown[], textEncoding: { backend: "sqlite" | "postgres"; name: string }) =>
    buildSourceClientsRoster({ formatVersion: 1, kind: "source-clients-roster", source, migrationId: "migration",
      plan, fenceEpoch: "1", receiptGeneration: "1", textEncoding, rows });
  const v1 = await fixture(false), v2 = await fixture(true);
  try {
    const v1Observation = readSqliteSourceClients(v1.db), v1Manifests = readSqliteManifests(v1.db);
    const v2Observation = readSqliteSourceClients(v2.db), v2Manifests = readSqliteManifests(v2.db);
    const v2Table = v2Manifests.tables.find(table => table.name === "storage_source_clients")!;
    const stable = bindSourceClientManifestRows(v2Manifests, roster(v2Observation.rows, v2Observation.textEncoding).rows,
      v2Observation.textEncoding, v2Table.columns);
    assert.equal(stable.rows.length, 1);
    assert.equal(stable.rows[0]!.client_id, "client");

    // An archived v1 roster must never bind to a v2-format live manifest.
    assert.throws(() => bindSourceClientManifestRows(v2Manifests, roster(v1Observation.rows, v1Observation.textEncoding).rows,
      v1Observation.textEncoding, v2Table.columns));
    const v1Table = v1Manifests.tables.find(table => table.name === "storage_source_clients")!;
    assert.throws(() => bindSourceClientManifestRows(v1Manifests, roster(v2Observation.rows, v2Observation.textEncoding).rows,
      v2Observation.textEncoding, v1Table.columns));
  } finally { await v1.close(); await v2.close(); }
});
