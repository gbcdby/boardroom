/**
 * #153 配置接管 facade（完整接管切片，2026-12-02）。
 *
 * 可信事实只来自 inspector / readLegacyConfigCapture 捕获行 / DB 头 / workspace 存储 / FS 只读观察。
 * 不建 config_authority、不切生产写权、不宣称 #153 完成、不释放产物、不关票、不新增迁移。
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DbDriver, DbTransaction } from "../db/driver.ts";
import { getMutationScopeCoordinator, type MutationLockPlan } from "../db/mutation-scope.ts";
import { createRepositories, type RepositorySet } from "../db/repositories.ts";
import {
  LegacyConfigMigrationRequiredError, InvalidArgumentError, NotFoundError, RepositoryError,
  WriteFailedError, getRepositoryErrorCode,
} from "../db/errors.ts";
import { canonicalJson, digestJson } from "../storage/maintenance/canonical.ts";
import {
  readLegacyConfigCapture, sameLegacyConfigCapture, type LegacyConfigCapture,
} from "./legacy-config-capture.ts";
import { createLegacyConfigInspector, selectLegacyConfigSnapshot } from "./legacy-config-inspection.ts";
import type { LegacyConfigInspection, LegacyBindingInspection } from "../../shared/legacy-config.ts";
import type { ResolvedBoardroomEnvironment } from "../environment.ts";
import { inspectWorkspaceRoot } from "../workspace/preflight.ts";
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
  readonly content?: unknown;
}
export interface AdoptBindingInput {
  readonly bindingId: string;
  readonly agentId: string;
  readonly legacyBindingId: string;
  readonly content: unknown;
  readonly mutationId: string;
}

type RuntimeConfigInput = { model: string | null; workdir: string; tools: readonly string[] | null;
  systemPrompt: string; permissionMode: "auto" | "manual" | "workspace-write" };

function profilePlan(runtimeId: string): MutationLockPlan {
  return { projectIds: [], discover: async () => ({ memberIds: [], groupIds: [], runtimeIds: [runtimeId] }) };
}

function projectDefaults(content: ProfileContent, frozenWorkdir: string, backend: RuntimeBackend): RuntimeConfigInput {
  return {
    model: content.model, workdir: frozenWorkdir,
    tools: content.legacyCompatibility?.tools ?? null, systemPrompt: content.instructions,
    permissionMode: content.legacyCompatibility?.permissionMode ?? defaultMode(backend),
  };
}
function defaultMode(backend: RuntimeBackend): "auto" | "manual" | "workspace-write" {
  return backend === "claude-code" ? "auto" : backend === "codex-cli" ? "workspace-write" : "manual";
}
function projectOverrides(content: BindingOrdinaryContent): RuntimeOverrides {
  const po = content.profileOverrides;
  const result: Record<string, unknown> = {};
  if (po.model !== undefined) result.model = po.model;
  if (po.instructions !== undefined) result.systemPrompt = po.instructions;
  if (po.legacyTools !== undefined) result.tools = po.legacyTools;
  if (po.legacyPermissionMode !== undefined) result.permissionMode = po.legacyPermissionMode;
  return result as RuntimeOverrides;
}
function requireBackend(hostType: string): RuntimeBackend {
  if (["claude-code", "codex-cli", "dsh"].includes(hostType)) return hostType as RuntimeBackend;
  throw new LegacyConfigMigrationRequiredError("runtime_backend_unsupported");
}
function as409(error: unknown): never {
  if (error instanceof RepositoryError) throw error;
  throw new LegacyConfigMigrationRequiredError("配置接管来源或映射校验失败");
}

export function createProfileConfigFacade(options: ProfileFacadeOptions) {
  const { db, repos = createRepositories(db), now = () => new Date(), environment, activationScope } = options;
  const inspector = options.inspector ?? createLegacyConfigInspector({ db, repos, now });
  const service = createProfileConfigService({ db, now });
  const mutations = getMutationScopeCoordinator(db);

  /** S3：isolated-fixture 必须绑定真实隔离环境（临时目录中的夹具 home + 夹具 DB 类型），不只查字符串。 */
  function assertActivationAllowed(): void {
    if (activationScope.kind === "trusted-maintenance") {
      throw new LegacyConfigMigrationRequiredError("受信维护激活需要本次 S4 证据，当前未释放");
    }
    const id = activationScope.fixtureId;
    if (!id || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) throw new LegacyConfigMigrationRequiredError("activation_scope_invalid");
    // 隔离夹具的 homeRoot 必须落在系统临时目录（生产 homeRoot 在 ~/.boardroom，不会满足）
    const homeRoot = environment.homeRoot;
    const tmpRoot = realpathTmp(tmpdir());
    if (!homeRoot || !(homeRoot === tmpRoot || homeRoot.startsWith(tmpRoot + path.sep))) {
      throw new LegacyConfigMigrationRequiredError("isolated-fixture 未绑定到隔离夹具环境");
    }
    // 夹具 DB 类型：SQLite 文件库（生产可为 PG）；PG 夹具由外部 CI 显式配置，本切片仅认 SQLite 临时夹具
    if (db.kind !== "sqlite") {
      throw new LegacyConfigMigrationRequiredError("isolated-fixture 仅支持 SQLite 临时夹具");
    }
  }

  function realpathTmp(p: string): string {
    // tmpdir 本身可能是符号链接（macOS /var → /private/var）；规范化比较前缀。
    try { return realpathSync(p); } catch { return p; }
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

  /**
   * inspector fail-closed：身份/配置/快照选择/reasons 任一阻塞即拒绝（S2-AC13）。
   * forSave=true 时允许高级选择存在（普通保存会显式写/清除 advanced，不构成自动生效）。
   */
  function assertAdoptable(report: LegacyConfigInspection, agentId: string, binding?: LegacyBindingInspection, forSave = false): void {
    if (report.code !== null) {
      throw new LegacyConfigMigrationRequiredError(`legacy_source_${report.code}`);
    }
    if (binding) {
      if (!binding.identityValid) throw new LegacyConfigMigrationRequiredError("migration_identity_ambiguous");
      if (!binding.configurationValid) throw new LegacyConfigMigrationRequiredError("legacy_config_invalid");
      const sel = selectLegacyConfigSnapshot(binding);
      if (!sel.snapshot || sel.code !== null) {
        throw new LegacyConfigMigrationRequiredError(`snapshot_${sel.code ?? "unavailable"}`);
      }
      const ignored = forSave
        ? ["workspace_mapping_required", "migration_reconfirmation_required"]
        : ["workspace_mapping_required"];
      const blocking = sel.reasons.filter(r => !ignored.includes(r));
      if (blocking.length > 0) throw new LegacyConfigMigrationRequiredError(`migration_reconfirmation_required:${blocking.join(",")}`);
    } else {
      const source = report.profiles.find(p => p.agentId === agentId);
      if (!source || source.mode === "ambiguous" || source.source === null) {
        throw new LegacyConfigMigrationRequiredError("legacy_profile_source_unavailable");
      }
    }
  }

  /** S2-AC13 receipt 证据：选中快照、raw digest、versions、legacy workdir、WorkspaceRef、advanced validity。 */
  function evidenceFor(report: LegacyConfigInspection, agentId: string, binding?: LegacyBindingInspection,
    workspaceRef?: { projectId: string; workspaceRevision: number }): Record<string, unknown> {
    const sha256 = (raw: string) => createHash("sha256").update(raw).digest("hex");
    const base = workspaceRef === undefined ? {} : { workspaceRef };
    if (binding) {
      const sel = selectLegacyConfigSnapshot(binding);
      const chosen = sel.snapshot ? binding.snapshots.requested ?? binding.snapshots.applied ?? binding.snapshots.effective : null;
      return {
        // legacyConfigDigest 直接复用 inspector 快照合同 digest（snapshotRuntimeConfig(...).digest）
        legacyConfigDigest: sel.snapshot?.digest ?? null,
        selectedSnapshotRef: sel.configSnapshotRef ?? null,
        // raw bytes digest 直接复用 inspector 的 sha256(rawJson)，不重新编码
        rawJsonDigest: chosen?.rawDigest ?? null,
        rawAdvancedJsonDigest: binding.raw.advancedJson === null ? null : sha256(binding.raw.advancedJson),
        versions: sel.snapshot?.versions ?? null,
        legacyWorkdir: chosen?.workdir ?? null,
        advancedValidity: binding.advanced?.validity ?? "not_selected",
        sourceDigest: report.sourceDigest,
        ...base,
      };
    }
    const source = report.profiles.find(p => p.agentId === agentId);
    return {
      legacyConfigDigest: null, selectedSnapshotRef: null, rawJsonDigest: null, rawAdvancedJsonDigest: null,
      versions: null, legacyWorkdir: source?.source?.legacyWorkdir ?? null,
      advancedValidity: "not_selected", sourceDigest: report.sourceDigest,
      ...base,
    };
  }

  /** W1/W2：五条件全成立才回显忽略，任一失败归一稳定 409（含 FS 与 workspace 读取异常）。 */
  async function resolveFrozenWorkdir(tx: DbTransaction, params: {
    frozenWorkdir: string; requestedWorkdir: string | undefined; projectId: string;
    oldOverrides: RuntimeOverrides; newOverrides: RuntimeOverrides;
  }): Promise<string> {
    if (params.requestedWorkdir === undefined) return params.frozenWorkdir;
    try {
      const requested = params.requestedWorkdir;
      if (!requested.startsWith("/") || requested.includes("\0") || requested.length > 4096) {
        throw new LegacyConfigMigrationRequiredError("workdir 声明无效");
      }
      const observed = await inspectWorkspaceRoot(requested, environment);
      if (!observed.canonicalRoot || !observed.physicalResourceKey) {
        throw new LegacyConfigMigrationRequiredError("workdir 身份不可用");
      }
      // 冻结 workdir 必须与请求指向同一物理根（真改根一律拒绝）
      const frozenObserved = await inspectWorkspaceRoot(params.frozenWorkdir, environment);
      if (!frozenObserved.canonicalRoot || !frozenObserved.physicalResourceKey
        || frozenObserved.canonicalRoot !== observed.canonicalRoot
        || frozenObserved.physicalResourceKey !== observed.physicalResourceKey) {
        throw new LegacyConfigMigrationRequiredError("真改根不被允许");
      }
      // 用 tx.query 在事务内读项目 WorkspaceRef head（不依赖 repos.context 的会话绑定）
      const rows = await tx.query<{ workspace_revision: number; canonical_root: string | null; physical_resource_key: string | null }>(
        `SELECT p.workspace_revision, v.canonical_root, v.physical_resource_key
         FROM projects p LEFT JOIN project_workspace_versions v
           ON v.project_id = p.id AND v.workspace_revision = p.workspace_revision WHERE p.id = ?`, [params.projectId]);
      if (rows.length === 0 || rows[0]!.workspace_revision === 0 || !rows[0]!.canonical_root || !rows[0]!.physical_resource_key
        || rows[0]!.canonical_root !== observed.canonicalRoot
        || rows[0]!.physical_resource_key !== observed.physicalResourceKey) {
        throw new LegacyConfigMigrationRequiredError("WorkspaceRef 映射不唯一或不一致");
      }
      const oldKeys = Object.keys(params.oldOverrides).sort().join(",");
      const newKeys = Object.keys(params.newOverrides).sort().join(",");
      if (oldKeys !== newKeys) throw new LegacyConfigMigrationRequiredError("请求引入新的覆盖字段");
      return params.frozenWorkdir;
    } catch (error) {
      as409(error);
    }
  }

  /** DB 派生 WorkspaceRef（per-project head），用于 receipt 证据。 */
  async function workspaceRefOf(tx: DbTransaction, projectId: string): Promise<{ projectId: string; workspaceRevision: number }> {
    const rows = await tx.query<{ workspace_revision: number }>(
      "SELECT workspace_revision FROM projects WHERE id = ?", [projectId]);
    return { projectId, workspaceRevision: Number(rows[0]?.workspace_revision ?? 0) };
  }

  async function legacyRuntime(tx: DbTransaction, runtimeId: string) {
    const rows = await tx.query<{ id: string; agent_id: string; revision: number; defaults_json: string; host_type: string }>(
      `SELECT r.id, r.agent_id, r.revision, r.defaults_json, a.host_type FROM agent_runtimes r
       JOIN agents a ON a.id = r.agent_id WHERE r.id = ?`, [runtimeId]);
    return rows[0] ?? null;
  }

  /** 新权威内容 preferredHost 与 DB 派生 backend 冲突即拒绝（冲突即拒绝）。 */
  function assertPreferredHost(content: unknown, backend: RuntimeBackend): void {
    const preferred = (content as { preferredHost?: unknown })?.preferredHost;
    if (preferred !== undefined && preferred !== null && preferred !== backend) {
      throw new LegacyConfigMigrationRequiredError("preferredHost_backend_conflict");
    }
  }

  /** 事务边界归一底层驱动错误为稳定 RepositoryError。 */
  async function inTransaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T> {
    try { return await db.transaction(fn); }
    catch (error) {
      if (error instanceof RepositoryError) throw error;
      const code = (error as { code?: string })?.code;
      if (getRepositoryErrorCode(error)) throw error;
      if (typeof code === "string" && /^(SQLITE_|[0-9A-Z]{5}$)/.test(code)) {
        throw new WriteFailedError("配置接管底层写入失败，已回滚");
      }
      throw error;
    }
  }

  /** 保存 profile：新权威 + 旧投影同事务，完整捕获比对，receipt 证据。 */
  async function saveProfile(access: ProfileConfigAccess, input: SaveProfileInput): Promise<ProfileVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    const adopted = await db.query<{ legacy_runtime_id: string | null }>(
      "SELECT legacy_runtime_id FROM agent_profiles WHERE agent_id = ?", [input.agentId]);
    if (adopted.length === 0 || adopted[0]!.legacy_runtime_id === null) throw new InvalidArgumentError("profile_not_adopted");
    const runtimeId = adopted[0]!.legacy_runtime_id;
    return inTransaction(async tx => mutations.run(profilePlan(runtimeId), async () => {
      await assertCaptureInside(tx, outside.capture);
      const r = await legacyRuntime(tx, runtimeId);
      if (!r) throw new NotFoundError("legacy_runtime_not_found");
      const backend = requireBackend(r.host_type);
      assertPreferredHost(input.content, backend);
      const frozenWorkdir = (JSON.parse(r.defaults_json) as { workdir: string }).workdir;
      if (input.requestedWorkdir !== undefined) {
        throw new LegacyConfigMigrationRequiredError("profile 保存不支持 workdir 回显，请走绑定配置");
      }
      const saved = await service.saveProfileInTx(tx, access, { agentId: input.agentId,
        expectedRevision: input.expectedRevision, content: input.content, mutationId: input.mutationId,
        evidence: evidenceFor(outside.report, input.agentId) });
      const validated = await validateRuntimeConfig(backend, projectDefaults(saved.content as ProfileContent, frozenWorkdir, backend));
      const legacyRevision = r.revision + 1;
      const changed = await tx.exec(`UPDATE agent_runtimes SET defaults_json = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ?`,
        [canonicalJson(validated), legacyRevision, now().toISOString(), runtimeId, r.revision]);
      if (changed !== 1) throw new InvalidArgumentError("legacy_revision_conflict");
      return saved;
    }));
  }

  /** 保存 binding：DB 派生 scope，inspector fail-closed，advanced 校验，W1/W2，receipt 证据。 */
  async function saveBinding(access: ProfileConfigAccess, input: SaveBindingInput): Promise<BindingVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    return inTransaction(async tx => {
      const head = await tx.query<{ project_id: string; group_id: string; member_id: string; agent_id: string;
        original_legacy_binding_id: string | null }>(
        "SELECT project_id, group_id, member_id, agent_id, original_legacy_binding_id FROM group_bindings WHERE id = ?", [input.bindingId]);
      if (head.length === 0) throw new NotFoundError("binding_not_found");
      const h = head[0]!;
      if (h.original_legacy_binding_id === null) throw new InvalidArgumentError("binding_not_adopted");
      const legacyBindingId = h.original_legacy_binding_id;
      // inspector fail-closed：按 legacy binding id 取报告条目（v22 头 id 不在 inspector 报告中）
      const binding = outside.report.bindings.find(b => b.bindingId === legacyBindingId);
      if (!binding) throw new LegacyConfigMigrationRequiredError("legacy_binding_not_in_inspection");
      assertAdoptable(outside.report, h.agent_id, binding, true);
      const lbHead = await tx.query<{ runtime_id: string }>(
        "SELECT runtime_id FROM agent_runtime_bindings WHERE id = ?", [legacyBindingId]);
      if (lbHead.length === 0) throw new NotFoundError("legacy_binding_not_found");
      const runtimeId = lbHead[0]!.runtime_id;
      const plan: MutationLockPlan = { projectIds: [h.project_id], discover: async () => ({
        memberIds: [h.member_id], groupIds: [h.group_id], runtimeIds: [runtimeId],
      }) };
      return mutations.run(plan, async () => {
        await assertCaptureInside(tx, outside.capture);
        const lb = await tx.query<{ runtime_id: string; revision: number; overrides_json: string }>(
          "SELECT runtime_id, revision, overrides_json FROM agent_runtime_bindings WHERE id = ?", [legacyBindingId]);
        if (lb.length === 0) throw new NotFoundError("legacy_binding_not_found");
        const r = await legacyRuntime(tx, runtimeId);
        if (!r || r.agent_id !== h.agent_id) throw new InvalidArgumentError("binding_scope_mismatch");
        const backend = requireBackend(r.host_type);
        assertPreferredHost(input.content, backend);
        const saved = await service.saveBindingInTx(tx, access, { bindingId: input.bindingId,
          expectedRevision: input.expectedRevision, content: input.content, mutationId: input.mutationId,
          evidence: evidenceFor(outside.report, h.agent_id, binding, await workspaceRefOf(tx, h.project_id)) });
        const validated = await validateRuntimeOverrides(backend, projectOverrides(saved.content as BindingOrdinaryContent));
        const frozenWorkdir = (JSON.parse(r.defaults_json) as { workdir: string }).workdir;
        await resolveFrozenWorkdir(tx, { frozenWorkdir, requestedWorkdir: input.requestedWorkdir,
          projectId: h.project_id, oldOverrides: JSON.parse(lb[0]!.overrides_json) as RuntimeOverrides, newOverrides: validated });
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

  /** I1：adopt 只写 v22 表；进 mutations.run 锁；inspector 证据 fail-closed。 */
  async function adoptProfile(access: ProfileConfigAccess, input: AdoptProfileInput): Promise<ProfileVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    assertAdoptable(outside.report, input.agentId);
    const source = outside.report.profiles.find(p => p.agentId === input.agentId)!;
    return inTransaction(async tx => {
      const runtimeId = source.source!.runtimeId;
      return mutations.run(profilePlan(runtimeId), async () => {
        await assertCaptureInside(tx, outside.capture);
        const legacy = source.source!.nonDirectoryDefaults;
        const content: ProfileContent = {
          preferredHost: source.source!.backend, model: legacy.model, instructions: legacy.systemPrompt ?? "",
          defaultRoleRef: null, skillSelection: [], toolSelection: [], memorySelection: [], maxConcurrentInstances: 1,
          legacyCompatibility: { tools: legacy.tools ?? null,
            permissionMode: legacy.permissionMode === "auto" || legacy.permissionMode === "manual" || legacy.permissionMode === "workspace-write" ? legacy.permissionMode : "auto" },
        };
        const created = await service.createProfileInTx(tx, access, { agentId: input.agentId, content,
          mutationId: input.mutationId, evidence: evidenceFor(outside.report, input.agentId) });
        const changed = await tx.exec("UPDATE agent_profiles SET legacy_runtime_id = ?, compat_runtime_revision = ? WHERE agent_id = ?",
          [runtimeId, created.revision, input.agentId]);
        if (changed !== 1) throw new NotFoundError("profile_not_found");
        return created;
      });
    });
  }

  async function adoptBinding(access: ProfileConfigAccess, input: AdoptBindingInput): Promise<BindingVersionView> {
    assertActivationAllowed();
    const outside = await captureOutside();
    const binding = outside.report.bindings.find(b => b.bindingId === input.legacyBindingId);
    if (!binding) throw new LegacyConfigMigrationRequiredError("legacy_binding_not_in_inspection");
    assertAdoptable(outside.report, input.agentId, binding);
    return inTransaction(async tx => {
      const lb = await tx.query<{ project_id: string; group_id: string; member_id: string; agent_id: string; runtime_id: string }>(
        `SELECT b.project_id, b.group_id, b.member_id, r.agent_id, b.runtime_id FROM agent_runtime_bindings b
         JOIN agent_runtimes r ON r.id = b.runtime_id WHERE b.id = ?`, [input.legacyBindingId]);
      if (lb.length === 0 || lb[0]!.agent_id !== input.agentId) throw new InvalidArgumentError("legacy_binding_scope_mismatch");
      const plan: MutationLockPlan = { projectIds: [lb[0]!.project_id], discover: async () => ({
        memberIds: [lb[0]!.member_id], groupIds: [lb[0]!.group_id], runtimeIds: [lb[0]!.runtime_id],
      }) };
      return mutations.run(plan, async () => {
        await assertCaptureInside(tx, outside.capture);
        const created = await service.createBindingInTx(tx, access, { bindingId: input.bindingId, agentId: input.agentId,
          projectId: lb[0]!.project_id, groupId: lb[0]!.group_id, memberId: lb[0]!.member_id,
          content: input.content, mutationId: input.mutationId,
          evidence: evidenceFor(outside.report, input.agentId, binding, await workspaceRefOf(tx, lb[0]!.project_id)) });
        const changed = await tx.exec("UPDATE group_bindings SET original_legacy_binding_id = ? WHERE id = ?",
          [input.legacyBindingId, input.bindingId]);
        if (changed !== 1) throw new NotFoundError("binding_not_found");
        return created;
      });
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
