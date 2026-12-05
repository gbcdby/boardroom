import assert from "node:assert/strict";
import Database from "better-sqlite3";
import path from "node:path";
import test from "node:test";
import type { DbRow, DbTransaction } from "../src/server/db/driver.ts";
import { commitProfileCompletionInTx } from "../src/server/storage/maintenance/profile-completion-commit.ts";
import { MaintenanceFailure } from "../src/server/storage/maintenance/error.ts";

function txFor(db: Database.Database): DbTransaction {
  return {
    async query<T extends DbRow>(sql: string, params: readonly unknown[] = []) { return db.prepare(sql).all(...params) as T[]; },
    async exec(sql: string, params: readonly unknown[] = []) { return params.length ? db.prepare(sql).run(...params).changes : (db.exec(sql), 0); },
  };
}

test("PCB-01: 提交 B 只接受 v2 sealed 前态并完成整行 CAS", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE storage_maintenance (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), database_instance_id TEXT NOT NULL,
      control_root_json TEXT, mutex_identity_json TEXT, fence_epoch BIGINT NOT NULL, admission TEXT NOT NULL,
      active_migration_id TEXT, plan_digest TEXT, owner_generation BIGINT NOT NULL, journal_record_ref TEXT,
      journal_digest TEXT, journal_sequence BIGINT NOT NULL, protocol_version INTEGER NOT NULL CHECK (protocol_version IN (1,2)),
      guard_manifest_digest TEXT NOT NULL, profile_takeover_terminal_json TEXT);
      CREATE TABLE storage_source_clients (client_id TEXT PRIMARY KEY, writer_format_digest TEXT);`);
    const h = (n: number) => String(n).padStart(64, "0");
    const terminalJson = `{"activation":{"activationId":"a","digest":"${h(1)}"}}`;
    const after = { fenceEpoch: 3, journalRecordRef: `journals/m/10-${h(2)}.json`,
      journalDigest: h(2), journalSequence: 10, terminalJson };
    const insert = db.prepare(`INSERT INTO storage_maintenance VALUES (1, ?, NULL, NULL, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL)`);
    insert.run("d".repeat(32), 2, "sealed", "migration", h(3), "old", h(4), 9, 2, h(5));
    const tx = txFor(db);
    const before = db.prepare("SELECT * FROM storage_maintenance").get() as Record<string, string | number | null>;
    db.exec("UPDATE storage_maintenance SET admission='open' WHERE singleton=1");
    await assert.rejects(commitProfileCompletionInTx(tx, "sqlite", { expectedControl: before, after, expectedClients: [] }),
      error => error instanceof MaintenanceFailure && error.code === "source_changed");
    db.exec("UPDATE storage_maintenance SET admission='sealed', profile_takeover_terminal_json='{}' WHERE singleton=1");
    assert.rejects(commitProfileCompletionInTx(tx, "sqlite", { expectedControl: before, after, expectedClients: [] }),
      error => error instanceof MaintenanceFailure && error.code === "source_changed");
    db.exec("UPDATE storage_maintenance SET profile_takeover_terminal_json=NULL WHERE singleton=1");
    const sealed = db.prepare("SELECT * FROM storage_maintenance").get() as Record<string, string | number | null>;
    await commitProfileCompletionInTx(tx, "sqlite", { expectedControl: sealed, after, expectedClients: [] });
    const current = db.prepare("SELECT * FROM storage_maintenance").get() as Record<string, unknown>;
    assert.equal(current.admission, "open");
    assert.equal(current.fence_epoch, 3);
    assert.equal(current.active_migration_id, null);
    assert.equal(current.plan_digest, null);
    assert.equal(current.journal_digest, after.journalDigest);
    assert.equal(current.profile_takeover_terminal_json, terminalJson);
  } finally { db.close(); }
});

test("PCB-02: 客户端逐格 CAS 接受精确行、拒绝任何单元格漂移", async () => {
  const db = new Database(":memory:");
  try {
    const cols = ["client_id", "database_instance_id", "entrypoint", "build_id", "protocol_version",
      "host_identity_json", "process_identity_json", "db_sessions_json", "registered_epoch", "observed_epoch",
      "drain_epoch", "drain_state", "drain_receipt_digest", "registered_at", "last_observed_at", "ended_at", "writer_format_digest"];
    db.exec(`CREATE TABLE storage_maintenance (singleton INTEGER PRIMARY KEY CHECK(singleton=1), database_instance_id TEXT NOT NULL,
      control_root_json TEXT, mutex_identity_json TEXT, fence_epoch BIGINT NOT NULL, admission TEXT NOT NULL,
      active_migration_id TEXT, plan_digest TEXT, owner_generation BIGINT NOT NULL, journal_record_ref TEXT,
      journal_digest TEXT, journal_sequence BIGINT NOT NULL, protocol_version INTEGER NOT NULL CHECK(protocol_version IN (1,2)),
      guard_manifest_digest TEXT NOT NULL, profile_takeover_terminal_json TEXT);
      CREATE TABLE storage_source_clients (${cols.map(c => `${c} TEXT`).join(",")});`);
    const h = (n: number) => String(n).padStart(64, "0");
    const cell = (v: string) => ["text", Buffer.from(v, "utf8").toString("hex")] as const;
    const row: Record<string, unknown> = Object.fromEntries(cols.map(c => [c, cell(`${c}-value`)]));
    const sql = `INSERT INTO storage_source_clients (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
    db.prepare(sql).run(...cols.map(c => `${c}-value`));
    db.prepare(`INSERT INTO storage_maintenance VALUES (1, ?, NULL, NULL, 2, 'sealed', 'm', ?, 1, ?, ?, 9, 2, ?, NULL)`)
      .run("d".repeat(32), h(1), "old", h(2), h(3));
    const control = db.prepare("SELECT * FROM storage_maintenance").get() as Record<string, string | number | null>;
    const after = { fenceEpoch: 3, journalRecordRef: `journals/m/10-${h(4)}.json`, journalDigest: h(4),
      journalSequence: 10, terminalJson: "{}" };
    const tx = txFor(db);
    await assert.rejects(commitProfileCompletionInTx(tx, "sqlite", { expectedControl: control, after,
      expectedClients: [{ ...row, entrypoint: cell("drifted") }] }),
      error => error instanceof MaintenanceFailure && error.code === "source_changed");
    await assert.rejects(commitProfileCompletionInTx(tx, "sqlite", { expectedControl: control, after,
      expectedClients: [row, row] }), error => error instanceof MaintenanceFailure && error.code === "source_changed");
  } finally { db.close(); }
});
