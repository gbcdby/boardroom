import type { Migration } from "../migrate.ts";

/**
 * #153 greenfield 整库接管：配置权威与激活回执表。
 *
 * 只建结构，不建 config_authority 行、不切 owner、不回填、不开写入口。
 * 列集合逐项复用 M2 已接受的固定表合同：
 *   config_authority          — 5 列（sqlite-profile-observation-fixture.ts columns）
 *   config_activation_receipts — 17 列（R10 / m2-history-contracts.ts:51）
 * 约束按 m2-row-codecs.ts 的 FK 图与固定合同：format_version 精确 = 1；
 * receipt 的 request_id、payload_digest 唯一；capture triple 复合 FK。
 * 迁移号由总控串行分配为 v24；v1–v23 checksum 不变。
 */
const authority = `
  CREATE TABLE config_authority (
    singleton           INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
    format_version      INTEGER NOT NULL CHECK (format_version = 1),
    owner               TEXT NOT NULL CHECK (owner IN ('legacy', 'profile')),
    activation_id       TEXT REFERENCES config_activation_receipts(id) DEFERRABLE INITIALLY DEFERRED,
    source_binding_ref  TEXT NOT NULL,
    CHECK ((owner = 'legacy' AND activation_id IS NULL)
        OR (owner = 'profile' AND activation_id IS NOT NULL))
  );`;

// 17 列，全部 TEXT NOT NULL；id 主键。M2 合同还要求复合 FK
// (capture_id, capture_source_digest, capture_artifact_digest) →
// legacy_config_captures(id, source_digest, artifact_digest)（RESTRICT）。
// 该表是 M2 固定表但当前 main 无任何迁移创建它，直接引用会使本迁移失败；
// 因此本片不建该 FK，必须在开启 A/B receipt 写入的后续切片（#153 接管 A/B 提交）
// 创建 legacy_config_captures 的同一迁移中补齐并加双引擎悬空/合法 triple 测试。
const receipts = `
  CREATE TABLE config_activation_receipts (
    id                          TEXT PRIMARY KEY NOT NULL,
    request_id                  TEXT NOT NULL UNIQUE,
    plan_id                     TEXT NOT NULL,
    plan_digest                 TEXT NOT NULL,
    physical_source_ref         TEXT NOT NULL,
    snapshot_receipt_ref        TEXT NOT NULL,
    capture_id                  TEXT NOT NULL,
    capture_source_digest       TEXT NOT NULL,
    capture_artifact_digest     TEXT NOT NULL,
    schema_before_digest        TEXT NOT NULL,
    schema_after_digest         TEXT NOT NULL,
    guard_transition_json       TEXT NOT NULL,
    allowed_delta_ref           TEXT NOT NULL,
    target_rows_digest          TEXT NOT NULL,
    source_to_target_manifest_ref TEXT NOT NULL,
    payload_json                TEXT NOT NULL,
    payload_digest              TEXT NOT NULL,
    UNIQUE (id, payload_digest)
  );`;

// 收据不可变：UPDATE / DELETE 一律拒绝。
const sqliteGuard = `
  CREATE TRIGGER config_activation_receipts_update_guard BEFORE UPDATE ON config_activation_receipts
  BEGIN SELECT RAISE(ABORT, 'config_activation_receipt_immutable'); END;
  CREATE TRIGGER config_activation_receipts_delete_guard BEFORE DELETE ON config_activation_receipts
  BEGIN SELECT RAISE(ABORT, 'config_activation_receipt_immutable'); END;
`;

const pgGuard = `
  CREATE FUNCTION config_activation_receipts_update_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $cfg_guard$
  BEGIN RAISE EXCEPTION 'config_activation_receipt_immutable' USING ERRCODE = '23514'; END;
  $cfg_guard$;
  CREATE TRIGGER config_activation_receipts_update_guard BEFORE UPDATE ON config_activation_receipts
  FOR EACH ROW EXECUTE FUNCTION config_activation_receipts_update_guard_fn();
  CREATE TRIGGER config_activation_receipts_delete_guard BEFORE DELETE ON config_activation_receipts
  FOR EACH ROW EXECUTE FUNCTION config_activation_receipts_update_guard_fn();
`;

export const configAuthorityV24Migration: Migration = {
  version: 24,
  name: "config_authority_takeover",
  // 先建被引用的 receipts，再建引用它的 authority。
  up: receipts + authority + sqliteGuard,
  upPostgres: receipts + authority + pgGuard,
};
