import type { DbDriver } from "../db/driver.ts";
import type { RepositorySet } from "../db/repositories.ts";
import { LegacyConfigMigrationRequiredError } from "../db/errors.ts";
import type { RuntimeBindingView, RuntimeView, RuntimeRepository, RuntimeConfig, RuntimeOverrides } from "../runtime/types.ts";

/**
 * #153 生产写权切换第一片：配置写入适配器（设计见
 * `.agent-output/auto-20261201/s153-prod-write-adapter-design-20261202.md`）。
 *
 * 两个旧 HTTP 配置写入口共用一处写权判定：
 * - 未接管对象（默认）：原样委托旧 repository，响应/观察事件/DTO 逐字不变（WA-01）；
 * - 已接管 profile 的 defaults PUT：任何写入前稳定 409（DTO 裁决 Option 2 / AC-153-DEFAULTS-409）；
 * - 已接管 binding PUT：稳定 409，引导走配置服务（WA-04）；
 * - 普通 PUT 永不触发 adopt（WA-05）。
 *
 * 本片不建 config_authority、不 seed 权威行、不占迁移号、不伪造 S4 证据、不放宽 activationScope。
 * 生产行为与现状等价（未接管库走 repo）；facade 写入与真实权威切换属后续切片，
 * 须在 DTO 映射、legacy→新权威 revision CAS、runtime 守卫与 W1/W2 端到端验收齐备后另行交付。
 *
 * 注意：本文件的 adopted() 是与 repository F2 guard 等价的探测骨架，只决定「旧 repo 是否仍可写」，
 * 不是最终 WA-03/04 判定。缺行/坏行/来源不符/证据不可读的最终拒写语义由后续权威切片承接。
 */

export interface ConfigWritePort {
  updateDefaults(id: string, expectedRevision: number,
    input: Partial<RuntimeConfig> & Pick<RuntimeConfig, "workdir">): Promise<RuntimeView>;
  updateBinding(id: string, input: {
    overrides: RuntimeOverrides; runtimeRevision: number; bindingRevision: number;
    advancedStrategy?: "bypassPermissions" | null;
  }): Promise<RuntimeBindingView>;
}

export interface ConfigWriteAdapterOptions {
  readonly db: DbDriver;
  readonly repos: RepositorySet;
  readonly repo: RuntimeRepository;
}

async function markerTableExists(db: DbDriver, repos: RepositorySet, table: "agent_profiles" | "group_bindings"): Promise<boolean> {
  const sql = db.kind === "postgres"
    ? "SELECT to_regclass(?) AS present"
    : "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?";
  const rows = await repos.context.query<{ present?: string | null; name?: string }>(sql, [table]);
  return db.kind === "postgres" ? rows[0]?.present != null : rows.length > 0;
}

async function adopted(db: DbDriver, repos: RepositorySet,
  table: "agent_profiles" | "group_bindings", column: "legacy_runtime_id" | "original_legacy_binding_id", key: string): Promise<boolean> {
  if (!await markerTableExists(db, repos, table)) return false;
  try {
    const rows = await repos.context.query<{ marker: string }>(
      `SELECT ${column} AS marker FROM ${table} WHERE ${column} = ? LIMIT 1`, [key]);
    return rows.length > 0;
  } catch (error) {
    const code = (error as { code?: string })?.code ?? "";
    const message = String((error as Error)?.message ?? "");
    const tableMissing = code === "SQLITE_ERROR" && new RegExp(`no such table:\\s*${table}\\b`).test(message)
      || code === "42P01" && message.includes(table);
    const transient = code === "55P03" || code === "57014"
      || /canceling statement due to (lock|statement) timeout/.test(message);
    // 与 repository F2 guard 一致：缺表/瞬态 fail-open 为「未接管」，不误拒合法旧库。
    if (tableMissing || transient) return false;
    throw error;
  }
}

export function createConfigWriteAdapter(options: ConfigWriteAdapterOptions): ConfigWritePort {
  const { db, repos, repo } = options;

  return {
    async updateDefaults(id: string, expectedRevision: number,
      input: Partial<RuntimeConfig> & Pick<RuntimeConfig, "workdir">): Promise<RuntimeView> {
      // 写权判定在任何校验/读取之前，与 repository F2 guard 顺序一致
      if (await adopted(db, repos, "agent_profiles", "legacy_runtime_id", id)) {
        // DTO 裁决 Option 2：profile PUT 无绑定上下文，无法安全做 workdir 回显；整次 409，零写入。
        throw new LegacyConfigMigrationRequiredError("该配置已由新服务接管，请通过绑定配置处理工作目录");
      }
      return repo.updateDefaults(id, expectedRevision, input);
    },

    async updateBinding(id: string,
      input: { overrides: RuntimeOverrides; runtimeRevision: number; bindingRevision: number;
        advancedStrategy?: "bypassPermissions" | null }): Promise<RuntimeBindingView> {
      if (await adopted(db, repos, "group_bindings", "original_legacy_binding_id", id)) {
        throw new LegacyConfigMigrationRequiredError("该绑定配置已由新服务接管，请通过配置服务修改");
      }
      return repo.updateBinding(id, input);
    },
  };
}
