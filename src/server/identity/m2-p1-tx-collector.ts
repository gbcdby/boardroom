import type { DbTransaction } from "../db/driver.ts";
import { buildAllP1SqliteColumnContracts } from "./m2-history-column-contracts.ts";
import type { P1TableView } from "./m2-p1-schema-gap.ts";

function quote(name: string): string { return `"${name.replaceAll('"', '""')}"`; }

/**
 * 事务内回读 P1 视图：与 collectSqliteP1Views 同语义，但走 DbTransaction，
 * 能看到同一事务内刚完成的 DDL。供迁移完成后做 assessV25TakeoverCompletion 判定。
 */
export async function collectP1ViewsFromTx(tx: DbTransaction): Promise<{ expected: readonly P1TableView[]; actual: readonly P1TableView[] }> {
  const expected = buildAllP1SqliteColumnContracts().map(item => ({ table: item.table, columns: item.value.columns }));
  const names = (await tx.query<{ name: string }>(
    "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map(row => row.name);
  const actual: P1TableView[] = [];
  for (const table of names) {
    const columns = (await tx.query<{ name: string; type: string }>(`PRAGMA main.table_xinfo(${quote(table)})`))
      .map(column => ({ name: column.name, declaredType: column.type }));
    actual.push({ table, columns });
  }
  return { expected, actual };
}
