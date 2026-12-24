/**
 * Retired mixed-engine M1 migration CLI (#54).
 *
 * Historical implementation: 27338351d8ecd2cfd8461102f2bf774040a4c11e,
 * scripts/migrate-data.ts and src/server/db/migrate-data.ts.
 * No command (including validate, rollback or explicit PostgreSQL pairs)
 * may load that mixed-engine module under the PostgreSQL-only policy.
 * A separate PostgreSQL-only migration design and acceptance are required.
 */
console.error("[MIGRATION_RETIRED] 历史混合数据库迁移入口已停用。PostgreSQL 专用迁移、校验和回滚尚未验收；请保留原数据及一致备份，勿自动迁移或切换数据源。");
process.exitCode = 1;
