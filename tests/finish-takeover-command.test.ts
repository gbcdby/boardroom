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
