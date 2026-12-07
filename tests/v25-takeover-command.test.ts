import assert from "node:assert/strict";
import test from "node:test";
import { parseControllerCommand } from "../src/server/storage/maintenance/controller-command.ts";
import { MaintenanceFailure } from "../src/server/storage/maintenance/error.ts";

const hash = "a".repeat(64);
const base = {
  operation: "run-v25-takeover",
  request: {
    plan: { migrationId: "migration", planDigest: hash, immutablePlan: { ref: `plans/${hash}.json`, sha256: hash, bytes: "123" },
      controlRoot: "/tmp/control" },
    expectedSource: { kind: "sqlite", databaseInstanceId: "b".repeat(32), identityDigest: hash },
    requestId: "request-1", expectedPhase: "s2_profile_committed", expectedJournalDigest: hash,
    takeoverPlanDigest: hash,
    targetSchemaArtifacts: [
      { table: "config_snapshots", artifactDigest: hash, createSqlSha256: hash },
      { table: "config_detach_snapshots", artifactDigest: "c".repeat(64), createSqlSha256: "d".repeat(64) },
    ],
  },
};

test("V25CMD-01: 3B 命令只接受精确引用与 target schema artifact 列表", () => {
  assert.deepEqual(parseControllerCommand(base), base);
});

test("V25CMD-02: 缺字段、额外字段、错误阶段、空/重复 artifact、正文 SQL 一律拒绝", () => {
  const rejects = (value: unknown) => assert.throws(() => parseControllerCommand(value), error =>
    error instanceof MaintenanceFailure && error.code === "request_conflict");
  rejects({ ...base, request: { ...base.request, expectedPhase: "snapshot_ready" } });
  rejects({ ...base, request: { ...base.request, targetSchemaArtifacts: [] } });
  rejects({ ...base, request: { ...base.request, targetSchemaArtifacts: [
    base.request.targetSchemaArtifacts[0], base.request.targetSchemaArtifacts[0]] } });
  rejects({ ...base, request: { ...base.request, targetSchemaArtifacts: [
    { ...base.request.targetSchemaArtifacts[0], artifactDigest: "bad" }] } });
  // 不接受 createSql 正文或成功标志
  rejects({ ...base, request: { ...base.request, createSql: "CREATE TABLE x" } });
  rejects({ ...base, request: { ...base.request, success: true } });
  const { requestId: _requestId, ...missing } = base.request;
  rejects({ ...base, request: missing });
});
