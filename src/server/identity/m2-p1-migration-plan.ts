import { compareP1Schema, findP1ExtraTables, type P1TableView } from "./m2-p1-schema-gap.ts";

export type P1MigrationOperation = {
  readonly kind: "add-column";
  readonly table: string;
  readonly name: string;
  readonly declaredType: string;
};

export type P1MigrationBlocker =
  | { readonly kind: "missing-table"; readonly table: string }
  | { readonly kind: "extra-table"; readonly table: string }
  | { readonly kind: "extra-column"; readonly table: string; readonly name: string }
  | { readonly kind: "order-mismatch"; readonly table: string };

export interface P1MigrationPlan {
  readonly operations: readonly P1MigrationOperation[];
  readonly blockers: readonly P1MigrationBlocker[];
  readonly applicable: boolean;
}

/**
 * 把冻结 P1 与真实 schema 的差异投影为「只增列」操作与必须人工裁决的阻塞项。
 * 不生成 SQL、不删列、不重排、不改权威数据；任何阻塞项存在时 plan 不可执行。
 */
export function buildP1MigrationPlan(expected: readonly P1TableView[], actual: readonly P1TableView[]): P1MigrationPlan {
  const operations: P1MigrationOperation[] = [];
  const blockers: P1MigrationBlocker[] = [];
  const expectedByName = new Map(expected.map(table => [table.table, table]));
  const actualByName = new Map(actual.map(table => [table.table, table]));

  for (const divergence of compareP1Schema(expected, actual)) {
    if (!actualByName.has(divergence.table)) {
      blockers.push({ kind: "missing-table", table: divergence.table });
      continue;
    }
    const wanted = expectedByName.get(divergence.table)!;
    const declared = new Map(wanted.columns.map(column => [column.name, column.declaredType]));
    for (const name of divergence.missing) operations.push({
      kind: "add-column", table: divergence.table, name, declaredType: declared.get(name)!,
    });
    for (const name of divergence.extra) blockers.push({ kind: "extra-column", table: divergence.table, name });
    if (divergence.reordered) blockers.push({ kind: "order-mismatch", table: divergence.table });
  }

  for (const table of findP1ExtraTables(expected, actual)) blockers.push({ kind: "extra-table", table });

  return Object.freeze({
    operations: Object.freeze(operations.map(operation => Object.freeze(operation))),
    blockers: Object.freeze(blockers.map(blocker => Object.freeze(blocker))),
    applicable: blockers.length === 0,
  });
}

import { digestJson } from "../storage/maintenance/canonical.ts";

/** 稳定的裁决/审计摘要：只描述计划本身，不携带任何执行许可。 */
export function renderP1MigrationPlan(plan: P1MigrationPlan) {
  const body = Object.freeze({
    contract: "m2-p1-migration-plan/r1" as const,
    operations: plan.operations,
    blockers: plan.blockers,
    applicable: plan.applicable,
  });
  return Object.freeze({ body, digest: digestJson(body) });
}
