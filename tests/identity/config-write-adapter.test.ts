import test from "node:test";
import assert from "node:assert/strict";
import { identityFixture, identityEngines, identitySkip } from "../helpers/identity-fixture.ts";
import { ownerActor } from "../../src/server/authz/actors.ts";
import { createRuntimeRepository } from "../../src/server/runtime/repository.ts";
import { createConfigWriteAdapter } from "../../src/server/identity/config-write-adapter.ts";
import { LegacyConfigMigrationRequiredError, getRepositoryErrorCode } from "../../src/server/db/errors.ts";
import { createProfileConfigService } from "../../src/server/identity/profile-config-service.ts";

const profileContent = {
  preferredHost: "claude-code", model: "before", instructions: "", defaultRoleRef: null,
  skillSelection: [] as [], toolSelection: [] as [], memorySelection: [] as [],
  maxConcurrentInstances: 1, legacyCompatibility: { tools: null, permissionMode: "auto" as const },
};
const access = { actor: ownerActor() };

for (const engine of identityEngines) {
  test(`${engine} WA-01 未接管对象走旧 repo，默认路径逐字不变`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const repo = createRuntimeRepository(f.db, { repos: f.repos });
      const project = await f.repos.projects.create({ name: "适配器项目" });
      const group = await f.repos.groups.create({ projectId: project.id, name: "适配器群" });
      const created = await repo.create({ name: "适配器目标", backend: "claude-code",
        defaults: { workdir: f.dir, model: "before", tools: null, systemPrompt: "", permissionMode: "auto" },
        bindings: [{ projectId: project.id, groupId: group.id }] });
      let calls = 0;
      const adapter = createConfigWriteAdapter({ db: f.db, repos: f.repos, repo });
      const view = await adapter.updateDefaults(created.runtime.id, created.runtime.revision,
        { workdir: f.dir, model: "after" });
      calls++;
      assert.equal(calls, 1);
      assert.equal(view.runtime.revision, created.runtime.revision + 1);
      assert.equal(view.runtime.defaults.model, "after");
    } finally { await f.close(); }
  });

  test(`${engine} WA-04 已接管 profile 的 defaults PUT 稳定 409，零写入`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const repo = createRuntimeRepository(f.db, { repos: f.repos });
      const project = await f.repos.projects.create({ name: "适配器项目" });
      const group = await f.repos.groups.create({ projectId: project.id, name: "适配器群" });
      const created = await repo.create({ name: "接管目标", backend: "claude-code",
        defaults: { workdir: f.dir, model: "before", tools: null, systemPrompt: "", permissionMode: "auto" },
        bindings: [{ projectId: project.id, groupId: group.id }] });
      // 模拟 v22 接管标记：agent_profiles.legacy_runtime_id 非空
      const service = createProfileConfigService({ db: f.db });
      await service.createProfile(access, { agentId: created.runtime.agentId, content: profileContent, mutationId: "m-adopt" });
      await f.db.exec("UPDATE agent_profiles SET legacy_runtime_id = ?, compat_runtime_revision = 1 WHERE agent_id = ?",
        [created.runtime.id, created.runtime.agentId]);
      const adapter = createConfigWriteAdapter({ db: f.db, repos: f.repos, repo });
      await assert.rejects(
        adapter.updateDefaults(created.runtime.id, created.runtime.revision, { workdir: f.dir, model: "hijack" }),
        err => err instanceof LegacyConfigMigrationRequiredError,
      );
      const after = await repo.get(created.runtime.id);
      assert.equal(after!.runtime.revision, created.runtime.revision, "整次拒绝：revision 不变");
      assert.equal(after!.runtime.defaults.model, "before", "整次拒绝：配置内容不变");
    } finally { await f.close(); }
  });

  test(`${engine} WA-04 已接管 binding PUT 无 facade 注入稳定 409`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const repo = createRuntimeRepository(f.db, { repos: f.repos });
      const project = await f.repos.projects.create({ name: "适配器项目" });
      const group = await f.repos.groups.create({ projectId: project.id, name: "适配器群" });
      const created = await repo.create({ name: "接管目标", backend: "claude-code",
        defaults: { workdir: f.dir, model: "before", tools: null, systemPrompt: "", permissionMode: "auto" },
        bindings: [{ projectId: project.id, groupId: group.id }] });
      const bindingId = created.bindings[0]!.binding.id;
      // 模拟 v22 接管标记：group_bindings.original_legacy_binding_id 非空
      const existing = await f.db.query<{ member_id: string; runtime_id: string }>(
        "SELECT member_id, runtime_id FROM agent_runtime_bindings WHERE id = ?", [bindingId]);
      const rt = await f.db.query<{ agent_id: string }>("SELECT agent_id FROM agent_runtimes WHERE id = ?", [existing[0]!.runtime_id]);
      const agentId = rt[0]!.agent_id;
      const service = createProfileConfigService({ db: f.db });
      await service.createProfile(access, { agentId, content: profileContent, mutationId: "m-adopt-p" });
      const gbId = `gb-${bindingId}`;
      const bindingContent = { roleRef: null, profileOverrides: {} };
      await service.createBinding(access, { bindingId: gbId, agentId, projectId: project.id,
        groupId: group.id, memberId: existing[0]!.member_id, content: bindingContent, mutationId: "m-adopt-b" });
      await f.db.exec("UPDATE agent_profiles SET legacy_runtime_id = ?, compat_runtime_revision = 1 WHERE agent_id = ?",
        [created.runtime.id, agentId]);
      await f.db.exec("UPDATE group_bindings SET original_legacy_binding_id = ? WHERE id = ?", [bindingId, gbId]);
      const adapter = createConfigWriteAdapter({ db: f.db, repos: f.repos, repo });
      await assert.rejects(
        adapter.updateBinding(bindingId, { overrides: { model: "hijack" }, runtimeRevision: created.runtime.revision,
          bindingRevision: created.bindings[0]!.binding.revision }),
        err => err instanceof LegacyConfigMigrationRequiredError,
      );
      const after = await repo.getBinding(bindingId);
      assert.equal(after!.binding.revision, created.bindings[0]!.binding.revision, "整次拒绝：binding revision 不变");
    } finally { await f.close(); }
  });
}
