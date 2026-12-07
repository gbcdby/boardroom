import { digestJson } from "../storage/maintenance/canonical.ts";
import { compareP1Schema, findP1ExtraTables, type P1TableView } from "./m2-p1-schema-gap.ts";

export type V25ColumnTypeMismatch = { readonly table: string; readonly column: string; readonly expected: string; readonly actual: string };

/**
 * 受控迁移完成判定：只有真实库与冻结 P1 逐列一致（列名、顺序、声明类型）且无额外表时，
 * 才算达到可解锁提交 B 的基准。
 * 声明类型按列逐项严格比对：冻结契约以 TEXT/BIGINT/INTEGER 大写规范形式登记，
 * 采集器从 PRAGMA 读取原始声明；任何不一致都不算完成，避免同名异型错误解锁提交 B。
 */
export function assessV25TakeoverCompletion(expected: readonly P1TableView[], actual: readonly P1TableView[]) {
  const divergences = compareP1Schema(expected, actual);
  const extraTables = findP1ExtraTables(expected, actual);
  const actualByName = new Map(actual.map(table => [table.table, table]));
  const typeMismatches: V25ColumnTypeMismatch[] = [];
  for (const want of expected) {
    const have = actualByName.get(want.table);
    if (!have) continue;
    const actualTypes = new Map(have.columns.map(column => [column.name, column.declaredType]));
    for (const column of want.columns) {
      const declared = actualTypes.get(column.name);
      if (declared !== undefined && declared !== column.declaredType)
        typeMismatches.push(Object.freeze({
          table: want.table, column: column.name, expected: column.declaredType, actual: declared,
        }));
    }
  }
  const typeMismatchCount = typeMismatches.length;
  const complete = divergences.length === 0 && extraTables.length === 0 && typeMismatchCount === 0;
  const proof = Object.freeze({
    contract: "m2-v25-takeover-completion/r1" as const,
    complete,
    divergenceCount: divergences.length,
    extraTableCount: extraTables.length,
    typeMismatchCount,
    typeMismatches: Object.freeze(typeMismatches),
    divergences: Object.freeze(divergences.map(item => Object.freeze({
      table: item.table, expectedCount: item.expectedCount, actualCount: item.actualCount,
      missing: Object.freeze(item.missing), extra: Object.freeze(item.extra), reordered: item.reordered,
    }))),
    extraTables: Object.freeze(extraTables),
  });
  return Object.freeze({ proof, complete, typeMismatches: Object.freeze(typeMismatches), digest: digestJson(proof) });
}
