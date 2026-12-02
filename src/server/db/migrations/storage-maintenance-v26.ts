import type { Migration } from "../migrate.ts";

/**
 * #153 提交 B 前置预备：控制表具备 v2 两列（不切换协议）。
 *
 * 只追加两个可空 TEXT 列，两引擎都用 ALTER TABLE ADD COLUMN：
 *   storage_maintenance.profile_takeover_terminal_json — 提交 B 的 terminal 槽位
 *   storage_source_clients.writer_format_digest        — v2 writer 格式摘要
 *
 * 刻意不改 protocol_version CHECK（保持 =1）、不加 pair CHECK、不写任何值：
 * - SQLite 重建表会改写运行时 br_storage_% 守卫 trigger 的引用，破坏 guard 覆盖；
 *   ADD COLUMN 不触发该问题，守卫由 runner 在同事务重新派生。
 * - 协议 1→2 是独立维护切片（checkM2ActivationControls），必须排在提交 B 开放写入之前；
 *   在协议 1 下写 terminal 并置 open 会产生合同拒绝的状态，故本片不做。
 *
 * v1–v25 checksum 不变；迁移号由总控串行分配 v26。
 */
const ddl = `
ALTER TABLE storage_maintenance ADD COLUMN profile_takeover_terminal_json TEXT;
ALTER TABLE storage_source_clients ADD COLUMN writer_format_digest TEXT;
`;

export const storageMaintenanceV26Migration: Migration = {
  version: 26,
  name: "storage_control_v2_columns_prep",
  up: ddl,
  upPostgres: ddl,
};
