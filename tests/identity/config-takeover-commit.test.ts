import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import { identityFixture, identityPgUrl, identitySkip } from "../helpers/identity-fixture.ts";
import { createRuntimeRepository } from "../../src/server/runtime/repository.ts";
import { createCommitAService, type CommitAInput } from "../../src/server/identity/config-takeover-commit.ts";
import { validateAuthorityRows } from "../../src/server/identity/config-authority-values.ts";
import { createHash } from "node:crypto";
import { LegacyConfigMigrationRequiredError } from "../../src/server/db/errors.ts";
import { commitAP1Fixture } from "../helpers/commit-a-p1-fixture.ts";
import { commitProfileTakeoverInTx } from "../../src/server/storage/maintenance/profile-takeover-commit.ts";
import { MaintenanceFailure } from "../../src/server/storage/maintenance/error.ts";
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

{
  test(`sqlite commit A：权威+回执+整批映射同事务写入，owner=profile`, async () => {
    const f = await commitAP1Fixture();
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

  test(`sqlite commit A 幂等：同 activationId 重入不重复映射`, async () => {
    const f = await commitAP1Fixture();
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

  test(`sqlite commit A 后权威+回执可被纯值校验器读回为 profile`, async () => {
    const f = await commitAP1Fixture();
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

  test(`sqlite commit A：非空 binding 映射落库且满足冻结 P1 外键检查`, async () => {
    const f = await commitAP1Fixture();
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

  test(`sqlite commit A：payload 自带 ref 被拒（防覆盖 DB 推导 ref）`, async () => {
    const f = await commitAP1Fixture();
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

test(`sqlite commit A：commitInTx 复用外层事务，回滚不留半接管`, async () => {
  const f = await commitAP1Fixture();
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


test("PostgreSQL 的同事务提交 A 入口拒绝执行 SQLite 专用写入", { skip: identitySkip("postgres") }, async () => {
  const f = await identityFixture("postgres");
  const reader = new Client({ connectionString: identityPgUrl! });
  try {
    const leg = await legacyFixture(f);
    const schema = (await f.db.query<{ schema: string }>("SELECT current_schema() AS schema"))[0]!.schema;
    assert.match(schema, /^identity_[0-9a-f]{32}$/);
    await f.db.exec("ALTER TABLE storage_source_clients ADD COLUMN writer_format_digest TEXT");
    await f.db.exec("ALTER TABLE storage_maintenance ADD COLUMN profile_takeover_terminal_json TEXT");
    await f.db.exec(`UPDATE storage_maintenance SET admission='sealed', fence_epoch=1, active_migration_id='migration',
      plan_digest=?, control_root_json='{}', mutex_identity_json='{}', journal_record_ref=?, journal_digest=?, journal_sequence=1
      WHERE singleton=1`, ["5".repeat(64), "journals/m/1-" + "1".repeat(64) + ".json", "1".repeat(64)]);
    // The ordinary driver correctly rejects sealed sources, including ordinary reads.
    // Inspect only this disposable schema using a PostgreSQL-enforced read-only transaction.
    await reader.connect();
    await reader.query("BEGIN READ ONLY");
    await reader.query(`SET LOCAL search_path TO "${schema}"`);
    const before = (await reader.query<Record<string, string | number | null>>("SELECT * FROM storage_maintenance")).rows[0]!;
    assert.deepEqual((await reader.query("SELECT * FROM storage_source_clients")).rows, [],
      "the PostgreSQL fixture must reach the dialect gate rather than reject a source-client mismatch");
    const seenQueries: string[] = [];
    await assert.rejects(commitProfileTakeoverInTx({
      query: async (sql, params) => { seenQueries.push(sql); return (await reader.query(sql, [...(params ?? [])])).rows; },
      exec: async () => assert.fail("不支持的 dialect 不得写入"),
    }, "postgres", {
      controlBefore: before, clientsBefore: [],
      activation: { guardManifestDigest: "f".repeat(64), journalRecordRef: "journals/m/2-" + "f".repeat(64) + ".json",
        journalDigest: "f".repeat(64), journalSequence: "2",
        coordinator: { clientIdHex: "636f6f7264", writerFormatDigest: "a".repeat(64) } },
      commitA: makeInput(leg.agentId, leg.runtimeId, leg.legacyBindingId),
    }, () => "2026-12-17T00:00:00Z"), error => error instanceof MaintenanceFailure);
    assert.deepEqual(seenQueries, ["SELECT * FROM storage_maintenance", "SELECT * FROM storage_source_clients"]);
    assert.deepEqual((await reader.query("SELECT * FROM storage_maintenance")).rows, [before]);
    for (const table of ["agent_profiles", "config_authority", "config_activation_receipts"]) {
      assert.equal((await reader.query("SELECT * FROM " + table)).rows.length, 0);
    }
  } finally { try { await reader.end(); } finally { await f.close(); } }
});
