/**
 * #153 配置接管 facade（r2 有界切片，2026-12-02）。
 *
 * 可信事实只来自 inspector / readLegacyConfigCapture 捕获行 / DB 头 / workspace 存储 / FS 只读观察。
 * 不建 config_authority、不切生产写权、不宣称 #153 完成、不释放产物、不关票、不新增迁移。
 */
import type { DbDriver, DbTransaction } from "../db/driver.ts";
import { getMutationScopeCoordinator, type MutationLockPlan } from "../db/mutation-scope.ts";
import { createRepositories, type RepositorySet } from "../db/repositories.ts";
import { LegacyConfigMigrationRequiredError, InvalidArgumentError, NotFoundError } from "../db/errors.ts";
import { canonicalJson } from "../storage/maintenance/canonical.ts";
import {
  readLegacyConfigCapture, sameLegacyConfigCapture, type LegacyConfigCapture,
} from "./legacy-config-capture.ts";
import { createLegacyConfigInspector, selectLegacyConfigSnapshot } from "./legacy-config-inspection.ts";
import type { LegacyConfigInspection } from "../../shared/legacy-config.ts";
import type { ResolvedBoardroomEnvironment } from "../environment.ts";
import { inspectWorkspaceRoot } from "../workspace/preflight.ts";
import { createWorkspaceRepository } from "../workspace/repository.ts";
import {
  validateRuntimeConfig, validateRuntimeOverrides, validateAdvancedStrategy,
} from "../runtime/config.ts";
import type { RuntimeBackend, RuntimeOverrides, RuntimeAdvancedStrategy } from "../runtime/types.ts";
import {
  createProfileConfigService, type ProfileConfigAccess, type ProfileVersionView, type BindingVersionView,
} from "./profile-config-service.ts";
import type { ProfileContent, BindingOrdinaryContent } from "./m2-config-values.ts";

/** S3 激活门禁：仅隔离夹具可用；trusted-maintenance 需本次 S4 证据，当前未释放故恒拒绝。 */
export type ActivationScope =
  | { readonly kind: "isolated-fixture"; readonly fixtureId: string }
  | { readonly kind: "trusted-maintenance"; readonly evidence: unknown };

export interface ProfileFacadeOptions {
  readonly db: DbDriver;
  readonly repos?: RepositorySet;
  readonly now?: () => Date;
  readonly environment: ResolvedBoardroomEnvironment;
  /** 必填，S3 代码级门禁；不得由调用方布尔值替代。 */
  readonly activationScope: ActivationScope;
  readonly inspector?: ReturnType<typeof createLegacyConfigInspector>;
}

/** 调用方只能提供普通内容、CAS revision、mutationId、advanced 显式值与 workdir 请求值。 */
export interface SaveProfileInput {
  readonly agentId: string;
  readonly expectedRevision: number;
  readonly content: unknown;
  readonly mutationId: string;
  readonly requestedWorkdir?: string;
}
export interface SaveBindingInput {
  readonly bindingId: string;
  readonly expectedRevision: number;
  readonly content: unknown;
  readonly mutationId: string;
  readonly advancedStrategy?: "bypassPermissions" | null;
  readonly requestedWorkdir?: string;
}
export interface AdoptProfileInput {
  readonly agentId: string;
  readonly mutationId: string;
  /** 可选；r2 实际从 inspector 冻结来源构造普通内容，不接受调用方声明覆盖。 */
  readonly content?: unknown;
}
export interface AdoptBindingInput {
  readonly bindingId: string;
  readonly agentId: string;
  readonly legacyBindingId: string;
  readonly content: unknown;
  readonly mutationId: string;
}

function profilePlan(runtimeId: string): MutationLockPlan {
  return { projectIds: [], discover: async () => ({ memberIds: [], groupIds: [], runtimeIds: [runtimeId] }) };
}

/** 旧 defaults_json 键名 adapter（新权威普通字段 → 旧 RuntimeConfig 字段）。 */
function projectDefaults(content: ProfileContent, frozenWorkdir: string, backend: RuntimeBackend): RuntimeConfigInput {
  return {
    model: content.model,
    workdir: frozenWorkdir,
    tools: content.legacyCompatibility?.tools ?? null,
    systemPrompt: content.instructions,
    permissionMode: content.legacyCompatibility?.permissionMode ?? (backend === "claude-code" ? "auto" : backend === "codex-cli" ? "workspace-write" : "manual"),
  };
}
type RuntimeConfigInput = { model: string | null; workdir: string; tools: readonly string[] | null;
  systemPrompt: string; permissionMode: "auto" | "manual" | "workspace-write" };

/** 旧 overrides_json 键名 adapter，过滤新权威空选择。 */
function projectOverrides(content: BindingOrdinaryContent): RuntimeOverrides {
  const po = content.profileOverrides;
  const result: Record<string, unknown> = {};
  if (po.model !== undefined) result.model = po.model;
  if (po.instructions !== undefined) result.systemPrompt = po.instructions;
  if (po.legacyTools !== undefined) result.tools = po.legacyTools;
  if (po.legacyPermissionMode !== undefined) result.permissionMode = po.legacyPermissionMode;
  return result as RuntimeOverrides;
}

export function createProfileConfigFacade(options: ProfileFacadeOptions) {
  const { db, repos = createRepositories(db), now = () => new Date(), environment, activationScope } = options;
  const inspector = options.inspector ?? createLegacyConfigInspector({ db, repos, now });
  const service = createProfileConfigService({ db, now });
  const mutations = getMutationScopeCoordinator(db);
  const workspaces = createWorkspaceRepository(repos);

  /** S3：门禁在每次写前校验，trusted-maintenance 当前恒拒绝（S4 产物未释放）。 */
  function assertActivationAllowed(): void {
    if (activationScope.kind === "isolated-fixture") {
      if (!activationScope.fixtureId) throw new InvalidArgumentError("activation_scope_invalid");
      return;
    }
    throw new LegacyConfigMigrationRequiredError("受信维护激活需要本次 S4 证据，当前未释放");
  }

  /** 事务外：inspector 报告 + 完整捕获，两者 digest 必须相等。 */
  async function captureOutside(): Promise<{ report: LegacyConfigInspection; capture: LegacyConfigCapture }> {
    const report = await inspector.preflight();
    const capture = await db.readSnapshot(s => readLegacyConfigCapture(s));
    if (report.sourceDigest !== capture.sourceDigest) {
      throw new LegacyConfigMigrationRequiredError("来源摘要在捕获期间发生变化");
    }
    return { report, capture };
  }

  /** 事务内（锁后、业务写前）：同函数重捕获并全量比对。 */
  async function assertCaptureInside(tx: DbTransaction, outside: LegacyConfigCapture): Promise<void> {
    const inside = await readLegacyConfigCapture(tx);
    if (!sameLegacyConfigCapture(outside, inside)) {
      throw new LegacyConfigMigrationRequiredError("来源在事务内发生变化，整笔拒绝");
    }
  }

  /** W1/W2：请求 workdir 仅在五条件全成立时作为回显忽略，否则稳定 409。 */
  async function resolveFrozenWorkdir(tx: DbTransaction, params: {
    frozenWorkdir: string; requestedWorkdir: string | undefined; projectId: string;
    backend: RuntimeBackend; oldOverrides: RuntimeOverrides; newOverrides: RuntimeOverrides;
  }): Promise<string> {
    if (params.requestedWorkdir === undefined) return params.frozenWorkdir;
    const requested = params.requestedWorkdir;
    if (!requested.startsWith("/") || requested.includes("\0") || requested.length > 4096) {
      throw new LegacyConfigMigrationRequiredError("workdir 声明无效");
    }
    let observed;
    try { observed = await inspectWorkspaceRoot(requested, environment); }
    catch { throw new LegacyConfigMigrationRequiredError("workdir 预检失败"); }
    if (!observed.canonicalRoot || !observed.physicalResourceKey) {
      throw new LegacyConfigMigrationRequiredError("workdir 身份不可用");
    }
    // 绑定 projectId 下读 WorkspaceRef（per-project head）
    const state = await workspaces.get(params.projectId);
    if (state.workspaceRevision === 0 || state.workspace === null || state.workspaceRef === null
      || state.workspace.canonicalRoot !== observed.canonicalRoot
      || state.workspace.physicalResourceKey !== observed.physicalResourceKey) {
      throw new LegacyConfigMigrationRequiredError("WorkspaceRef 映射不唯一或不一致");
    }
    // 冻结 workdir 必须指向同一物理根
    const frozenObserved = await inspectWorkspaceRoot(params.frozenWorkdir, environment);
    if (frozenObserved.canonicalRoot !== observed.canonicalRoot
      || frozenObserved.physicalResourceKey !== observed.physicalResourceKey) {
      throw new LegacyConfigMigrationRequiredError("真改根不被允许");
    }
    // 请求不引入新的 override 字段
    const oldKeys = Object.keys(params.oldOverrides).sort().join(",");
    const newKeys = Object.keys(params.newOverrides).sort().join(",");
    if (oldKeys !== newKeys) throw new LegacyConfigMigrationRequiredError("请求引入新的覆盖字段");
    return params.frozenWorkdir; // 回显忽略，仍写冻结 workdir
  }

  /** DB 派生：runtime 行（backend / revision / defaults）。 */
  async function legacyRuntime(tx: DbTransaction, runtimeId: string) {
    const rows = await tx.query<{ id: string; agent_id: string; revision: number; defaults_json: string; host_type: string }>(
      `SELECT r.id, r.agent_id, r.revision, r.defaults_json, a.host_type FROM agent_runtimes r
       JOIN agents a ON a.id = r.agent_id WHERE r.id = ?`, [runtimeId]);
    return rows[0] ?? null;
  }

  function requireBackend(hostType: string): RuntimeBackend {
    if (["claude-code", "codex-cli", "dsh"].includes(hostType)) return hostType as RuntimeBackend;
    throw new InvalidArgumentError("runtime_backend_unsupported");
  }

  /** 保存：新权威 + 旧投影同事务，完整捕获比对（F1/F4/F5/F6/A1-A3/W1-W2）。 */
  async function saveProfile(access: ProfileConfigAccess, input: SaveProfileInput): Promise<ProfileVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    // 事务外先定位 legacy runtime（由 profile 头派生）
    const adopted = await db.query<{ legacy_runtime_id: string | null }>(
      "SELECT legacy_runtime_id FROM agent_profiles WHERE agent_id = ?", [input.agentId]);
    if (adopted.length === 0 || adopted[0]!.legacy_runtime_id === null) throw new InvalidArgumentError("profile_not_adopted");
    const runtimeId = adopted[0]!.legacy_runtime_id;
    return db.transaction(async tx => {
      return mutations.run(profilePlan(runtimeId), async () => {
        await assertCaptureInside(tx, outside.capture);
        const r = await legacyRuntime(tx, runtimeId);
        if (!r) throw new NotFoundError("legacy_runtime_not_found");
        const backend = requireBackend(r.host_type);
        const frozenWorkdir = (JSON.parse(r.defaults_json) as { workdir: string }).workdir;
        // InTx 写新权威
        const saved = await service.saveProfileInTx(tx, access, { agentId: input.agentId,
          expectedRevision: input.expectedRevision, content: input.content, mutationId: input.mutationId });
        // 投影 + 旧校验
        const raw = projectDefaults(saved.content as ProfileContent, frozenWorkdir, backend);
        const validated = await validateRuntimeConfig(backend, raw);
        // profile 是 agent 级、无单一 projectId，无法做 WorkspaceRef 映射校验；
        // workdir 回显（W1/W2）只在 binding save 支持，profile 携带该请求即稳定拒绝。
        if (input.requestedWorkdir !== undefined) {
          throw new LegacyConfigMigrationRequiredError("profile 保存不支持 workdir 回显，请走绑定配置");
        }
        // 旧行 revision 独立单调递增（不复用新权威 revision，避免非空老库 CAS 令牌回退）。
        const legacyRevision = r.revision + 1;
        const changed = await tx.exec(`UPDATE agent_runtimes SET defaults_json = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ?`,
          [canonicalJson(validated), legacyRevision, now().toISOString(), runtimeId, r.revision]);
        if (changed !== 1) throw new InvalidArgumentError("legacy_revision_conflict");
        return saved;
      });
    });
  }

  /** binding save：scope 从 DB 头派生，advanced 校验，锁内双 revision，W1/W2。 */
  async function saveBinding(access: ProfileConfigAccess, input: SaveBindingInput): Promise<BindingVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    return db.transaction(async tx => {
      // DB 头派生 scope
      const head = await tx.query<{ project_id: string; group_id: string; member_id: string; agent_id: string;
        original_legacy_binding_id: string | null }>(
        "SELECT project_id, group_id, member_id, agent_id, original_legacy_binding_id FROM group_bindings WHERE id = ?", [input.bindingId]);
      if (head.length === 0) throw new NotFoundError("binding_not_found");
      const h = head[0]!;
      if (h.original_legacy_binding_id === null) throw new InvalidArgumentError("binding_not_adopted");
      const legacyBindingId = h.original_legacy_binding_id;
      // 从 legacy binding 行派生 runtimeId，锁计划与旧 writer 等价（含 runtimeIds）。
      const lbHead = await db.query<{ runtime_id: string }>(
        "SELECT runtime_id FROM agent_runtime_bindings WHERE id = ?", [legacyBindingId]);
      if (lbHead.length === 0) throw new NotFoundError("legacy_binding_not_found");
      const runtimeId = lbHead[0]!.runtime_id;
      const plan: MutationLockPlan = { projectIds: [h.project_id], discover: async () => ({
        memberIds: [h.member_id], groupIds: [h.group_id], runtimeIds: [runtimeId],
      }) };
      return mutations.run(plan, async () => {
        await assertCaptureInside(tx, outside.capture);
        const lb = await tx.query<{ runtime_id: string; revision: number; overrides_json: string; advanced_json: string | null }>(
          "SELECT runtime_id, revision, overrides_json, advanced_json FROM agent_runtime_bindings WHERE id = ?", [legacyBindingId]);
        if (lb.length === 0) throw new NotFoundError("legacy_binding_not_found");
        const r = await legacyRuntime(tx, runtimeId);
        if (!r || r.agent_id !== h.agent_id) throw new InvalidArgumentError("binding_scope_mismatch");
        const backend = requireBackend(r.host_type);
        const saved = await service.saveBindingInTx(tx, access, { bindingId: input.bindingId,
          expectedRevision: input.expectedRevision, content: input.content, mutationId: input.mutationId });
        const rawOverrides = projectOverrides(saved.content as BindingOrdinaryContent);
        const validated = await validateRuntimeOverrides(backend, rawOverrides);
        const frozenWorkdir = (JSON.parse(r.defaults_json) as { workdir: string }).workdir;
        await resolveFrozenWorkdir(tx, { frozenWorkdir, requestedWorkdir: input.requestedWorkdir,
          projectId: h.project_id, backend, oldOverrides: JSON.parse(lb[0]!.overrides_json) as RuntimeOverrides, newOverrides: validated });
        const legacyBindingRevision = lb[0]!.revision + 1;
        const changed = await tx.exec("UPDATE agent_runtime_bindings SET overrides_json = ?, revision = ? WHERE id = ? AND revision = ?",
          [canonicalJson(validated), legacyBindingRevision, legacyBindingId, lb[0]!.revision]);
        if (changed !== 1) throw new InvalidArgumentError("legacy_revision_conflict");
        const strategy = validateAdvancedStrategy(backend, input.advancedStrategy ?? null) as RuntimeAdvancedStrategy | null;
        const advanced = strategy === null ? null : canonicalJson({
          strategy, runtimeRevision: r.revision, bindingRevision: legacyBindingRevision,
        });
        await tx.exec("UPDATE agent_runtime_bindings SET advanced_json = ?, updated_at = ? WHERE id = ?",
          [advanced, now().toISOString(), legacyBindingId]);
        return saved;
      });
    });
  }

  /** I1：adopt 只写 v22 表，绝不修改旧捕获表、不推进 legacy revision。 */
  async function adoptProfile(access: ProfileConfigAccess, input: AdoptProfileInput): Promise<ProfileVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    return db.transaction(async tx => {
      await assertCaptureInside(tx, outside.capture);
      const source = outside.report.profiles.find(p => p.agentId === input.agentId);
      if (!source || source.source === null) throw new InvalidArgumentError("legacy_profile_source_unavailable");
      if (source.mode === "ambiguous") throw new InvalidArgumentError("migration_identity_ambiguous");
      // 用 inspector 冻结来源构造 ProfileContent（普通字段），workdir 不进入普通内容
      const legacy = source.source.nonDirectoryDefaults;
      const content: ProfileContent = {
        preferredHost: source.source.backend, model: legacy.model, instructions: legacy.systemPrompt ?? "",
        defaultRoleRef: null, skillSelection: [], toolSelection: [], memorySelection: [],
        maxConcurrentInstances: 1, legacyCompatibility: { tools: legacy.tools ?? null,
          permissionMode: legacy.permissionMode === "auto" || legacy.permissionMode === "manual" || legacy.permissionMode === "workspace-write" ? legacy.permissionMode : "auto" },
      };
      const created = await service.createProfileInTx(tx, access, { agentId: input.agentId, content, mutationId: input.mutationId });
      // compat 链接写在 v22 头表（不属 I1 禁止的 10 组旧表）
      const changed = await tx.exec("UPDATE agent_profiles SET legacy_runtime_id = ?, compat_runtime_revision = ? WHERE agent_id = ?",
        [source.source.runtimeId, created.revision, input.agentId]);
      if (changed !== 1) throw new NotFoundError("profile_not_found");
      return created;
    });
  }

  /** I1：adopt binding 只写 v22 头/版本 + compat 标记，不碰旧表。 */
  async function adoptBinding(access: ProfileConfigAccess, input: AdoptBindingInput): Promise<BindingVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    return db.transaction(async tx => {
      await assertCaptureInside(tx, outside.capture);
      const lb = await tx.query<{ agent_id: string; project_id: string; group_id: string; member_id: string }>(
        `SELECT r.agent_id, b.project_id, b.group_id, b.member_id FROM agent_runtime_bindings b
         JOIN agent_runtimes r ON r.id = b.runtime_id WHERE b.id = ?`, [input.legacyBindingId]);
      if (lb.length === 0 || lb[0]!.agent_id !== input.agentId) throw new InvalidArgumentError("legacy_binding_scope_mismatch");
      const created = await service.createBindingInTx(tx, access, { bindingId: input.bindingId, agentId: input.agentId,
        projectId: lb[0]!.project_id, groupId: lb[0]!.group_id, memberId: lb[0]!.member_id,
        content: input.content, mutationId: input.mutationId });
      await tx.exec("UPDATE group_bindings SET original_legacy_binding_id = ? WHERE id = ?", [input.legacyBindingId, input.bindingId]);
      return created;
    });
  }

  return {
    adoptProfile, adoptBinding, saveProfile, saveBinding,
    getProfile: service.getProfile, getProfileVersion: service.getProfileVersion,
    getBinding: service.getBinding, getBindingVersion: service.getBindingVersion,
    listProfileVersions: service.listProfileVersions, listBindingVersions: service.listBindingVersions,
    listCompatMappings: service.listCompatMappings, getReceipt: service.getReceipt, getAudit: service.getAudit,
  };
}
