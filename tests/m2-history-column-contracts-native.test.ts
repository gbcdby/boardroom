import assert from "node:assert/strict";
import Database from "better-sqlite3";
import path from "node:path";
import test from "node:test";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import { M2_HISTORY_TABLES } from "../src/server/identity/m2-history-contracts.ts";
import { compareP1Schema, findP1ExtraTables } from "../src/server/identity/m2-p1-schema-gap.ts";
import { collectSqliteP1Views, collectSqliteP1MigrationPlan } from "../src/server/identity/m2-p1-schema-collector.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

/** 诊断性断言：当前 v25 物理 schema 与冻结 P1 universe 的差异集合。 */
test("CHC-02: 冻结 P1 universe 与当前 v25 schema 的已知差异", async () => {
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { readonly: true, fileMustExist: true });
  try {
    const { expected, actual } = collectSqliteP1Views(db);
    const divergence = compareP1Schema(expected, actual);
    assert.deepEqual(divergence.map(item => item.table).sort(), [
      "agent_profile_versions", "agent_profiles", "agent_runner_states", "agent_runtime_bindings",
      "config_detach_snapshots", "config_mutation_receipts", "config_snapshots", "config_workspace_mappings",
      "group_binding_config_versions", "group_bindings", "storage_maintenance", "storage_source_clients",
    ]);
    assert.deepEqual(findP1ExtraTables(expected, actual), [
      "config_compat_revisions", "config_mutation_audit", "memory_object_refs",
    ]);
    const plan = collectSqliteP1MigrationPlan(db);
    assert.equal(plan.applicable, false);
    assert.ok(plan.operations.every(operation => operation.kind === "add-column"));
    assert.ok(plan.blockers.some(blocker => blocker.kind === "extra-table"));
    const control = divergence.filter(item => item.table === "storage_source_clients")[0]!;
    assert.deepEqual(control.missing, ["writer_format_digest"]);
    assert.deepEqual(control.extra, []);
  } finally { db.close(); await f.close(); }
});
