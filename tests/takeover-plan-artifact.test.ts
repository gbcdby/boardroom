import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, digestJson } from "../src/server/storage/maintenance/canonical.ts";
import { buildCommitAInputFromTakeoverPlan } from "../src/server/identity/takeover-plan-artifact.ts";

const hash = "a".repeat(64);
const body = { requestId: "request", committedAuthority: "profile" };
const source = { kind: "sqlite" as const, databaseInstanceId: "db", identityDigest: hash };
const afterEvidenceRef = { artifactId: "guard-evidence", digest: hash };
const base = {
  contract: "m2-maintenance-takeover-plan/r1", activationId: "activation", requestId: "request", planId: "plan", planDigest: hash,
  source, afterEvidenceRef,
  physicalSourceRef: { artifactId: "physical", digest: hash }, snapshotReceiptRef: { artifactId: "snapshot", digest: hash },
  captureRef: { captureId: "capture", sourceDigest: hash, artifactDigest: hash, captureJson: "{}" },
  receiptBody: body,
  s4PlanDigest: hash, requestDigest: hash,
  predecessor: { record: { artifactId: "journal", digest: hash }, sequence: 1 },
  previousArtifact: { ref: `journals/m/1-${hash}.json`, sha256: hash, bytes: "123" },
  guardTransition: { protocolBefore: 1 as const, protocolAfter: 2 as const, guardBeforeDigest: hash,
    guardAfterDigest: hash, schemaBeforeDigest: hash, schemaAfterDigest: hash,
    writerFormat: "s2-profile-config/v1" as const, writerFormatDigest: hash,
    registeredUpgrade: { artifactId: "upgrade", digest: hash } },
  exactAllowedDelta: { artifactId: "delta", digest: hash }, plannedTargetManifest: { artifactId: "target", digest: hash },
  payloadDigest: digestJson({ ...body, planRef: { planId: "plan", digest: hash } }),
  profiles: [{ agentId: "agent", legacyRuntimeId: "runtime", content: {} }],
  bindings: [],
};

test("TP-01: 已登记 takeover plan 可投影为提交 A 输入", () => {
  const input = buildCommitAInputFromTakeoverPlan(base);
  assert.equal(input.activationId, "activation");
  assert.deepEqual(input.receiptBody, body);
  assert.equal(canonicalJson(base), canonicalJson(base));
});

test("TP-02: 错 payload 摘要、自带 ref 与额外字段均拒绝", () => {
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base, payloadDigest: "0".repeat(64) }), /digest_mismatch/);
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base, receiptBody: { ...body, ref: {} } }), /ref_override/);
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base, success: true }), /invalid_takeover_plan/);
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base, profiles: [{ agentId: "a" }] }), /invalid_takeover_plan/);
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base,
    captureRef: { ...base.captureRef, captureJson: "" } }), /invalid_takeover_plan/);
});

test("TP-02b: maintenance plan contract 与冻结 M2 durable contract 隔离（TP-D2）", () => {
  // 冻结的 M2 durable TakeoverPlan 用 m2-takeover-plan/r1，字段集不同，不得被 maintenance 入口误收。
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base, contract: "m2-takeover-plan/r1" }), /invalid_takeover_plan/);
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base, source: undefined }), /invalid_takeover_plan/);
  assert.throws(() => buildCommitAInputFromTakeoverPlan({ ...base, afterEvidenceRef: undefined }), /invalid_takeover_plan/);
  assert.doesNotThrow(() => buildCommitAInputFromTakeoverPlan(base));
});

test("TP-03: 投影后的输入可直接驱动提交 A", async () => {
  const { identityFixture } = await import("./helpers/identity-fixture.ts");
  const { createRuntimeRepository } = await import("../src/server/runtime/repository.ts");
  const { createCommitAService } = await import("../src/server/identity/config-takeover-commit.ts");
  const f = await identityFixture("sqlite");
  try {
    const runtimes = createRuntimeRepository(f.db, { repos: f.repos });
    const project = await f.repos.projects.create({ name: "项目" });
    const group = await f.repos.groups.create({ projectId: project.id, name: "群" });
    const created = await runtimes.create({ name: "接管", backend: "claude-code",
      defaults: { workdir: f.dir, model: "m", tools: null, systemPrompt: "", permissionMode: "auto" },
      bindings: [{ projectId: project.id, groupId: group.id }] });
    const legacyBinding = created.bindings[0]!.binding;
    const body = {
      requestId: "request", physicalSourceRef: base.physicalSourceRef, snapshotReceiptRef: base.snapshotReceiptRef,
      captureRef: { captureId: "capture", sourceDigest: hash, artifactDigest: hash },
      schemaBeforeDigest: "7".repeat(64), schemaAfterDigest: "8".repeat(64),
      guardTransition: { protocolBefore: 1, protocolAfter: 2, guardBeforeDigest: "9".repeat(64),
        guardAfterDigest: "a".repeat(64), schemaBeforeDigest: "7".repeat(64), schemaAfterDigest: "8".repeat(64),
        writerFormat: "s2-profile-config/v1", writerFormatDigest: "b".repeat(64),
        registeredUpgrade: { artifactId: "upgrade-1", digest: "c".repeat(64) } },
      allowedDeltaManifest: { artifactId: "delta-1", digest: "d".repeat(64) }, targetRowsDigest: "e".repeat(64),
      sourceToTargetManifest: { artifactId: "mapping-1", digest: "f".repeat(64) }, committedAuthority: "profile",
    };
    const planDigest = "a".repeat(64);
    const artifact = { ...base, source, afterEvidenceRef, receiptBody: body,
      s4PlanDigest: hash, requestDigest: hash,
      predecessor: { record: { artifactId: "journal", digest: hash }, sequence: 1 },
  previousArtifact: { ref: `journals/m/1-${hash}.json`, sha256: hash, bytes: "123" },
      guardTransition: base.guardTransition, exactAllowedDelta: base.exactAllowedDelta,
      plannedTargetManifest: base.plannedTargetManifest,
      payloadDigest: digestJson({ ...body, planRef: { planId: "plan", digest: planDigest } }), planDigest,
      profiles: [{ agentId: created.runtime.agentId, legacyRuntimeId: created.runtime.id, content: { preferredHost: "claude-code" } }],
      bindings: [{ bindingId: legacyBinding.id, agentId: created.runtime.agentId, projectId: project.id,
        groupId: group.id, memberId: legacyBinding.memberId, originalLegacyBindingId: legacyBinding.id, content: { roleRef: null, profileOverrides: {} } }] };
    const result = await createCommitAService({ db: f.db }).commit(buildCommitAInputFromTakeoverPlan(artifact));
    assert.equal(result.profiles, 1);
    assert.equal((await f.db.query<{ owner: string }>("SELECT owner FROM config_authority"))[0]!.owner, "profile");
  } finally { await f.close(); }
});
