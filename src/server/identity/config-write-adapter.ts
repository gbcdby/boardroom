import type { DbDriver } from "../db/driver.ts";
import type { RepositorySet } from "../db/repositories.ts";
import { LegacyConfigMigrationRequiredError } from "../db/errors.ts";
import type { Actor } from "../authz/authorize.ts";
import type { RuntimeBindingView, RuntimeView, RuntimeRepository, RuntimeConfig, RuntimeOverrides } from "../runtime/types.ts";
import type { ProfileConfigAccess } from "./profile-config-service.ts";

/**
 * #153 生产写权切换第一片：配置写入适配器（设计见
 * `.agent-output/auto-20261201/s153-prod-write-adapter-design-20261202.md`）。
 *
 * 两个旧 HTTP 配置写入口共用一处写权判定：
 * - 未接管对象（默认）：原样委托旧 repository，响应与观察事件逐字不变（WA-01）；
 * - 已接管 profile 的 defaults PUT：任何写入前返回稳定 409（Codex DTO 裁决 = 选项 2，AC-153-DEFAULTS-409）；
 * - 已接管 binding PUT：仅当注入 facade 时经 saveBinding 执行 W1/W2；否则稳定 409（WA-04）；
 * - 普通 PUT 永不触发 adopt（WA-05）。
 *
 * 本片不建 config_authority、不 seed 权威行、不占迁移号、不伪造 S4 证据，
 * 不改变 facade 的 activationScope 门禁。生产默认不注入 facade → 与现状等价。
 */

export interface ConfigWriteFacade {
  saveBinding(access: ProfileConfigAccess, input: {
    bindingId: string; expectedRevision: number; content: unknown; mutationId: string;
    advancedStrategy?: "bypassPermissions" | null; requestedWorkdir?: string;
  }): Promise<{ revision: number }>;
}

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
  /** 仅隔离夹具注入；生产缺省。 */
  readonly facade?: ConfigWriteFacade;
  /** 仅隔离夹具注入。 */
  readonly actor?: Actor;
  /** 生成幂等 mutation id；默认不可用，因此已接管 binding PUT 在无注入时稳定 409。 */
  readonly mutationId?: (input: { bindingId: string; revision: number; actorId: string }) => string;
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
    if (tableMissing || transient) return false; // fail-open 为「未接管」，与 repository guard 一致
    throw error;
  }
}

export function createConfigWriteAdapter(options: ConfigWriteAdapterOptions) {
  const { db, repos, repo } = options;

  return {
    async updateDefaults(id: string, expectedRevision: number,
      input: Partial<RuntimeConfig> & Pick<RuntimeConfig, "workdir">): Promise<RuntimeView> {
      // 写权判定在任何校验/读取之前，与 repository F2 guard 顺序一致
      if (await adopted(db, repos, "agent_profiles", "legacy_runtime_id", id)) {
        // Codex DTO 裁决：profile PUT 无绑定上下文，无法安全做 workdir 回显；整次 409，零写入。
        throw new LegacyConfigMigrationRequiredError("该配置已由新服务接管，请通过绑定配置处理工作目录");
      }
      return repo.updateDefaults(id, expectedRevision, input);
    },

    async updateBinding(id: string,
      input: { overrides: RuntimeOverrides; runtimeRevision: number; bindingRevision: number;
        advancedStrategy?: "bypassPermissions" | null }): Promise<RuntimeBindingView> {
      if (!await adopted(db, repos, "group_bindings", "original_legacy_binding_id", id)) {
        return repo.updateBinding(id, input);
      }
      // 已接管 binding：只有隔离夹具注入 facade + actor + mutationId 才走 saveBinding（W1/W2 在 facade 内）
      if (!options.facade || !options.actor || !options.mutationId) {
        throw new LegacyConfigMigrationRequiredError("该绑定配置已由新服务接管，请通过配置服务修改");
      }
      const access: ProfileConfigAccess = { actor: options.actor };
      const saved = await options.facade.saveBinding(access, {
        bindingId: id,
        expectedRevision: input.bindingRevision,
        // content 由注入侧的解析器按 m2-config-values 校验；适配器不自行合成内容语义。
        content: { roleRef: null, profileOverrides: input.overrides },
        mutationId: options.mutationId({ bindingId: id, revision: input.bindingRevision, actorId: options.actor.actorId }),
        advancedStrategy: input.advancedStrategy ?? null,
      });
      if (saved.revision !== input.bindingRevision + 1) {
        throw new LegacyConfigMigrationRequiredError("配置服务保存结果 revision 不匹配");
      }
      // 返回旧视图：写权已切到 facade，视图由调用方重新 GET；此处委托 repo 只读投影。
      const view = await repo.getBinding(id);
      if (!view) throw new LegacyConfigMigrationRequiredError("配置服务保存后旧投影不可用");
      return view;
    },
  };
}
