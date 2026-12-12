import assert from "node:assert/strict";
import test from "node:test";
import { parseControllerCommand } from "../src/server/storage/maintenance/controller-command.ts";
import { MaintenanceFailure } from "../src/server/storage/maintenance/error.ts";

const hash = "a".repeat(64);
const base = {
  operation: "commit-profile-takeover",
  request: {
    plan: { migrationId: "migration", planDigest: hash, immutablePlan: { ref: `plans/${hash}.json`, sha256: hash, bytes: "123" },
      controlRoot: "/tmp/control" },
    expectedSource: { kind: "sqlite", databaseInstanceId: "b".repeat(32), identityDigest: hash },
    requestId: "request-1", expectedPhase: "snapshot_ready", expectedJournalDigest: hash, takeoverPlanDigest: hash,
  },
};

test("TAKEOVER-CMD-01: 提交 A 命令只接受精确引用与期望值", () => {
  assert.deepEqual(parseControllerCommand(base), base);
});

test("TAKEOVER-CMD-02: 缺字段、额外字段、错误阶段与错误摘要一律拒绝", () => {
  const rejects = (value: unknown) => assert.throws(() => parseControllerCommand(value), error =>
    error instanceof MaintenanceFailure && error.code === "request_conflict");
  rejects({ ...base, request: { ...base.request, expectedPhase: "planned" } });
  rejects({ ...base, request: { ...base.request, takeoverPlanDigest: "xyz" } });
  rejects({ ...base, request: { ...base.request, sql: "DROP TABLE" } });
  rejects({ ...base, request: { ...base.request, receiptBody: {} } });
  const { requestId: _requestId, ...missing } = base.request;
  rejects({ ...base, request: missing });
});

test("TAKEOVER-CMD-04: prepare-takeover-plan 只接受精确引用，重复表拒绝", () => {
  const prepare = { operation: "prepare-takeover-plan",
    request: { plan: base.request.plan, expectedSource: base.request.expectedSource, requestId: "request-1",
      planId: "plan", activationId: "activation", expectedPhase: "snapshot_ready",
      expectedJournalDigest: hash, snapshotReceiptDigest: hash,
      targetSchemaArtifacts: [{ table: "config_snapshots", artifactDigest: hash, createSqlSha256: hash }] } };
  assert.deepEqual(parseControllerCommand(prepare), prepare);
  const rejects = (value: unknown) => assert.throws(() => parseControllerCommand(value), error =>
    error instanceof MaintenanceFailure && error.code === "request_conflict");
  rejects({ ...prepare, request: { ...prepare.request, targetSchemaArtifacts: [
    prepare.request.targetSchemaArtifacts[0], prepare.request.targetSchemaArtifacts[0]] } });
  rejects({ ...prepare, request: { ...prepare.request, receiptBody: {} } });
  rejects({ ...prepare, request: { ...prepare.request, planId: "bad id!" } });
});

test("TAKEOVER-CMD-05: takeover_plan_ready 结果经 worker frame 投影", async () => {
  const { parseWorkerControllerFrame } = await import("../src/server/storage/maintenance/controller-command.ts");
  const artifact = (kind: string) => ({ ref: `snapshots/${hash}/${kind}.json`, sha256: hash, bytes: "1" });
  const request = { selection: { originalCwd: "/tmp", expectedSourceId: "source", controlRoot: "/tmp/control",
    targetRoot: "/tmp/target", knownLegacyCwds: [] },
    command: { operation: "prepare-takeover-plan", request: { plan: base.request.plan,
      expectedSource: base.request.expectedSource, requestId: "request-1", planId: "plan", activationId: "activation",
      expectedPhase: "snapshot_ready", expectedJournalDigest: hash, snapshotReceiptDigest: hash,
      targetSchemaArtifacts: [{ table: "config_snapshots", artifactDigest: hash, createSqlSha256: hash }] } } };
  const frame = { version: 1, sequence: 1, type: "result", result: { status: "takeover_plan_ready",
    phase: "snapshot_ready", ref: { migrationId: "migration", source: base.request.expectedSource, planDigest: hash,
      fenceEpoch: 2, journal: { ref: `journals/migration/2-${hash}.json`, sha256: hash, bytes: "1" },
      journalSequence: 2, ownerGeneration: 1 },
    plan: artifact("m2-takeover-plan"), targetRows: artifact("m2-maintenance-target-rows"),
    allowedDelta: artifact("m2-maintenance-allowed-delta") } };
  assert.deepEqual(parseWorkerControllerFrame(frame, request as never), frame);
});

test("TAKEOVER-CMD-03: 提交 A 完成态 result 经严格投影", async () => {
  const { parseWorkerControllerFrame } = await import("../src/server/storage/maintenance/controller-command.ts");
  const hash = "a".repeat(64);
  const request = { selection: { originalCwd: "/tmp", expectedSourceId: "source", controlRoot: "/tmp/control",
    targetRoot: "/tmp/target", knownLegacyCwds: [] },
    command: { operation: "commit-profile-takeover", request: base.request } };
  const frame = { version: 1, sequence: 1, type: "result", result: { status: "s2_profile_committed",
    phase: "s2_profile_committed", ref: { migrationId: "migration", source: base.request.expectedSource,
      planDigest: hash, fenceEpoch: 2, journal: { ref: `journals/migration/2-${hash}.json`, sha256: hash, bytes: "123" },
      journalSequence: 2, ownerGeneration: 1 } } };
  assert.deepEqual(parseWorkerControllerFrame(frame, request as never), frame);
  assert.throws(() => parseWorkerControllerFrame({ ...frame, result: { ...frame.result, phase: "snapshot_ready" } }, request as never),
    error => error instanceof MaintenanceFailure && error.code === "request_conflict");
});
