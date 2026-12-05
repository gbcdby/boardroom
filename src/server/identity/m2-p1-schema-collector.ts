import type Database from "better-sqlite3";
import { buildAllP1SqliteColumnContracts } from "./m2-history-column-contracts.ts";
import { buildP1MigrationPlan, type P1MigrationPlan } from "./m2-p1-migration-plan.ts";
import type { P1TableView } from "./m2-p1-schema-gap.ts";

function quote(name: string): string { return `"${name.replaceAll('"', '""')}"`; }

/** 从同一只读 SQLite 连接采集冻结 P1 契约与真实列视图，不做任何写操作。 */
export function collectSqliteP1Views(db: Database.Database): { expected: readonly P1TableView[]; actual: readonly P1TableView[] } {
  const expected = buildAllP1SqliteColumnContracts().map(item => ({
    table: item.table, columns: item.value.columns,
  }));
  const names = (db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[]).map(row => row.name);
  const actual = names.map(table => ({
    table,
    columns: (db.prepare(`PRAGMA main.table_xinfo(${quote(table)})`).all() as { name: string; type: string }[])
      .map(column => ({ name: column.name, declaredType: column.type })),
  }));
  return { expected, actual };
}

/** 真实库上的 P1 受控迁移计划；任何阻塞项存在时 applicable=false。 */
export function collectSqliteP1MigrationPlan(db: Database.Database): P1MigrationPlan {
  const { expected, actual } = collectSqliteP1Views(db);
  return buildP1MigrationPlan(expected, actual);
}
