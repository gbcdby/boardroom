import Database from "better-sqlite3";
import durableCatalog from "./internal/m2-durable-catalog.json" with { type: "json" };
import { buildP1SqliteColumnContract } from "./m2-history-column-contracts.ts";
import { validateAndRenderFrozenTargetContract, type FrozenKeyContract } from "./v25-target-ddl-materializer.ts";
import { digestJson } from "../storage/maintenance/canonical.ts";
import { sqliteGuardTriggersForTables } from "../storage/schema-guards.ts";

const TABLES = [
  "agent_profiles", "agent_profile_versions", "group_bindings", "group_binding_config_versions",
  "config_authority", "config_activation_receipts", "legacy_config_captures", "config_mutation_receipts",
] as const;
export type CommitATable = typeof TABLES[number];
export const COMMIT_A_TABLES: readonly string[] = TABLES;

const keys = new Map((durableCatalog.keys as readonly FrozenKeyContract[]).map(key => [key.table, key]));

/** DR-28：A 表按冻结 P1 列/键契约物化，不再使用 v22-v25 迁移形状。 */
export const COMMIT_A_DDL: readonly string[] = Object.freeze(TABLES.map(table => {
  const columns = buildP1SqliteColumnContract(table).value.columns;
  const key = keys.get(table);
  if (!key) throw new Error(`commit_a_ddl:missing_key_${table}`);
  const createSql = validateAndRenderFrozenTargetContract(table, columns, key).createSql;
  // 跨阶段 FK 引用 3B 才新增的 agent_runtime_bindings 列；提交 A 阶段必须省略，3B 后由完成判定核对列集。
  return createSql.split("\n")
    .filter(line => !(line.includes('REFERENCES "agent_runtime_bindings"') && line.includes('"group_binding_id"')))
    .join("\n").replace(/,\n\)/, "\n)");
}));

export const COMMIT_A_DDL_DIGEST = digestJson(COMMIT_A_DDL);

export function createCommitATables(db: Database.Database): void {
  const existing = new Set((db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map(row => row.name));
  for (const [index, statement] of COMMIT_A_DDL.entries()) {
    if (!existing.has(COMMIT_A_TABLES[index]!)) db.exec(statement);
  }
  const tables = (db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map(row => row.name);
  const installed = new Set((db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'").all() as { name: string }[])
    .map(row => row.name));
  for (const trigger of sqliteGuardTriggersForTables(tables)) {
    if (installed.has(trigger.name)) continue;
    db.exec(trigger.sql);
  }
}

export interface CommitAExpectedView { readonly table: string; readonly columns: readonly { readonly name: string; readonly declaredType: string }[] }

/** DR-25：计划阶段 A 表尚未建；用冻结 P1 DDL 在隔离内存库投影确定性 expected 视图。 */
export function commitAExpectedViews(): readonly CommitAExpectedView[] {
  const db = new Database(":memory:");
  try {
    for (const statement of COMMIT_A_DDL) db.exec(statement);
    return TABLES.map(table => ({
      table,
      columns: (db.prepare(`PRAGMA table_xinfo("${table}")`).all() as { name: string; type: string }[])
        .filter(column => column.name && column.type)
        .map(column => ({ name: column.name, declaredType: column.type })),
    }));
  } finally { db.close(); }
}
