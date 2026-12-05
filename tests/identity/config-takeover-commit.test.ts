import test from "node:test";
import assert from "node:assert/strict";
import { identityFixture, identityEngines, identitySkip } from "../helpers/identity-fixture.ts";
import { createRuntimeRepository } from "../../src/server/runtime/repository.ts";
import { createCommitAService, type CommitAInput } from "../../src/server/identity/config-takeover-commit.ts";
import { validateAuthorityRows } from "../../src/server/identity/config-authority-values.ts";
import { createHash } from "node:crypto";
import { LegacyConfigMigrationRequiredError } from "../../src/server/db/errors.ts";
import { canonicalJson } from "../../src/server/storage/maintenance/canonical.ts";

const hash = (v: string) => createHash("sha256").update(v).digest("hex");

function makeInput(agentId: string, legacyRuntimeId: string, legacyBindingId: string, binding?: {
  bindingId: string; projectId: string; groupId: string; memberId: string;
}): CommitAInput {
  const physicalSourceRef = { artifactId: "physical-1", digest: "1".repeat(64) };
  const snapshotReceiptRef = { artifactId: "snapshot-1", digest: "2".repeat(64) };
  const body = {
    requestId: "req-1", physicalSourceRef, snapshotReceiptRef,
    captureRef: { captureId: "cap-1", sourceDigest: "5".repeat(64), artifactDigest: "6".repeat(64) },
    schemaBeforeDigest: "7".repeat(64), schemaAfterDigest: "8".repeat(64),
    guardTransition: { protocolBefore: 1, protocolAfter: 2, guardBeforeDigest: "9".repeat(64),
      guardAfterDigest: "a".repeat(64), schemaBeforeDigest: "7".repeat(64), schemaAfterDigest: "8".repeat(64),
      writerFormat: "s2-profile-config/v1", writerFormatDigest: "b".repeat(64),
      registeredUpgrade: { artifactId: "upgrade-1", digest: "c".repeat(64) } },
    allowedDeltaManifest: { artifactId: "delta-1", digest: "d".repeat(64) },
    targetRowsDigest: "e".repeat(64),
    sourceToTargetManifest: { artifactId: "mapping-1", digest: "f".repeat(64) },
    committedAuthority: "profile",
  };
  const planId = "plan-1", planDigest = "4".repeat(64), activationId = "act-1";
  const fullBody = { ...body, planRef: { planId, digest: planDigest } };
  return {
    activationId, requestId: "req-1", planId, planDigest,
    physicalSourceRef, snapshotReceiptRef,
    capture: { captureId: "cap-1", sourceDigest: "5".repeat(64), artifactDigest: "6".repeat(64), captureJson: "{}" },
    receiptBody: body, payloadDigest: hash(canonicalJson(fullBody)),
    profiles: [{ agentId, legacyRuntimeId, content: { preferredHost: "claude-code", model: "m", instructions: "", defaultRoleRef: null,
      skillSelection: [], toolSelection: [], memorySelection: [], maxConcurrentInstances: 1, legacyCompatibility: { tools: null, permissionMode: "auto" } } }],
    bindings: binding ? [{
      bindingId: binding.bindingId, agentId, projectId: binding.projectId, groupId: binding.groupId,
      memberId: binding.memberId, originalLegacyBindingId: legacyBindingId, content: { roleRef: null, profileOverrides: {} },
    }] : [],
  };
}

async function legacyFixture(f: Awaited<ReturnType<typeof identityFixture>>) {
  const runtimes = createRuntimeRepository(f.db, { repos: f.repos });
  const project = await f.repos.projects.create({ name: "接管项目" });
  const group = await f.repos.groups.create({ projectId: project.id, name: "接管群" });
  const created = await runtimes.create({ name: "接管目标", backend: "claude-code",
    defaults: { workdir: f.dir, model: "m", tools: null, systemPrompt: "", permissionMode: "auto" },
    bindings: [{ projectId: project.id, groupId: group.id }] });
  const legacyBinding = created.bindings[0]!.binding;
  return { agentId: created.runtime.agentId, runtimeId: created.runtime.id,
    legacyBindingId: legacyBinding.id, memberId: legacyBinding.memberId, projectId: project.id, groupId: group.id };
}

for (const engine of identityEngines) {
  test(`${engine} commit A：权威+回执+整批映射同事务写入，owner=profile`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const leg = await legacyFixture(f);
      const input = makeInput(leg.agentId, leg.runtimeId, leg.legacyBindingId);
      const result = await createCommitAService({ db: f.db }).commit(input);
      assert.equal(result.activationId, "act-1");
      assert.equal(result.profiles, 1);
      const auth = await f.db.query<{ owner: string; activation_id: string }>("SELECT owner, activation_id FROM config_authority");
      assert.equal(auth.length, 1);
      assert.equal(auth[0]!.owner, "profile");
      assert.equal(auth[0]!.activation_id, "act-1");
      const receipts = await f.db.query<{ id: string }>("SELECT id FROM config_activation_receipts");
      assert.equal(receipts.length, 1);
      const profiles = await f.db.query<{ agent_id: string; legacy_runtime_id: string }>("SELECT agent_id, legacy_runtime_id FROM agent_profiles");
      assert.equal(profiles.length, 1);
      assert.equal(profiles[0]!.legacy_runtime_id, leg.runtimeId);
    } finally { await f.close(); }
  });

  test(`${engine} commit A 幂等：同 activationId 重入不重复映射`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const leg = await legacyFixture(f);
      const input = makeInput(leg.agentId, leg.runtimeId, leg.legacyBindingId);
      const svc = createCommitAService({ db: f.db });
      await svc.commit(input);
      const second = await svc.commit(input);
      assert.equal(second.profiles, 0, "重入不重复写映射");
      const profiles = await f.db.query("SELECT agent_id FROM agent_profiles");
      assert.equal(profiles.length, 1);
    } finally { await f.close(); }
  });

  test(`${engine} commit A 后权威+回执可被纯值校验器读回为 profile`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const leg = await legacyFixture(f);
      const input = makeInput(leg.agentId, leg.runtimeId, leg.legacyBindingId);
      await createCommitAService({ db: f.db }).commit(input);
      const auth = (await f.db.query<Record<string, unknown>>("SELECT * FROM config_authority"))[0]!;
      const receipt = (await f.db.query<Record<string, unknown>>("SELECT * FROM config_activation_receipts WHERE id = ?", [input.activationId]))[0]!;
      const state = validateAuthorityRows({ phase: "afterA", authorityRows: [auth as unknown as import("../../src/server/identity/config-authority-values.ts").AuthorityRowInput], receiptRow: {
        id: String(receipt["id"]), payload_json: receipt["payload_json"], payload_digest: receipt["payload_digest"],
      } });
      assert.equal(state.kind, "profile");
      assert.equal(state.activationId, input.activationId);
    } finally { await f.close(); }
  });

  test(`${engine} commit A：非空 binding 映射落库且满足 v22 CHECK`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const leg = await legacyFixture(f);
      const input = makeInput(leg.agentId, leg.runtimeId, leg.legacyBindingId, {
        bindingId: "v22-binding-1", projectId: leg.projectId, groupId: leg.groupId, memberId: leg.memberId,
      });
      const result = await createCommitAService({ db: f.db }).commit(input);
      assert.equal(result.bindings, 1);
      const bindings = await f.db.query<{ id: string; current_attachment_id: string | null }>("SELECT id, current_attachment_id FROM group_bindings");
      assert.equal(bindings.length, 1);
      const versions = await f.db.query("SELECT binding_id FROM group_binding_config_versions");
      assert.equal(versions.length, 1);
    } finally { await f.close(); }
  });

  test(`${engine} commit A：payload 自带 ref 被拒（防覆盖 DB 推导 ref）`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const leg = await legacyFixture(f);
      const input = makeInput(leg.agentId, leg.runtimeId, leg.legacyBindingId);
      (input.receiptBody as Record<string, unknown>)["ref"] = { activationId: "evil", digest: "0".repeat(64) };
      await assert.rejects(
        createCommitAService({ db: f.db }).commit(input),
        err => err instanceof LegacyConfigMigrationRequiredError
          && (err as LegacyConfigMigrationRequiredError).message === "config_activation_receipt_ref_override",
      );
      const receipts = await f.db.query("SELECT id FROM config_activation_receipts");
      assert.equal(receipts.length, 0, "拒写后零写入");
    } finally { await f.close(); }
  });

}

for (const engine of identityEngines) test(`${engine} commit A：commitInTx 复用外层事务，回滚不留半接管`, { skip: identitySkip(engine) }, async () => {
  const f = await identityFixture(engine);
  try {
    const leg = await legacyFixture(f), input = makeInput(leg.agentId, leg.runtimeId, leg.legacyBindingId);
    const service = createCommitAService({ db: f.db });
    await assert.rejects(f.db.transaction(async tx => {
      await service.commitInTx(tx, input);
      throw new Error("outer-abort");
    }), /outer-abort/);
    assert.equal((await f.db.query("SELECT * FROM config_authority")).length, 0);
    assert.equal((await f.db.query("SELECT * FROM legacy_config_captures")).length, 0);
    assert.equal((await f.db.query("SELECT * FROM config_activation_receipts")).length, 0);

    await f.db.transaction(async tx => {
      const result = await service.commitInTx(tx, input);
      assert.equal(result.activationId, "act-1");
      assert.equal(result.profiles, 1);
    });
    assert.equal((await f.db.query("SELECT * FROM config_authority")).length, 1);
  } finally { await f.close(); }
});
