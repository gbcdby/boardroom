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
