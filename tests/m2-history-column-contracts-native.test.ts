import assert from "node:assert/strict";
import Database from "better-sqlite3";
import path from "node:path";
import test from "node:test";
import { DATABASE_FILE_NAME } from "../src/server/db/database.ts";
import { buildAllP1SqliteColumnContracts } from "../src/server/identity/m2-history-column-contracts.ts";
import { M2_HISTORY_TABLES } from "../src/server/identity/m2-history-contracts.ts";
import { identityFixture } from "./helpers/identity-fixture.ts";

/** 诊断性断言：当前 v25 物理 schema 与冻结 P1 universe 的差异集合。 */
test("CHC-02: 冻结 P1 universe 与当前 v25 schema 的已知差异", async () => {
  const f = await identityFixture("sqlite");
  const db = new Database(path.join(f.dir, DATABASE_FILE_NAME), { readonly: true, fileMustExist: true });
  try {
    const contracts = new Map(buildAllP1SqliteColumnContracts().map(item => [item.table, item.value]));
    const divergences: string[] = [];
    for (const table of M2_HISTORY_TABLES) {
      const actual = db.prepare(`PRAGMA main.table_xinfo(${JSON.stringify(table.name)})`).all() as { name: string }[];
      const names = actual.map(row => row.name), expected = contracts.get(table.name)!.columns.map(column => column.name);
      if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) divergences.push(table.name);
    }
    assert.deepEqual(divergences.sort(), [
      "agent_profile_versions", "agent_profiles", "agent_runner_states", "agent_runtime_bindings",
      "config_detach_snapshots", "config_mutation_receipts", "config_snapshots", "config_workspace_mappings",
      "group_binding_config_versions", "group_bindings", "storage_maintenance", "storage_source_clients",
    ]);
  } finally { db.close(); await f.close(); }
});
