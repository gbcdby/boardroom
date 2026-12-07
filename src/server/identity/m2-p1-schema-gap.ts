export interface P1ColumnView {
  readonly name: string;
  readonly declaredType: string;
}

export interface P1TableView {
  readonly table: string;
  readonly columns: readonly P1ColumnView[];
}

export interface P1SchemaDivergence {
  readonly table: string;
  readonly expectedCount: number;
  readonly actualCount: number;
  readonly missing: readonly string[];
  readonly extra: readonly string[];
  readonly reordered: boolean;
}

/** 纯比较：冻结 P1 列合同 vs 同一时刻真实 catalog；不决定迁移或修复动作。 */
export function compareP1Schema(expected: readonly P1TableView[], actual: readonly P1TableView[]): readonly P1SchemaDivergence[] {
  const byName = new Map(actual.map(item => [item.table, item]));
  const result: P1SchemaDivergence[] = [];
  for (const want of expected) {
    const have = byName.get(want.table);
    const actualNames = have?.columns.map(column => column.name) ?? [];
    const expectedNames = want.columns.map(column => column.name);
    const missing = expectedNames.filter(name => !actualNames.includes(name));
    const extra = actualNames.filter(name => !expectedNames.includes(name));
    const reordered = missing.length === 0 && extra.length === 0
      && expectedNames.some((name, index) => actualNames[index] !== name);
    if (!have || missing.length || extra.length || reordered) result.push({
      table: want.table, expectedCount: expectedNames.length, actualCount: actualNames.length,
      missing, extra, reordered,
    });
  }
  return result;
}

/** 实际库里存在但冻结 P1 未登记的表；不得在比较中被静默忽略。 */
export function findP1ExtraTables(expected: readonly P1TableView[], actual: readonly P1TableView[]): readonly string[] {
  const expectedNames = new Set(expected.map(item => item.table));
  return actual.filter(item => !expectedNames.has(item.table)).map(item => item.table).sort();
}
