import { digestJson } from "../storage/maintenance/canonical.ts";
import { compareP1Schema, findP1ExtraTables, type P1TableView } from "./m2-p1-schema-gap.ts";

/** 受控迁移完成判定：只有真实库与冻结 P1 逐列一致且无额外表时，才算达到可解锁提交 B 的基准。 */
export function assessV25TakeoverCompletion(expected: readonly P1TableView[], actual: readonly P1TableView[]) {
  const divergences = compareP1Schema(expected, actual);
  const extraTables = findP1ExtraTables(expected, actual);
  const complete = divergences.length === 0 && extraTables.length === 0;
  const proof = Object.freeze({
    contract: "m2-v25-takeover-completion/r1" as const,
    complete,
    divergenceCount: divergences.length,
    extraTableCount: extraTables.length,
    divergences: Object.freeze(divergences.map(item => Object.freeze({
      table: item.table, expectedCount: item.expectedCount, actualCount: item.actualCount,
      missing: Object.freeze(item.missing), extra: Object.freeze(item.extra), reordered: item.reordered,
    }))),
    extraTables: Object.freeze(extraTables),
  });
  return Object.freeze({ proof, complete, digest: digestJson(proof) });
}
