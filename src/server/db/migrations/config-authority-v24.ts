import type { Migration } from "../migrate.ts";

/**
 * #153 greenfield 整库接管：配置权威与激活回执表。
 *
 * 只建结构，不建 config_authority 行、不切 owner、不回填、不开写入口。
 * 列集合复用 M2 已接受的固定表合同（m2-durable-types.ts FixedTable、
 * sqlite-profile-read-source.ts 的 config_authority / config_activation_receipts 列），
 * 不另造同名字段。迁移号由总控串行分配为 v24；v1–v23 checksum 不变。
 *
 * authority 表：singleton 单行；owner 在 legacy/profile 间切换；
 * source_binding_ref 记录该权威绑定的物理源；activation_id 指向本次激活回执。
 * receipts 表：一次激活的不可变证据链；更新/删除由守卫禁止。
 */
const authority = `
  CREATE TABLE config_authority (
    singleton           INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
    format_version      INTEGER NOT NULL CHECK (format_version >= 1),
    owner               TEXT NOT NULL CHECK (owner IN ('legacy', 'profile')),
    activation_id       TEXT REFERENCES config_activation_receipts(id) DEFERRABLE INITIALLY DEFERRED,
    source_binding_ref  TEXT NOT NULL,
    CHECK ((owner = 'legacy' AND activation_id IS NULL)
        OR (owner = 'profile' AND activation_id IS NOT NULL))
  );`;

const receipts = `
  CREATE TABLE config_activation_receipts (
    id                     TEXT PRIMARY KEY NOT NULL,
    request_id             TEXT NOT NULL,
    plan_id                TEXT NOT NULL,
    plan_digest            TEXT NOT NULL CHECK (length(plan_digest) = 64),
    physical_source_ref    TEXT NOT NULL,
    snapshot_receipt_ref   TEXT NOT NULL,
    capture_id             TEXT NOT NULL,
    capture_source_digest  TEXT NOT NULL CHECK (length(capture_source_digest) = 64),
    capture_artifact_digest TEXT NOT NULL CHECK (length(capture_artifact_digest) = 64),
    schema_before_digest   TEXT NOT NULL CHECK (length(schema_before_digest) = 64),
    schema_after_digest    TEXT NOT NULL CHECK (length(schema_after_digest) = 64),
    created_at             TEXT NOT NULL
  );`;

// 收据不可变：UPDATE / DELETE 一律拒绝。authority 行只允许受信 A/B 提交写入，
// 普通业务路径不得 INSERT/UPDATE/DELETE；守卫只覆盖最容易被绕过的收据表。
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
