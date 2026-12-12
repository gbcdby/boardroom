import type { DbTransaction } from "../db/driver.ts";
import durableCatalog from "./internal/m2-durable-catalog.json" with { type: "json" };

export type FrozenForeignKey = {
  readonly columns: readonly string[];
  readonly targetTable: string;
  readonly targetColumns: readonly string[];
};
export type FrozenIndex = {
  readonly name: string;
  readonly unique: boolean;
  readonly columns: readonly string[];
  readonly predicate?: { readonly column: string; readonly equals: string } | null;
};
export type FrozenKeyEntry = {
  readonly table: string;
  readonly uniqueKeys: readonly {
    readonly name: string; readonly columns: readonly string[];
    readonly partial: boolean; readonly deferrable: boolean;
  }[];
  readonly foreignKeys: readonly FrozenForeignKey[];
  readonly indexes: readonly FrozenIndex[];
};

/** 冻结 P1 键契约；create-index 与 completion r2 都以它为唯一权威源。 */
export const FROZEN_KEY_ENTRIES = durableCatalog.keys as readonly FrozenKeyEntry[];

export interface ObservedKeyView {
  readonly table: string;
  readonly uniqueKeys: readonly (readonly string[])[];
  readonly foreignKeys: readonly FrozenForeignKey[];
}
export interface MissingUniqueKeyView { readonly table: string; readonly columns: readonly string[] }
export interface MissingForeignKeyView extends FrozenForeignKey { readonly table: string }
export interface FkCheckViolation {
  readonly table: string; readonly rowid: number | null; readonly parent: string; readonly fkid: number;
}
export interface FkCheckError { readonly table: string; readonly message: string }

/** 迁移后真实库的键观察：用于 completion r2 的包含性判定与机械豁免。 */
export interface V25KeyObservation {
  readonly tables: readonly string[];
  readonly observed: readonly ObservedKeyView[];
  readonly missingUniqueKeys: readonly MissingUniqueKeyView[];
  readonly missingForeignKeys: readonly MissingForeignKeyView[];
  readonly checkedTables: readonly string[];
  readonly fkCheckViolations: readonly FkCheckViolation[];
  readonly fkCheckErrors: readonly FkCheckError[];
}

function quote(value: string): string { return `"${value.replaceAll('"', '""')}"`; }

/** 只有 unique、非 partial、origin 为 u/c 的索引才能满足外键父键。create-index 与 completion 共用同一判据。 */
export function isParentKeyIndex(row: { readonly unique: number; readonly partial: number; readonly origin: string }): boolean {
  return row.unique === 1 && row.partial === 0 && (row.origin === "u" || row.origin === "c");
}
/** 按 seqno 还原唯一键列序；rowid/表达式等非 key 项不参与。 */
export function orderedKeyColumns(items: readonly { readonly seqno: number; readonly key: number; readonly name: string | null }[]): readonly string[] {
  return Object.freeze(items.filter(item => item.key === 1)
    .sort((left, right) => left.seqno - right.seqno).map(item => item.name ?? ""));
}

function sameColumns(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}
function sameForeignKey(left: FrozenForeignKey, right: FrozenForeignKey): boolean {
  return sameColumns(left.columns, right.columns) && left.targetTable === right.targetTable
    && sameColumns(left.targetColumns, right.targetColumns);
}

async function observedUniqueKeys(tx: DbTransaction, table: string): Promise<readonly (readonly string[])[]> {
  const indexes = await tx.query<{ name: string; unique: number; origin: string; partial: number }>(
    `PRAGMA main.index_list(${quote(table)})`);
  const result: (readonly string[])[] = [];
  for (const index of indexes) {
    if (!isParentKeyIndex(index)) continue;
    const items = await tx.query<{ seqno: number; key: number; name: string | null }>(
      `PRAGMA main.index_xinfo(${quote(index.name)})`);
    result.push(orderedKeyColumns(items));
  }
  return Object.freeze(result);
}

async function observedForeignKeys(tx: DbTransaction, table: string): Promise<readonly FrozenForeignKey[]> {
  const rows = await tx.query<{ id: number; seq: number; table: string; from: string; to: string | null }>(
    `PRAGMA main.foreign_key_list(${quote(table)})`);
  const grouped = new Map<number, { seq: number; from: string; to: string | null; table: string }[]>();
  for (const row of rows) {
    const list = grouped.get(row.id) ?? [];
    list.push({ seq: row.seq, from: row.from, to: row.to, table: row.table });
    grouped.set(row.id, list);
  }
  const result: FrozenForeignKey[] = [];
  for (const list of grouped.values()) {
    list.sort((left, right) => left.seq - right.seq);
    result.push(Object.freeze({
      columns: Object.freeze(list.map(item => item.from)),
      targetTable: list[0]!.table,
      targetColumns: Object.freeze(list.map(item => item.to ?? "")),
    }));
  }
  return Object.freeze(result);
}

/**
 * 事务内回读真实键：唯一键按有序列元组、外键按（列、目标表、目标列）比对冻结 catalog。
 * 缺失 FK 与 partial 索引不在这里补齐，只登记为 completion proof 的机械豁免。
 * 仅对没有缺失 FK 的表做 foreign_key_check，避免父表不在本次范围内的表把检查变成错误。
 */
export async function collectV25KeyObservation(tx: DbTransaction): Promise<V25KeyObservation> {
  const tables = (await tx.query<{ name: string }>(
    "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
    .map(row => row.name);
  const observed: ObservedKeyView[] = [];
  for (const table of tables) {
    observed.push(Object.freeze({
      table, uniqueKeys: await observedUniqueKeys(tx, table), foreignKeys: await observedForeignKeys(tx, table),
    }));
  }
  const byTable = new Map(observed.map(view => [view.table, view]));
  const missingUniqueKeys: MissingUniqueKeyView[] = [];
  const missingForeignKeys: MissingForeignKeyView[] = [];
  for (const entry of FROZEN_KEY_ENTRIES) {
    const view = byTable.get(entry.table);
    if (!view) continue;
    for (const unique of entry.uniqueKeys) {
      if (unique.partial || unique.deferrable) continue;
      if (!view.uniqueKeys.some(columns => sameColumns(columns, unique.columns)))
        missingUniqueKeys.push(Object.freeze({ table: entry.table, columns: Object.freeze([...unique.columns]) }));
    }
    for (const foreignKey of entry.foreignKeys) {
      if (!view.foreignKeys.some(observedKey => sameForeignKey(observedKey, foreignKey)))
        missingForeignKeys.push(Object.freeze({ table: entry.table, columns: Object.freeze([...foreignKey.columns]),
          targetTable: foreignKey.targetTable, targetColumns: Object.freeze([...foreignKey.targetColumns]) }));
    }
  }
  const exemptTables = new Set(missingForeignKeys.map(item => item.table));
  const checkedTables = tables.filter(table => !exemptTables.has(table));
  const fkCheckViolations: FkCheckViolation[] = [];
  const fkCheckErrors: FkCheckError[] = [];
  for (const table of checkedTables) {
    try {
      const rows = await tx.query<{ rowid: number | null; parent: string; fkid: number }>(
        `PRAGMA main.foreign_key_check(${quote(table)})`);
      for (const row of rows) fkCheckViolations.push(Object.freeze({
        table, rowid: row.rowid, parent: row.parent, fkid: row.fkid,
      }));
    } catch (error) {
      fkCheckErrors.push(Object.freeze({ table, message: error instanceof Error ? error.message : String(error) }));
    }
  }
  return Object.freeze({
    tables: Object.freeze(tables), observed: Object.freeze(observed),
    missingUniqueKeys: Object.freeze(missingUniqueKeys), missingForeignKeys: Object.freeze(missingForeignKeys),
    checkedTables: Object.freeze(checkedTables),
    fkCheckViolations: Object.freeze(fkCheckViolations), fkCheckErrors: Object.freeze(fkCheckErrors),
  });
}
