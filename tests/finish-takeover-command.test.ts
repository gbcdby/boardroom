import assert from "node:assert/strict";
import test from "node:test";
import { parseControllerCommand } from "../src/server/storage/maintenance/controller-command.ts";
import { MaintenanceFailure } from "../src/server/storage/maintenance/error.ts";

const hash = "a".repeat(64);
const base = {
  operation: "finish-profile-takeover",
  request: {
    plan: { migrationId: "migration", planDigest: hash,
      immutablePlan: { ref: `plans/${hash}.json`, sha256: hash, bytes: "123" }, controlRoot: "/tmp/control" },
    expectedSource: { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: hash },
    requestId: "request", expectedPhase: "s2_profile_committed", expectedJournalDigest: hash, sealedProofDigest: hash,
  },
};

test("FINISH-CMD-01: 提交 B 命令只接受精确字段与阶段", () => {
  assert.deepEqual(parseControllerCommand(base), base);
  for (const value of [
    { ...base, request: { ...base.request, expectedPhase: "snapshot_ready" } },
    { ...base, request: { ...base.request, sealedProofDigest: "bad" } },
    { ...base, request: { ...base.request, sql: "DROP TABLE" } },
  ]) assert.throws(() => parseControllerCommand(value), error =>
    error instanceof MaintenanceFailure && error.code === "request_conflict");
});

test("FINISH-CMD-02: 提交 B 完成态 result 经严格投影", async () => {
  const { parseWorkerControllerFrame } = await import("../src/server/storage/maintenance/controller-command.ts");
  const hash = "a".repeat(64);
  const request = { selection: { originalCwd: "/tmp", expectedSourceId: "source", controlRoot: "/tmp/control",
    targetRoot: "/tmp/target", knownLegacyCwds: [] }, command: base };
  const frame = { version: 1, sequence: 1, type: "result", result: { status: "s2_profile_completed",
    phase: "s2_profile_completed", ref: { migrationId: "migration", source: base.request.expectedSource,
      planDigest: hash, fenceEpoch: 3, journal: { ref: `journals/migration/10-${hash}.json`, sha256: hash, bytes: "123" },
      journalSequence: 10, ownerGeneration: 1 } } };
  assert.deepEqual(parseWorkerControllerFrame(frame, request as never), frame);
  assert.throws(() => parseWorkerControllerFrame({ ...frame, result: { ...frame.result, phase: "snapshot_ready" } }, request as never),
    error => error instanceof MaintenanceFailure && error.code === "request_conflict");
});

test("FINISH-CMD-03: 请求摘要绑定 source/activation/takeoverPlan 全要素", async () => {
  const { finishRequestDigest } = await import("../src/server/storage/maintenance/profile-completion-service.ts");
  const input = { source: base.request.expectedSource, activation: { activationId: "a", digest: hash },
    takeoverPlan: { planId: "p", digest: hash }, migrationId: "migration", s4PlanDigest: hash };
  const value = finishRequestDigest(input);
  assert.equal(value, finishRequestDigest({ ...input }));
  assert.notEqual(value, finishRequestDigest({ ...input, migrationId: "other" }));
  assert.notEqual(value, finishRequestDigest({ ...input, activation: { activationId: "b", digest: hash } }));
});

test("FINISH-CMD-04: B 完成态重入只认 open+protocol2+terminal 非空", async () => {
  const { alreadyCompletedB } = await import("../src/server/storage/maintenance/profile-completion-service.ts");
  const complete = { admission: "open", protocol_version: 2, active_migration_id: null,
    plan_digest: null, profile_takeover_terminal_json: "{}" };
  assert.equal(alreadyCompletedB(complete), true);
  assert.equal(alreadyCompletedB({ ...complete, admission: "sealed" }), false);
  assert.equal(alreadyCompletedB({ ...complete, protocol_version: 1 }), false);
  assert.equal(alreadyCompletedB({ ...complete, active_migration_id: "migration" }), false);
  assert.equal(alreadyCompletedB({ ...complete, profile_takeover_terminal_json: null }), false);
});
