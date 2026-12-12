import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import path from "node:path";
import { identityFixture } from "./helpers/identity-fixture.ts";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import { readM2RewriteFootprint } from "../src/server/identity/m2-rewrite-footprint.ts";
import { buildM2ControlSchemaSql } from "../src/server/identity/m2-control-schema-sql.ts";
import { applyM2ControlSchemaSql } from "../src/server/identity/m2-control-schema-apply.ts";
import { activateProtocolInTx } from "../src/server/storage/maintenance/protocol-activate.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "../src/server/identity/internal/m2-profile-writer-contract.ts";
import { sqliteGuardManifest } from "../src/server/storage/schema-guards.ts";
import type { DbRow, DbTransaction } from "../src/server/db/driver.ts";
import type { SourceClientRawRow } from "../src/server/storage/maintenance/types.ts";

const text = (value: string) => ["text", Buffer.from(value, "utf8").toString("hex")] as const;
const integer = (value: number) => ["integer", String(value)] as const;
const nil = ["null"] as const;
const clientId = "coordinator";
const digest = "c".repeat(64);
const writerDigest = M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest;

test("PA-01: 协议激活在同一事务内把所有 client 行转换到 protocol 2 并写 writer digest", async () => {
  const f = await identityFixture("sqlite", 21);
  const file = path.join(f.dir, DATABASE_FILE_NAME);
  const db = new Database(file, { fileMustExist: true });
  let guardAfter = "";
  try {
    db.pragma("foreign_keys=ON");
    const instance = (db.prepare("SELECT database_instance_id FROM storage_maintenance").get() as { database_instance_id: string }).database_instance_id;
    db.prepare(`INSERT INTO storage_source_clients (client_id, database_instance_id, entrypoint, build_id, protocol_version,
      host_identity_json, process_identity_json, db_sessions_json, registered_epoch, observed_epoch, drain_epoch, drain_state,
      drain_receipt_digest, registered_at, last_observed_at, ended_at)
      VALUES (?, ?, 'maintenance-controller', 'boardroom-maintenance-control-v1', 1, '{}', '{}', '{}', 1, 1, NULL, 'none', NULL, 't', 't', NULL)`)
      .run(clientId, instance);
    db.prepare(`INSERT INTO storage_source_clients (client_id, database_instance_id, entrypoint, build_id, protocol_version,
      host_identity_json, process_identity_json, db_sessions_json, registered_epoch, observed_epoch, drain_epoch, drain_state,
      drain_receipt_digest, registered_at, last_observed_at, ended_at)
      VALUES (?, ?, 'owned-background', 'worker-v1', 1, '{}', '{}', '{}', 1, 1, NULL, 'none', NULL, 't', 't', NULL)`)
      .run("worker", instance);
    const expectedClient: SourceClientRawRow = {
      client_id: text(clientId), database_instance_id: text(instance), entrypoint: text("maintenance-controller"),
      build_id: text("boardroom-maintenance-control-v1"), protocol_version: integer(1) as unknown as readonly ["integer", "1"],
      host_identity_json: text("{}"), process_identity_json: text("{}"), db_sessions_json: text("{}"),
      registered_epoch: integer(1), observed_epoch: integer(1), drain_epoch: nil, drain_state: text("none"),
      drain_receipt_digest: nil, registered_at: text("t"), last_observed_at: text("t"), ended_at: nil,
    };
    const expectedWorker: SourceClientRawRow = { ...expectedClient,
      client_id: text("worker"), entrypoint: text("owned-background"), build_id: text("worker-v1") };

    const snapshot = await f.db.readSnapshot(s => readM2RewriteFootprint(s, "sqlite"));
    const plan = buildM2ControlSchemaSql(snapshot);
    const tx: DbTransaction = {
      async query<T extends DbRow>(sql: string, params: readonly unknown[] = []) { return db.prepare(sql).all(...params) as T[]; },
      async exec(sql: string, params: readonly unknown[] = []) { return params.length ? db.prepare(sql).run(...params).changes : (db.exec(sql), 0); },
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      await applyM2ControlSchemaSql(tx, plan, snapshot.digest);
      const control = (await tx.query<DbRow>("SELECT * FROM storage_maintenance"))[0]! as Record<string, string | number | null>;
      const expectedControl = { ...control };
      guardAfter = sqliteGuardManifest(db, 2);
      const after = { guardManifestDigest: guardAfter, journalRecordRef: `journals/m/9-${digest}.json`,
        journalDigest: digest, journalSequence: "9" };
      await activateProtocolInTx(tx, "sqlite", { expectedControl, after,
        expectedClients: [expectedClient, expectedWorker], coordinator: { clientIdHex: text(clientId)[1], writerFormatDigest: writerDigest } });
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }

    const control = db.prepare("SELECT protocol_version, guard_manifest_digest, journal_digest, profile_takeover_terminal_json FROM storage_maintenance").get() as Record<string, unknown>;
    assert.equal(control.protocol_version, 2);
    assert.equal(control.guard_manifest_digest, guardAfter);
    assert.equal(sqliteGuardManifest(db, 2), guardAfter);
    assert.equal(control.journal_digest, digest);
    assert.equal(control.profile_takeover_terminal_json, null);
    const client = db.prepare("SELECT protocol_version, writer_format_digest FROM storage_source_clients WHERE client_id=?").get(clientId) as Record<string, unknown>;
    assert.equal(client.protocol_version, 2);
    assert.equal(client.writer_format_digest, writerDigest);
    const worker = db.prepare("SELECT protocol_version, writer_format_digest FROM storage_source_clients WHERE client_id='worker'").get() as Record<string, unknown>;
    assert.equal(worker.protocol_version, 2);
    assert.equal(worker.writer_format_digest, writerDigest);
  } finally { db.close(); await f.close(); }
});

