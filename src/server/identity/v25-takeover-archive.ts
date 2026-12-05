import type Database from "better-sqlite3";
import { digestJson } from "../storage/maintenance/canonical.ts";
import type { P1MigrationBlocker } from "./m2-p1-migration-plan.ts";
import type { SourceRef } from "./m2-value-contracts.ts";

type Cell = readonly ["null"] | readonly ["integer", string] | readonly ["text", string] | readonly ["blob", string] | readonly ["real64be", string];
type CapturedRow = { readonly rowid: string; readonly cells: readonly Cell[] };
type CapturedTable = { readonly table: string; readonly columns: readonly string[]; readonly rows: readonly CapturedRow[];
  readonly digest: string };

function quote(value: string): string { return `"${value.replaceAll('"', '""')}"`; }

function cell(row: readonly unknown[], index: number): Cell {
  const type = row[index * 2], value = row[index * 2 + 1];
  if (type === "null" && value === null) return ["null"];
  if (type === "integer" && typeof value === "bigint") return ["integer", value.toString()];
  if ((type === "text" || type === "blob") && typeof value === "string") return [type, value.toLowerCase()];
  if (type === "real" && typeof value === "number" && Number.isFinite(value)) {
    const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return ["real64be", bytes.toString("hex")];
  }
  throw new Error("invalid_sqlite_cell");
}

function capture(db: Database.Database, table: string, columns: readonly string[]): CapturedTable {
  if (!columns.length) throw new Error("empty_archive_columns");
  const expressions = columns.flatMap(name => [
    `typeof(${quote(name)})`,
    `CASE WHEN typeof(${quote(name)}) IN ('text','blob') THEN hex(${quote(name)}) ELSE ${quote(name)} END`,
  ]);
  const raw = db.prepare(`SELECT rowid, ${expressions.join(",")} FROM main.${quote(table)} ORDER BY rowid`)
    .raw(true).safeIntegers(true).all() as unknown[][];
  const rows = raw.map((value): CapturedRow => {
    if (typeof value[0] !== "bigint") throw new Error("invalid_archive_rowid");
    return { rowid: value[0].toString(), cells: columns.map((_, index) => cell(value, index + 1)) };
  });
  const body = { contract: "m2-v25-extra-cells/r1", table, columns, rows };
  return Object.freeze({ table, columns, rows: Object.freeze(rows), digest: digestJson(body) });
}

/**
 * 在物理变更前从真实 SQLite 读视图捕获额外列/表的 typed cells。
 * 结果只含证据，不含 DDL、不包括任何删除或写入许可。
 */
export function readSqliteV25TakeoverArchive(db: Database.Database, source: SourceRef,
  blockers: readonly P1MigrationBlocker[]) {
  const extraColumns = new Map<string, string[]>();
  const extraTables = new Set<string>();
  for (const blocker of blockers) {
    if (blocker.kind === "extra-column") {
      const list = extraColumns.get(blocker.table) ?? [];
      list.push(blocker.name); extraColumns.set(blocker.table, list);
    } else if (blocker.kind === "extra-table") extraTables.add(blocker.table);
    else if (blocker.kind !== "missing-table") throw new Error("unsupported_archive_blocker");
  }
  const columns = [...extraColumns.entries()].map(([table, names]) => capture(db, table, [...names].sort()));
  const tables = [...extraTables].sort().map(table => {
    const defined = (db.prepare(`PRAGMA main.table_xinfo(${quote(table)})`).all() as { name: string; hidden: number }[])
      .filter(column => column.hidden === 0).map(column => column.name);
    return capture(db, table, defined);
  });
  const payload = { contract: "m2-v25-takeover-archive/r1", source: Object.freeze({ ...source }),
    columns: Object.freeze(columns), tables: Object.freeze(tables) };
  return Object.freeze({ value: payload, digest: digestJson(payload) });
}
