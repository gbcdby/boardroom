import extraCatalog from "./internal/m2-durable-catalog.json" with { type: "json" };
import { F_COLUMNS } from "./internal/m2-p0-artifacts-catalog.ts";
import { M2_HISTORY_TABLES } from "./m2-history-contracts.ts";
import { digestJson } from "../storage/maintenance/canonical.ts";

type AddedColumn = { ordinal: number; name: string; declaredType: string; nullable: boolean;
  primaryKeyOrdinal: number; hidden: number; generated: null; identity: null;
  defaultExpression: string | null; collation: string | null; pgOid?: string; pgType?: string | null; pgCollation?: string | null };

const added = extraCatalog.columns as Readonly<Record<string, readonly AddedColumn[]>>;

/**
 * P1 column contract 只来自冻结的 TABLE-UNIVERSE 原始列 + 已接受的 22 迁移新增列。
 * 这里不读取活动库；调用方仍须用真实 catalog 逐项核对后才能发布。
 */
export function buildP1SqliteColumnContract(tableName: string) {
  const contract = M2_HISTORY_TABLES.find(table => table.name === tableName);
  if (!contract) throw new Error("unknown_history_table");
  const frozen = F_COLUMNS.find(([name]) => name === tableName);
  const original = frozen ?? (contract.columnsP0.length === 0 ? [tableName, []] as const : null);
  if (!original || original[1].length !== contract.columnsP0.length) throw new Error("column_contract_mismatch");
  const fixed = added[tableName] ?? [];
  type P1Column = { ordinal: number; name: string; declaredType: string; nullable: boolean;
    primaryKeyOrdinal: number; hidden: number; generated: null; identity: null;
    defaultExpression: string | null; collation: string | null };
  const columns: P1Column[] = original[1].map((column, index) => Object.freeze({
    ordinal: index + 1, name: column[0], declaredType: column[1], nullable: !column[2],
    primaryKeyOrdinal: column[3], hidden: 0, generated: null, identity: null,
    defaultExpression: column[4], collation: null,
  }));
  for (const column of fixed) columns.push(Object.freeze({
    ordinal: column.ordinal, name: column.name, declaredType: column.declaredType, nullable: column.nullable,
    primaryKeyOrdinal: column.primaryKeyOrdinal, hidden: column.hidden, generated: column.generated,
    identity: column.identity, defaultExpression: column.defaultExpression, collation: column.collation,
  }));
  if (columns.length !== contract.columnsP1.length) throw new Error("column_contract_mismatch");
  if (columns.some((column, index) => column.ordinal !== index + 1)) throw new Error("invalid_column_ordinal");
  const value = Object.freeze({ contract: "m2-pc-column-contract/r1" as const, backend: "sqlite" as const,
    stage: "schema22" as const, table: tableName, rowid: "signed-int64" as const, columns: Object.freeze(columns) });
  return Object.freeze({ value, valueDigest: digestJson(value) });
}

export function buildAllP1SqliteColumnContracts() {
  return Object.freeze(M2_HISTORY_TABLES.map(table => ({ table: table.name, ...buildP1SqliteColumnContract(table.name) })));
}
