import { digestJson, sha256 } from "../storage/maintenance/canonical.ts";
import type { DbTransaction } from "../db/driver.ts";
import type { V25TakeoverAction } from "./v25-takeover-actions.ts";

function fail(code: string): never { throw new Error(`v25_takeover_apply:${code}`); }
function quote(name: string): string { return `"${name.replaceAll('"', '""')}"`; }

export type ApplyResult = {
  readonly executed: readonly string[];
  readonly recreated: readonly string[];
};

/**
 * 在受信事务内执行 3B 动作计划。
 * - 只接受已由 buildV25TakeoverActions 生成并带 digest 的计划；
 * - rebuild/create 只能执行按 createSqlSha256 提供、且哈希匹配的已验证 DDL；
 * - archive 动作是纯证据，不产生 SQL；
 * - 循环 FK 依赖用 defer_foreign_keys 延迟到 COMMIT 检查，末尾主动 foreign_key_check 兜底。
 * 本函数不拥有事务、不发布 artifact、不决定提交/回滚；由调用方 service 包裹。
 */
export async function applyV25TakeoverActions(
  tx: DbTransaction,
  plan: { readonly body: { readonly contract: string; readonly actions: readonly V25TakeoverAction[] }; readonly digest: string },
  createSqlByHash: ReadonlyMap<string, string>,
): Promise<ApplyResult> {
  if (plan.body.contract !== "m2-v25-takeover-actions/r1") fail("invalid_plan_contract");
  if (digestJson(plan.body) !== plan.digest) fail("plan_digest_mismatch");
  const actions = plan.body.actions;
  if (!Array.isArray(actions) || actions.length === 0) fail("empty_plan");

  const executed: string[] = [];
  const recreated: string[] = [];
  // defer_foreign_keys 必须在事务内开启；foreign_keys 不能在事务内切换。
  await tx.exec("PRAGMA defer_foreign_keys = ON");
  // 进入任何变更前都不得存在悬空 FK；这是 fail-closed 前置条件。
  const before = await tx.query<{ violation: string }>("PRAGMA foreign_key_check");
  if (before.length) fail("precheck_foreign_key_violation");

  for (const action of actions) {
    switch (action.kind) {
      case "archive":
        if (!/^[a-f0-9]{64}$/.test(action.archiveDigest)) fail("invalid_archive_digest");
        break; // 归档是证据，DDL 由 service 在事务外先发布并确认耐久
      case "alter-table":
        if (sha256(action.sql) !== action.ddlDigest) fail("ddl_digest_mismatch");
        try { await tx.exec(action.sql); }
        catch (cause) { throw new Error(`v25_takeover_apply:ddl_execution_failed:alter-table:${action.table}.${action.name}`, { cause }); }
        executed.push(action.sql);
        break;
      case "create-index":
        if (sha256(action.sql) !== action.ddlDigest) fail("ddl_digest_mismatch");
        try { await tx.exec(action.sql); }
        catch (cause) { throw new Error(`v25_takeover_apply:ddl_execution_failed:create-index:${action.table}`, { cause }); }
        executed.push(action.sql);
        break;
      case "rebuild-table": {
        // 有额外列的表：逐列 DROP COLUMN 移除额外列，保留全部冻结列数据。
        // 不用 DROP+CREATE：循环 FK 下会失败且丢失冻结列数据；不用 RENAME：
        // SQLite 会改写引用产生悬空 FK。preservedColumns 来自归档器，已由 3A 步骤编排固定。
        if (!action.preservedColumns.length) fail("empty_rebuild_columns");
        for (const column of action.preservedColumns) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) fail("invalid_rebuild_column");
          try { await tx.exec(`ALTER TABLE ${quote(action.table)} DROP COLUMN ${quote(column)}`); }
          catch (cause) { throw new Error(`v25_takeover_apply:ddl_execution_failed:drop-column:${action.table}.${column}`, { cause }); }
          executed.push(`DROP COLUMN ${action.table}.${column}`);
        }
        recreated.push(action.table);
        break;
      }
      case "create-table": {
        const sql = createSqlByHash.get(action.createSqlSha256);
        if (sql === undefined) fail("missing_create_sql");
        if (sha256(sql) !== action.createSqlSha256) fail("create_sql_digest_mismatch");
        try { await tx.exec(sql); }
        catch (cause) { throw new Error(`v25_takeover_apply:ddl_execution_failed:create-table:${action.table}`, { cause }); }
        recreated.push(action.table);
        executed.push(sql);
        break;
      }
      case "verify-catalog":
        if (!/^[a-f0-9]{64}$/.test(action.beforeCatalogDigest) || !/^[a-f0-9]{64}$/.test(action.afterCatalogDigest))
          fail("invalid_catalog_digest");
        break; // 回读由 service 在事务内用 collectSqliteP1Views 完成并核对
      default:
        fail("unsupported_action");
    }
  }

  const after = await tx.query<{ violation: string }>("PRAGMA foreign_key_check");
  if (after.length) fail("postcheck_foreign_key_violation");
  await tx.exec("PRAGMA defer_foreign_keys = OFF");
  return Object.freeze({ executed: Object.freeze(executed), recreated: Object.freeze(recreated) });
}
