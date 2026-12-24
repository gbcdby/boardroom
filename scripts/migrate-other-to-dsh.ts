/**
 * Retired historical host-type management CLI (#59).
 *
 * Historical implementation: 27338351d8ecd2cfd8461102f2bf774040a4c11e,
 * scripts/migrate-other-to-dsh.ts and src/server/db/migrate-host-type.ts.
 * Even dry-run previously opened a legacy database. No configuration or
 * source resolution is permitted here under the PostgreSQL-only policy.
 */
console.error("[MIGRATION_RETIRED] 历史 host-type 数据迁移入口已停用（含 dry-run）。请保留原数据；PostgreSQL 专用处理尚未验收，勿自动迁移或切换数据源。");
process.exitCode = 1;
