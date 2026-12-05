import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { MaintenanceFailure } from "../src/server/storage/maintenance/error.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "../src/server/identity/internal/m2-profile-writer-contract.ts";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { identityFixture } from "./helpers/identity-fixture.ts";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import type { DbRow, DbTransaction } from "../src/server/db/driver.ts";
import { sqliteGuardManifest } from "../src/server/storage/schema-guards.ts";
import { canonicalJson } from "../src/server/storage/maintenance/canonical.ts";
import { commitProfileTakeoverInTx } from "../src/server/storage/maintenance/profile-takeover-commit.ts";
import type { CommitAInput } from "../src/server/identity/config-takeover-commit.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const text = (value: string) => ["text", Buffer.from(value, "utf8").toString("hex")] as const;
const integer = (value: number) => ["integer", String(value)] as const;
const nil = ["null"] as const;

function commitInput(agentId: string, runtimeId: string, bindingId: string, memberId: string, projectId: string, groupId: string): CommitAInput {
  const physicalSourceRef = { artifactId: "physical", digest: "1".repeat(64) };
  const snapshotReceiptRef = { artifactId: "snapshot", digest: "2".repeat(64) };
  const captureRef = { captureId: "capture", sourceDigest: "3".repeat(64), artifactDigest: "4".repeat(64) };
  const planId = "plan", activationId = "activation", planDigest = "5".repeat(64);
  const body = { requestId: "request", physicalSourceRef, snapshotReceiptRef, captureRef,
    schemaBeforeDigest: "6".repeat(64), schemaAfterDigest: "7".repeat(64),
    guardTransition: { protocolBefore: 1, protocolAfter: 2, guardBeforeDigest: "8".repeat(64),
      guardAfterDigest: "9".repeat(64), schemaBeforeDigest: "6".repeat(64), schemaAfterDigest: "7".repeat(64),
      writerFormat: "s2-profile-config/v1", writerFormatDigest: "a".repeat(64),
      registeredUpgrade: { artifactId: "upgrade", digest: "b".repeat(64) } },
    allowedDeltaManifest: { artifactId: "delta", digest: "c".repeat(64) }, targetRowsDigest: "d".repeat(64),
    sourceToTargetManifest: { artifactId: "mapping", digest: "e".repeat(64) }, committedAuthority: "profile" };
  return { activationId, requestId: "request", planId, planDigest, physicalSourceRef, snapshotReceiptRef,
    capture: { ...captureRef, captureJson: "{}" }, receiptBody: body,
    payloadDigest: hash(canonicalJson({ ...body, planRef: { planId, digest: planDigest } })),
    profiles: [{ agentId, legacyRuntimeId: runtimeId, content: { preferredHost: "claude-code" } }],
    bindings: [{ bindingId, agentId, projectId, groupId, memberId, originalLegacyBindingId: bindingId,
      content: { roleRef: null, profileOverrides: {} } }] };
}

test("PT-01: 提交 A 在同一事务完成 DDL、协议激活与权威切换", async () => {
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { fileMustExist: true });
  try {
    db.pragma("foreign_keys=ON");
    db.exec("ALTER TABLE storage_source_clients ADD COLUMN writer_format_digest TEXT; "
      + "ALTER TABLE storage_maintenance ADD COLUMN profile_takeover_terminal_json TEXT");
    const instance = (db.prepare("SELECT database_instance_id FROM storage_maintenance").get() as { database_instance_id: string }).database_instance_id;
    db.prepare(`UPDATE storage_maintenance SET admission='sealed', fence_epoch=1, active_migration_id='migration',
      plan_digest=?, control_root_json='{}', mutex_identity_json='{}', journal_record_ref='journals/m/1-${"1".repeat(64)}.json',
      journal_digest=?, journal_sequence=1 WHERE singleton=1`).run("5".repeat(64), "1".repeat(64));
    const clientId = "coordinator";
    db.prepare(`INSERT INTO storage_source_clients (client_id, database_instance_id, entrypoint, build_id, protocol_version,
      host_identity_json, process_identity_json, db_sessions_json, registered_epoch, observed_epoch, drain_epoch, drain_state,
      drain_receipt_digest, registered_at, last_observed_at, ended_at)
      VALUES (?, ?, 'maintenance-controller', 'boardroom-maintenance-control-v1', 1, '{}', '{}', '{}', 1, 1, NULL, 'none', NULL, 't', 't', NULL)`)
      .run(clientId, instance);
    const expectedClient = {
      client_id: text(clientId), database_instance_id: text(instance), entrypoint: text("maintenance-controller"),
      build_id: text("boardroom-maintenance-control-v1"), protocol_version: integer(1) as unknown as readonly ["integer", "1"],
      host_identity_json: text("{}"), process_identity_json: text("{}"), db_sessions_json: text("{}"),
      registered_epoch: integer(1), observed_epoch: integer(1), drain_epoch: nil, drain_state: text("none"),
      drain_receipt_digest: nil, registered_at: text("t"), last_observed_at: text("t"), ended_at: nil,
    };
    const controlBefore = db.prepare("SELECT * FROM storage_maintenance").get() as Record<string, string | number | null>;
    const tx: DbTransaction = {
      async query<T extends DbRow>(sql: string, params: readonly unknown[] = []) { return db.prepare(sql).all(...params) as T[]; },
      async exec(sql: string, params: readonly unknown[] = []) { return params.length ? db.prepare(sql).run(...params).changes : (db.exec(sql), 0); },
    };
    const guardDigest = "f".repeat(64);
    db.exec("BEGIN IMMEDIATE");
    // 当前库仍是 v1 CHECK；未先执行冻结 DDL 计划时必须整笔拒绝并回滚。
    await assert.rejects(commitProfileTakeoverInTx(tx, "sqlite", {
      controlBefore, clientsBefore: [expectedClient],
      activation: { guardManifestDigest: "f".repeat(64), journalRecordRef: `journals/m/9-${"f".repeat(64)}.json`,
        journalDigest: "f".repeat(64), journalSequence: "9",
        coordinator: { clientIdHex: text(clientId)[1], writerFormatDigest: "a".repeat(64) } },
      commitA: commitInput("agent", "runtime", "binding", "member", "project", "group"),
    }, () => "2026-12-05T00:00:00.000Z"));
    db.exec("ROLLBACK");
    assert.equal((db.prepare("SELECT count(*) AS n FROM config_authority").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT protocol_version FROM storage_maintenance").get() as { protocol_version: number }).protocol_version, 1);
  } finally { db.close(); await f.close(); }
});

test("PT-02: guard digest 不是同事务实际安装值时拒绝激活", async () => {
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { fileMustExist: true });
  try {
    db.exec("ALTER TABLE storage_source_clients ADD COLUMN writer_format_digest TEXT; "
      + "ALTER TABLE storage_maintenance ADD COLUMN profile_takeover_terminal_json TEXT");
    db.prepare(`UPDATE storage_maintenance SET admission='sealed', fence_epoch=1, active_migration_id='migration',
      plan_digest=?, control_root_json='{}', mutex_identity_json='{}', journal_record_ref='journals/m/1-${"1".repeat(64)}.json',
      journal_digest=?, journal_sequence=1 WHERE singleton=1`).run("5".repeat(64), "1".repeat(64));
    const controlBefore = db.prepare("SELECT * FROM storage_maintenance").get() as Record<string, string | number | null>;
    const tx: DbTransaction = {
      async query<T extends DbRow>(sql: string, params: readonly unknown[] = []) { return db.prepare(sql).all(...params) as T[]; },
      async exec(sql: string, params: readonly unknown[] = []) { return params.length ? db.prepare(sql).run(...params).changes : (db.exec(sql), 0); },
    };
    db.exec("BEGIN IMMEDIATE");
    await assert.rejects(commitProfileTakeoverInTx(tx, "sqlite", {
      controlBefore, clientsBefore: [],
      activation: { guardManifestDigest: "0".repeat(64), journalRecordRef: `journals/m/9-${"f".repeat(64)}.json`,
        journalDigest: "f".repeat(64), journalSequence: "9",
        coordinator: { clientIdHex: text("coordinator")[1],
          writerFormatDigest: M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest } },
      commitA: commitInput("agent", "runtime", "binding", "member", "project", "group"),
    }, () => "2026-12-05T00:00:00.000Z"), error => error instanceof MaintenanceFailure && error.code === "source_changed");
    db.exec("ROLLBACK");
  } finally { db.close(); await f.close(); }
});
