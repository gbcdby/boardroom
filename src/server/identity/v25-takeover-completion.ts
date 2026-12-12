import { digestJson } from "../storage/maintenance/canonical.ts";
import { compareP1Schema, findP1ExtraTables, type P1TableView } from "./m2-p1-schema-gap.ts";
import { FROZEN_KEY_ENTRIES, type V25KeyObservation } from "./v25-key-views.ts";

export type V25ColumnTypeMismatch = { readonly table: string; readonly column: string; readonly expected: string; readonly actual: string };

const EXEMPTION_RELEASE_CONDITION = "提交 B 前补齐" as const;
const EXEMPTION_OWNER_TICKET = "#385" as const;
const MISSING_FOREIGN_KEY_REASON =
  "冻结 catalog 登记的 FK 在迁移后库内不存在（子表或父表不在本次 P1 建表范围），登记为提交 B 前置" as const;
const EXEMPT_INDEX_REASON =
  "带 predicate 的 partial 唯一索引，不满足外键父键的无条件唯一性，3B 不创建" as const;

/**
 * 受控迁移完成判定（r2）：列/序/声明类型一致、无额外表、冻结 uniqueKeys 全部存在（expected ⊆ observed）、
 * 且对没有缺失 FK 的表 foreign_key_check 为空，才算完成。
 * complete 只代表「列 + uniqueKeys + fk_check」闭环，不等于 P1 全等，也不构成提交 B 授权。
 * 缺失 FK 与带 predicate 的 partial 唯一索引按冻结 catalog 机械派生为豁免，逐条带释放条件与归属票。
 */
export function assessV25TakeoverCompletion(expected: readonly P1TableView[], actual: readonly P1TableView[],
  keys: V25KeyObservation) {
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
  const missingForeignKeys = Object.freeze(keys.missingForeignKeys.map(item => Object.freeze({
    table: item.table, columns: item.columns, targetTable: item.targetTable, targetColumns: item.targetColumns,
    reason: MISSING_FOREIGN_KEY_REASON, releaseCondition: EXEMPTION_RELEASE_CONDITION, ownerTicket: EXEMPTION_OWNER_TICKET,
  })));
  const exemptIndexes = Object.freeze(FROZEN_KEY_ENTRIES.flatMap(entry => entry.indexes
    .filter(index => index.unique && index.predicate != null)
    .map(index => Object.freeze({
      table: entry.table, name: index.name, columns: index.columns, predicate: index.predicate,
      reason: EXEMPT_INDEX_REASON, releaseCondition: EXEMPTION_RELEASE_CONDITION, ownerTicket: EXEMPTION_OWNER_TICKET,
    }))));
  const exemptionsDigest = digestJson(Object.freeze({ missingForeignKeys, exemptIndexes }));
  const uniqueKeysComplete = keys.missingUniqueKeys.length === 0;
  const fkCheckComplete = keys.fkCheckViolations.length === 0 && keys.fkCheckErrors.length === 0;
  const checked = new Set(keys.checkedTables);
  const skippedTables = Object.freeze(keys.tables.filter(table => !checked.has(table)));
  const complete = divergences.length === 0 && extraTables.length === 0 && typeMismatchCount === 0
    && uniqueKeysComplete && fkCheckComplete;
  const proof = Object.freeze({
    contract: "m2-v25-takeover-completion/r2" as const,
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
    uniqueKeys: Object.freeze({
      complete: uniqueKeysComplete,
      missingCount: keys.missingUniqueKeys.length,
      missing: Object.freeze(keys.missingUniqueKeys.map(item => Object.freeze({
        table: item.table, columns: item.columns,
      }))),
      observed: Object.freeze(keys.observed.map(view => Object.freeze({
        table: view.table, keys: view.uniqueKeys,
      }))),
    }),
    fkCheck: Object.freeze({
      complete: fkCheckComplete,
      checkedTables: keys.checkedTables,
      skippedTables,
      violationCount: keys.fkCheckViolations.length,
      violations: keys.fkCheckViolations,
      errors: keys.fkCheckErrors,
    }),
    p1ForeignKeyComplete: missingForeignKeys.length === 0,
    missingForeignKeys,
    exemptIndexes,
    exemptionsDigest,
  });
  return Object.freeze({ proof, complete, typeMismatches: Object.freeze(typeMismatches), digest: digestJson(proof) });
}
