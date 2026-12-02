import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ownerActor } from "../../src/server/authz/actors.ts";
import { getRepositoryErrorCode, LegacyConfigMigrationRequiredError } from "../../src/server/db/errors.ts";
import { createProfileConfigService } from "../../src/server/identity/profile-config-service.ts";
import { createRuntimeRepository } from "../../src/server/runtime/repository.ts";
import { identityFixture, identitySkip } from "../helpers/identity-fixture.ts";

const access = { actor: ownerActor() };
const profileContent = {
  preferredHost: null as "claude-code" | null,
  model: "model-a", instructions: "prompt-a", defaultRoleRef: null,
  skillSelection: [] as [], toolSelection: [] as [], memorySelection: [] as [],
  maxConcurrentInstances: 1, legacyCompatibility: { tools: ["t1"], permissionMode: "manual" as const },
};

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  return fn(await realpath(await mkdtemp(path.join(tmpdir(), "br-facade-r2-"))));
}

async function legacyFixture(engine: "sqlite" | "postgres", dir: string) {
  const f = await identityFixture(engine);
  const project = await f.repos.projects.create({ name: "接管项目" });
  const group = await f.repos.groups.create({ projectId: project.id, name: "接管群" });
  const runtimes = createRuntimeRepository(f.db);
  const created = await runtimes.create({ name: "接管目标", backend: "claude-code",
    defaults: { workdir: dir, model: "before", tools: null, systemPrompt: "", permissionMode: "auto" },
    bindings: [{ projectId: project.id, groupId: group.id }] });
  const agentId = created.runtime.agentId;
  const member = await f.repos.members.findByAgent(project.id, agentId);
  const legacyBinding = created.bindings[0]!.binding;
  return { ...f, project, group, agentId, member: member!, runtimes, created, legacyBinding };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} F2 已接管 runtime/binding 被三旧写入口写时稳定拒绝`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const service = createProfileConfigService({ db: f.db });
        await service.createProfile(access, { agentId: f.agentId, content: profileContent, mutationId: "m-adopt" });
        await f.db.exec("UPDATE agent_profiles SET legacy_runtime_id = ?, compat_runtime_revision = 1 WHERE agent_id = ?",
          [f.created.runtime.id, f.agentId]);
        // updateDefaults
        await assert.rejects(f.runtimes.updateDefaults(f.created.runtime.id, 1, { workdir: dir, model: "after" }),
          err => getRepositoryErrorCode(err) === "legacy_config_migration_required");
        // addBinding
        await assert.rejects(f.runtimes.addBinding(f.created.runtime.id, { projectId: f.project.id, groupId: f.group.id }),
          err => getRepositoryErrorCode(err) === "legacy_config_migration_required");
        // updateBinding
        await assert.rejects(f.runtimes.updateBinding(f.legacyBinding.id, { runtimeRevision: 1, bindingRevision: 1, overrides: {} }),
          err => getRepositoryErrorCode(err) === "legacy_config_migration_required");
        const view = await f.runtimes.get(f.created.runtime.id);
        assert.equal(view!.runtime.revision, 1, "拒绝后零字段变化");
        assert.equal(view!.runtime.defaults.model, "before");
      } finally { await f.close(); }
    });
  });

  test(`${engine} S3 trusted-maintenance 门禁恒拒绝（S4 未释放）`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "trusted-maintenance", evidence: {} } });
        await assert.rejects(
          facade.saveProfile(access, { agentId: f.agentId, expectedRevision: 1, content: profileContent, mutationId: "m-1" }),
          err => err instanceof LegacyConfigMigrationRequiredError,
        );
      } finally { await f.close(); }
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} I1 adopt 只写 v22 表，前后来源捕获逐字相等`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { readLegacyConfigCapture } = await import("../../src/server/identity/legacy-config-capture.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "isolated-fixture", fixtureId: "i1-test" } });
        const before = await f.db.readSnapshot(s => readLegacyConfigCapture(s));
        const adopted = await facade.adoptProfile(access, { agentId: f.agentId, mutationId: "m-adopt" });
        assert.equal(adopted.revision, 1);
        const after = await f.db.readSnapshot(s => readLegacyConfigCapture(s));
        assert.equal(after.sourceDigest, before.sourceDigest, "I1：adopt 不改任何旧捕获行");
        const legacy = await f.runtimes.get(f.created.runtime.id);
        assert.equal(legacy!.runtime.revision, 1, "旧 runtime revision 不变");
        assert.equal(legacy!.runtime.defaults.model, "before", "旧 defaults 不被覆盖");
      } finally { await f.close(); }
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} F6 adopt 后 saveProfile 同事务投影旧 defaults_json 且经旧校验`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "isolated-fixture", fixtureId: "f6-test" } });
        await facade.adoptProfile(access, { agentId: f.agentId, mutationId: "m-adopt" });
        const saved = await facade.saveProfile(access, { agentId: f.agentId, expectedRevision: 1,
          content: { ...profileContent, model: "model-b", instructions: "prompt-b" }, mutationId: "m-save" });
        assert.equal(saved.revision, 2);
        const legacy = await f.runtimes.get(f.created.runtime.id);
        assert.equal(legacy!.runtime.revision, 2, "旧 revision 与新版本对齐");
        assert.equal(legacy!.runtime.defaults.model, "model-b");
        assert.equal(legacy!.runtime.defaults.systemPrompt, "prompt-b", "instructions → systemPrompt");
        assert.equal(legacy!.runtime.defaults.workdir, dir, "workdir 冻结");
        assert.deepEqual(legacy!.runtime.defaults.tools, ["t1"]);
        assert.equal(legacy!.runtime.defaults.permissionMode, "manual");
      } finally { await f.close(); }
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} A1/A2 binding save 窄透传 advancedStrategy 且双 revision`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "isolated-fixture", fixtureId: "a1-test" } });
        await facade.adoptProfile(access, { agentId: f.agentId, mutationId: "m-adopt-p" });
        const newBindingId = `v2-${f.legacyBinding.id}`;
        await facade.adoptBinding(access, { bindingId: newBindingId, agentId: f.agentId,
          legacyBindingId: f.legacyBinding.id, content: { roleRef: null, profileOverrides: {} }, mutationId: "m-adopt-b" });
        const saved = await facade.saveBinding(access, { bindingId: newBindingId, expectedRevision: 1,
          content: { roleRef: null, profileOverrides: { model: "override-a", instructions: "sys", legacyTools: ["tx"], legacyPermissionMode: "manual" } },
          mutationId: "m-save-b", advancedStrategy: "bypassPermissions" });
        assert.equal(saved.revision, 2);
        const row = await f.db.query<{ advanced_json: string | null; overrides_json: string }>(
          "SELECT advanced_json, overrides_json FROM agent_runtime_bindings WHERE id = ?", [f.legacyBinding.id]);
        const adv = JSON.parse(row[0]!.advanced_json!) as { strategy: string; runtimeRevision: number; bindingRevision: number };
        assert.equal(adv.strategy, "bypassPermissions");
        assert.equal(adv.bindingRevision, 2);
        const ov = JSON.parse(row[0]!.overrides_json) as Record<string, unknown>;
        assert.equal(ov.model, "override-a");
        assert.equal(ov.systemPrompt, "sys");
        assert.deepEqual(ov.tools, ["tx"]);
        assert.equal(ov.permissionMode, "manual");
        assert.equal(ov.instructions, undefined, "不写新键名到旧表");
        // 已接管 binding 仍可普通保存：省略 advancedStrategy → 清除（不再自我投毒）
        const cleared = await facade.saveBinding(access, { bindingId: newBindingId, expectedRevision: 2,
          content: { roleRef: null, profileOverrides: {} }, mutationId: "m-omit" });
        assert.equal(cleared.revision, 3);
        const clearedRow = await f.db.query<{ advanced_json: string | null }>(
          "SELECT advanced_json FROM agent_runtime_bindings WHERE id = ?", [f.legacyBinding.id]);
        assert.equal(clearedRow[0]!.advanced_json, null, "省略 advancedStrategy 清除旧高级选择");
      } finally { await f.close(); }
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} F4 非空老库高 revision 保存不回退旧行 revision`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        // 模拟非空老库：旧 runtime revision 已推进到 7
        await f.db.exec("UPDATE agent_runtimes SET revision = 7 WHERE id = ?", [f.created.runtime.id]);
        const service = createProfileConfigService({ db: f.db });
        await service.createProfile(access, { agentId: f.agentId, content: profileContent, mutationId: "m-adopt" });
        await f.db.exec("UPDATE agent_profiles SET legacy_runtime_id = ?, compat_runtime_revision = 1 WHERE agent_id = ?",
          [f.created.runtime.id, f.agentId]);
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "isolated-fixture", fixtureId: "revision-test" } });
        const saved = await facade.saveProfile(access, { agentId: f.agentId, expectedRevision: 1,
          content: { ...profileContent, model: "model-b" }, mutationId: "m-save" });
        assert.equal(saved.revision, 2, "新权威 revision 独立");
        const legacy = await f.runtimes.get(f.created.runtime.id);
        assert.equal(legacy!.runtime.revision, 8, "旧行 revision 从 7 单调增到 8，不回退到 2");
      } finally { await f.close(); }
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} A2 干净来源省略 advancedStrategy 保持清除`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "isolated-fixture", fixtureId: "a2-clean" } });
        await facade.adoptProfile(access, { agentId: f.agentId, mutationId: "m-adopt-p" });
        const newBindingId = `v2-clean-${f.legacyBinding.id}`;
        await facade.adoptBinding(access, { bindingId: newBindingId, agentId: f.agentId,
          legacyBindingId: f.legacyBinding.id, content: { roleRef: null, profileOverrides: {} }, mutationId: "m-adopt-b" });
        await facade.saveBinding(access, { bindingId: newBindingId, expectedRevision: 1,
          content: { roleRef: null, profileOverrides: { model: "m" } }, mutationId: "m-save" });
        const cleared = await f.db.query<{ advanced_json: string | null }>(
          "SELECT advanced_json FROM agent_runtime_bindings WHERE id = ?", [f.legacyBinding.id]);
        assert.equal(cleared[0]!.advanced_json, null, "省略 advancedStrategy 保持清除");
      } finally { await f.close(); }
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} S2-AC13 receipt 记录来源证据`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "isolated-fixture", fixtureId: "receipt-test" } });
        await facade.adoptProfile(access, { agentId: f.agentId, mutationId: "m-evidence" });
        const receipt = await facade.getReceipt("m-evidence");
        assert.ok(receipt);
        const saved = (receipt!.result as { saved: Record<string, unknown> }).saved;
        assert.match(saved["sourceDigest"] as string, /^[0-9a-f]{64}$/, "receipt 记录来源摘要");
        assert.ok("selectedSnapshotRef" in saved, "receipt 记录选中快照引用");
        assert.ok("rawJsonDigest" in saved, "receipt 记录 raw bytes 摘要");
        assert.ok("advancedValidity" in saved, "receipt 记录高级选择有效性");
        assert.ok("legacyWorkdir" in saved, "receipt 记录冻结工作目录");
      } finally { await f.close(); }
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine} S3 无效 fixtureId 被拒`, { skip: identitySkip(engine) }, async () => {
    await withTmpDir(async dir => {
      const f = await legacyFixture(engine, dir);
      try {
        const { createProfileConfigFacade } = await import("../../src/server/identity/profile-config-facade.ts");
        const { resolveBoardroomEnvironment } = await import("../../src/server/environment.ts");
        const environment = await resolveBoardroomEnvironment({ cwd: f.dir,
          env: { BOARDROOM_HOME: path.join(f.dir, "home"), AGENT_STUDIO_DATA_DIR: f.dir } });
        const facade = createProfileConfigFacade({ db: f.db, repos: f.repos, environment,
          activationScope: { kind: "isolated-fixture", fixtureId: "bad id!!!" } });
        await assert.rejects(
          facade.saveProfile(access, { agentId: f.agentId, expectedRevision: 1, content: profileContent, mutationId: "m-1" }),
          err => err instanceof LegacyConfigMigrationRequiredError,
        );
      } finally { await f.close(); }
    });
  });
}
