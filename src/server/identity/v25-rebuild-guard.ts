import { buildP1SqliteColumnContract } from "./m2-history-column-contracts.ts";
import type { P1TableView } from "./m2-p1-schema-gap.ts";

/**
 * R3B-003：rebuild 前的冻结列保护校验。
 * 额外列（将由 DROP COLUMN 移除并与归档绑定）必须：
 *   1. 不属于冻结 P1 列契约（否则会永久删除冻结列数据，且归档不覆盖）；
 *   2. 确实存在于当前真实表列视图中（否则归档捕获器会失败）。
 * 纯函数，不接触连接、不执行 DDL；由 service 在事务内 rebuild 前调用。
 */
export function assertRebuildColumnsAreExtra(table: string, extraColumns: readonly string[], actual: readonly P1TableView[]) {
  let frozen: Set<string>;
  try { frozen = new Set(buildP1SqliteColumnContract(table).value.columns.map(column => column.name)); }
  catch { throw new Error("rebuild_guard:unknown_frozen_table"); }
  if (!extraColumns.length) throw new Error("rebuild_guard:empty_columns");
  const actualTable = actual.find(item => item.table === table);
  if (!actualTable) throw new Error("rebuild_guard:missing_actual_table");
  const actualNames = new Set(actualTable.columns.map(column => column.name));
  for (const column of extraColumns) {
    if (frozen.has(column)) throw new Error(`rebuild_guard:frozen_column:${column}`);
    if (!actualNames.has(column)) throw new Error(`rebuild_guard:not_in_actual:${column}`);
  }
  return Object.freeze({ table, extraColumns: Object.freeze([...extraColumns].slice().sort()) });
}
