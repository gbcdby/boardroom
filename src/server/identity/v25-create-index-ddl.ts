import type Database from "better-sqlite3";
import durableCatalog from "./internal/m2-durable-catalog.json" with { type: "json" };
import { digestJson, sha256 } from "../storage/maintenance/canonical.ts";

type KeyEntry = {
  readonly table: string;
  readonly uniqueKeys: readonly {
    readonly name: string; readonly columns: readonly string[];
    readonly partial: boolean; readonly deferrable: boolean;
  }[];
};
const KEYS = durableCatalog.keys as readonly KeyEntry[];

function validate(value: string, subject: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error(`invalid_${subject}`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error(`invalid_${subject}`);
}
function quote(value: string): string { return `"${value}"`; }

export function buildV25CreateIndexDdl(input: { readonly table: string; readonly columns: readonly string[] }) {
  validate(input.table, "table");
  if (!Array.isArray(input.columns) || input.columns.length === 0 || input.columns.length > 32)
    throw new Error("invalid_index_columns");
  for (const column of input.columns) validate(column, "column");
  const name = `m2_p1_uq_${input.table}_${digestJson(input.columns).slice(0, 16)}`;
  const sql = `CREATE UNIQUE INDEX ${quote(name)} ON ${quote(input.table)} (${input.columns.map(quote).join(",")})`;
  if (/;|--|\/\*/.test(sql)) throw new Error("unsafe_ddl");
  const body = Object.freeze({ contract: "m2-v25-create-index-ddl/r1" as const,
    table: input.table, columns: Object.freeze([...input.columns]), name, sql });
  return Object.freeze({ body, digest: digestJson(body), sql, sqlDigest: sha256(sql) });
}

export interface MissingUniqueKey {
  readonly table: string; readonly columns: readonly string[]; readonly sql: string; readonly digest: string;
}

function observedIndexes(db: Database.Database, table: string): readonly (readonly string[])[] {
  const rows = db.prepare(`PRAGMA index_list(${quote(table)})`).all() as {
    readonly name: string; readonly unique: number; readonly origin: string; readonly partial: number;
  }[];
  return rows.filter(row => row.unique === 1 && row.partial === 0
    && (row.origin === "u" || row.origin === "c")).map(row => {
    const items = db.prepare(`PRAGMA index_xinfo(${quote(row.name)})`).all() as {
      readonly seqno: number; readonly key: number; readonly name: string | null;
    }[];
    return Object.freeze(items.filter(item => item.key === 1).sort((a, b) => a.seqno - b.seqno).map(item => item.name ?? ""));
  });
}

/** 按列元组比对冻结 uniqueKeys 与库内真实唯一键。 */
export function findMissingUniqueKeys(db: Database.Database, exemptTables: readonly string[]): readonly MissingUniqueKey[] {
  const exempt = new Set(exemptTables);
  const tables = (db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { readonly name: string }[])
    .map(row => row.name);
  const result: MissingUniqueKey[] = [];
  for (const key of KEYS) {
    // exemptTables：本次由 target schema DDL 建表/重建的表，其唯一键随 DDL 一起落地，不重复创建。
    if (exempt.has(key.table) || !tables.includes(key.table)) continue;
    const observed = observedIndexes(db, key.table);
    for (const unique of key.uniqueKeys) {
      if (unique.partial || unique.deferrable) continue;
      const columns = Object.freeze([...unique.columns]);
      if (observed.some(row => row.length === columns.length && row.every((name, index) => name === columns[index]))) continue;
      const built = buildV25CreateIndexDdl({ table: key.table, columns });
      result.push({ table: key.table, columns, sql: built.sql, digest: built.sqlDigest });
    }
  }
  return Object.freeze(result);
}
