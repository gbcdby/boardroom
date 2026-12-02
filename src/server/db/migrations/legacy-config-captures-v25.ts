import type { Migration } from "../migrate.ts";

/**
 * #153 A/B 提交承接：legacy_config_captures + config_activation_receipts 复合 FK。
 *
 * v24 已建 config_activation_receipts 但按注释未加复合 FK（目标表当时不存在）。
 * 本迁移按 M2 固定合同建 6 列 legacy_config_captures
 * （m2-history-contracts.ts:73 / m2-row-codecs.ts:325），并补齐
 * (capture_id, capture_source_digest, capture_artifact_digest) →
 * legacy_config_captures(id, source_digest, artifact_digest) RESTRICT 复合 FK。
 *
 * SQLite 不支持 ALTER TABLE ADD CONSTRAINT：按仓库既有重建模式
 * （新建 → 复制 → DROP → RENAME）重建收据表并保留 17 列、唯一约束与不可变守卫。
 * PG 用 ADD CONSTRAINT。v24 之前的 checksum 不变；本迁移号由总控串行分配 v25。
 */
const captures = `
  CREATE TABLE legacy_config_captures (
    id                  TEXT PRIMARY KEY NOT NULL,
    physical_source_ref TEXT NOT NULL,
    source_digest       TEXT NOT NULL,
    artifact_digest     TEXT NOT NULL,
    capture_json        TEXT NOT NULL,
    snapshot_receipt_ref TEXT NOT NULL,
    UNIQUE (id, source_digest, artifact_digest)
  );`;

const receiptsColumns = `id TEXT PRIMARY KEY NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  plan_id TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  physical_source_ref TEXT NOT NULL,
  snapshot_receipt_ref TEXT NOT NULL,
  capture_id TEXT NOT NULL,
  capture_source_digest TEXT NOT NULL,
  capture_artifact_digest TEXT NOT NULL,
  schema_before_digest TEXT NOT NULL,
  schema_after_digest TEXT NOT NULL,
  guard_transition_json TEXT NOT NULL,
  allowed_delta_ref TEXT NOT NULL,
  target_rows_digest TEXT NOT NULL,
  source_to_target_manifest_ref TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  UNIQUE (id, payload_digest),
  FOREIGN KEY (capture_id, capture_source_digest, capture_artifact_digest)
    REFERENCES legacy_config_captures(id, source_digest, artifact_digest) ON DELETE RESTRICT ON UPDATE RESTRICT`;

const sqliteRebuild = `
  CREATE TABLE config_activation_receipts_v25 (
    ${receiptsColumns}
  );
  INSERT INTO config_activation_receipts_v25
    (id, request_id, plan_id, plan_digest, physical_source_ref, snapshot_receipt_ref, capture_id,
     capture_source_digest, capture_artifact_digest, schema_before_digest, schema_after_digest,
     guard_transition_json, allowed_delta_ref, target_rows_digest, source_to_target_manifest_ref,
     payload_json, payload_digest)
    SELECT id, request_id, plan_id, plan_digest, physical_source_ref, snapshot_receipt_ref, capture_id,
     capture_source_digest, capture_artifact_digest, schema_before_digest, schema_after_digest,
     guard_transition_json, allowed_delta_ref, target_rows_digest, source_to_target_manifest_ref,
     payload_json, payload_digest FROM config_activation_receipts;
  DROP TRIGGER config_activation_receipts_update_guard;
  DROP TRIGGER config_activation_receipts_delete_guard;
  DROP TABLE config_activation_receipts;
  ALTER TABLE config_activation_receipts_v25 RENAME TO config_activation_receipts;
  CREATE TRIGGER config_activation_receipts_update_guard BEFORE UPDATE ON config_activation_receipts
  BEGIN SELECT RAISE(ABORT, 'config_activation_receipt_immutable'); END;
  CREATE TRIGGER config_activation_receipts_delete_guard BEFORE DELETE ON config_activation_receipts
  BEGIN SELECT RAISE(ABORT, 'config_activation_receipt_immutable'); END;
`;

const pgFk = `
  ALTER TABLE config_activation_receipts ADD CONSTRAINT m2_r10_fk_capture
    FOREIGN KEY (capture_id, capture_source_digest, capture_artifact_digest)
    REFERENCES legacy_config_captures(id, source_digest, artifact_digest) ON DELETE RESTRICT ON UPDATE RESTRICT;
`;

export const legacyConfigCapturesV25Migration: Migration = {
  version: 25,
  name: "legacy_config_captures_fk",
  up: captures + sqliteRebuild,
  upPostgres: captures + pgFk,
};
