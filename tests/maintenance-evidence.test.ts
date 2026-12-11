import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { digestJson } from "../src/server/storage/maintenance/canonical.ts";
import { maintenanceRequestDigest } from "../src/server/storage/maintenance/parse.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import {
  MAINTENANCE_EVIDENCE_CONTRACTS,
  commitProfileTakeoverRequestDigest,
  parseMaintenanceEvidence,
} from "../src/server/identity/m2-maintenance-evidence.ts";

const hash = (n: number) => String(n).padStart(64, "0");
const source = { kind: "sqlite" as const, databaseInstanceId: "db", identityDigest: hash(1) };
const evidenceRef = (id: string, n: number) => ({ artifactId: id, digest: hash(n) });
const artifactRef = (ref: string, n: number) => ({ ref, sha256: hash(n), bytes: "123" });

function validBodies() {
  return {
    "m2-maintenance-physical-source": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.physicalSource.contract,
      source,
      sourceIdentity: { kind: "sqlite", sourcePath: "/tmp/source.db", device: "1", inode: "2" },
      observedAt: "2026-12-12T00:00:00.000Z",
      controlRoot: { path: "/tmp/control", device: "1", inode: "3", hostIdentityDigest: hash(4) },
      sourcePlan: artifactRef("plans/a.json", 5),
    },
    "m2-maintenance-legacy-capture": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.contract,
      captureId: "capture", sourceDigest: hash(6), captureJson: "{}",
      tables: [{ table: "agents", count: "1", rowsDigest: hash(8) }],
    },
    "m2-maintenance-upgrade-descriptor": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.upgradeDescriptor.contract,
      schemaMigration: 22, configFormat: 1, protocolBefore: 1, protocolAfter: 2,
      writerFormat: "s2-profile-config/v1", writerFormatDigest: hash(9), sourceBackend: "sqlite",
      schemaBeforeDigest: hash(10), schemaAfterDigest: hash(11), guardBeforeDigest: hash(12), guardAfterDigest: hash(13),
      targetSchemaRefs: [artifactRef("snapshots/x/target-agents.json", 14), artifactRef("snapshots/x/target-bindings.json", 21)],
      guardTransitionRef: evidenceRef("upgrade", 15),
    },
    "m2-maintenance-guard-transition-evidence": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.contract,
      schemaBeforeDigest: hash(10), schemaAfterDigest: hash(11), guardBeforeDigest: hash(12), guardAfterDigest: hash(13),
    },
    "m2-maintenance-control-observation": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.contract,
      source, observedAt: "2026-12-12T00:00:02.000Z",
      state: { admission: "sealed", protocolVersion: 1, fenceEpoch: 1 },
      clients: [{ clientId: "client-1", entrypoint: "maintenance-controller" }],
    },
    "m2-maintenance-allowed-delta": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.contract,
      source, planId: "plan", seedRef: evidenceRef("seed", 16), beforeDigest: hash(6),
      beforeRef: evidenceRef("capture", 6), afterRef: evidenceRef("target", 18),
      sourceToTargetRef: evidenceRef("projection", 19), controlBeforeRef: evidenceRef("control", 20),
      targetRowsDigest: hash(18), upgradeRef: evidenceRef("upgrade", 15),
      schemaBeforeDigest: hash(10), schemaAfterDigest: hash(11),
      controlRule: { kind: "m2-a-exact-control-transition/r1", before: evidenceRef("control", 20),
        coordinatorClientId: "client-1", terminal: null, anchor: "SELF_J_A" },
    },
    "m2-maintenance-target-rows": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.targetRows.contract,
      source, seedRef: evidenceRef("seed", 16), captureRef: evidenceRef("capture", 6),
      targetRowsDigest: hash(18), rows: { newTables: [] },
    },
    "m2-maintenance-profile-binding-projection": {
      contract: MAINTENANCE_EVIDENCE_CONTRACTS.profileBindingProjection.contract,
      source,
      profiles: [{ agentId: "agent", legacyRuntimeId: "runtime", content: { preferredHost: "claude-code" } }],
      bindings: [],
    },
  } as const;
}

test("ME-01: commit requestDigest 使用提交公式，独立于 C3 操作 digest", () => {
  const takeoverPlan = { planId: "plan", digest: hash(19) };
  const expected = digestJson({ operation: "commit-profile-takeover", source, takeoverPlan, requestId: "request" });
  assert.equal(commitProfileTakeoverRequestDigest({ source, takeoverPlan, requestId: "request" }), expected);
  const planDigest = hash(20);
  const c3Source = { ...source, databaseInstanceId: "1".repeat(32) };
  const c3 = maintenanceRequestDigest({ operation: "execute-migration", request: {
    plan: { migrationId: "migration", planDigest,
      immutablePlan: { ref: `plans/${planDigest}.json`, sha256: planDigest, bytes: "123" }, controlRoot: "/tmp/control" },
    expectedSource: c3Source, expectedPhase: null, expectedJournalDigest: null, requestId: "request",
  } });
  assert.notEqual(expected, c3);
});

test("ME-02: 每类 maintenance evidence 按 kind 校验 contract 与正文，错 kind/contract/额外字段一律拒绝", () => {
  const bodies = validBodies();
  for (const [kind, body] of Object.entries(bodies)) {
    assert.doesNotThrow(() => parseMaintenanceEvidence(kind, body), kind);
    assert.throws(() => parseMaintenanceEvidence(`${kind}-wrong`, body), /unknown_maintenance_evidence_kind/);
    assert.throws(() => parseMaintenanceEvidence(kind, { ...body, contract: "m2-takeover-plan/r1" }), /invalid_maintenance_evidence/);
    assert.throws(() => parseMaintenanceEvidence(kind, { ...body, unexpected: true }), /invalid_maintenance_evidence/);
  }
});

test("ME-03: maintenance evidence kind 与冻结 M2 kind 不重叠", () => {
  const frozen = new Set(["m2-physical-source", "legacy-capture", "m2-upgrade-descriptor",
    "m2-allowed-delta", "m2-target-rows", "m2-source-to-target", "m2-takeover-plan", "m2-activation-receipt"]);
  for (const value of Object.values(MAINTENANCE_EVIDENCE_CONTRACTS)) {
    assert.ok(!frozen.has(value.kind), `${value.kind} 不得占用冻结 M2 kind`);
    assert.match(value.contract, /^m2-maintenance-.*\/r1$/);
  }
});

test("ME-04: 新 kind 经 ArtifactStore putJson/resolveJsonRef/readJson 原样往返（EV-AC01）", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "br-tev1-"));
  try {
    const store = await ArtifactStore.create(path.join(dir, "control"), source);
    for (const [kind, body] of Object.entries(validBodies())) {
      const objectKind = kind as Parameters<typeof store.putJson>[0];
      const ref = await store.putJson(objectKind, body);
      assert.equal(ref.ref, `snapshots/${ref.sha256}/${kind}.json`);
      assert.deepEqual(await store.resolveJsonRef(objectKind, ref.sha256), ref);
      assert.deepEqual(await store.readJson(ref, objectKind), body);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ME-05: DR-2/DR-3 契约修订后自引用 capture digest 与单 targetSchemaRef 均被拒绝", () => {
  const bodies = validBodies();
  const capture = bodies["m2-maintenance-legacy-capture"];
  assert.throws(() => parseMaintenanceEvidence("m2-maintenance-legacy-capture",
    { ...capture, artifactDigest: "1".repeat(64) }), /invalid_maintenance_evidence/);
  const upgrade = bodies["m2-maintenance-upgrade-descriptor"];
  assert.throws(() => parseMaintenanceEvidence("m2-maintenance-upgrade-descriptor",
    { ...upgrade, targetSchemaRef: upgrade.targetSchemaRefs[0], targetSchemaRefs: undefined }), /invalid_maintenance_evidence/);
});

test("ME-06: DR-8 guard-transition 证据不含时间字段，保证可预计算同字节", () => {
  const body = validBodies()["m2-maintenance-guard-transition-evidence"];
  assert.throws(() => parseMaintenanceEvidence("m2-maintenance-guard-transition-evidence",
    { ...body, observedAt: "2026-12-12T00:00:00.000Z" }), /invalid_maintenance_evidence/);
});

test("ME-07: DR-14 allowedDelta 必须携带 before/after/sourceToTarget/controlBefore 引用", () => {
  const body = validBodies()["m2-maintenance-allowed-delta"];
  for (const field of ["beforeRef", "afterRef", "sourceToTargetRef", "controlBeforeRef"] as const) {
    const { [field]: _omitted, ...rest } = body;
    assert.throws(() => parseMaintenanceEvidence("m2-maintenance-allowed-delta", rest), /invalid_maintenance_evidence/);
  }
  assert.doesNotThrow(() => parseMaintenanceEvidence("m2-maintenance-allowed-delta", body));
});

test("ME-08: DR-17 controlRule.before 必须存在且与 controlBeforeRef 一致", () => {
  const body = validBodies()["m2-maintenance-allowed-delta"];
  const { before: _before, ...ruleWithoutBefore } = body.controlRule;
  assert.throws(() => parseMaintenanceEvidence("m2-maintenance-allowed-delta",
    { ...body, controlRule: ruleWithoutBefore }), /invalid_maintenance_evidence/);
  assert.throws(() => parseMaintenanceEvidence("m2-maintenance-allowed-delta",
    { ...body, controlRule: { ...body.controlRule, before: evidenceRef("other", 21) } }), /invalid_maintenance_evidence/);
  assert.throws(() => parseMaintenanceEvidence("m2-maintenance-allowed-delta",
    { ...body, beforeDigest: hash(22) }), /invalid_maintenance_evidence/);
});
