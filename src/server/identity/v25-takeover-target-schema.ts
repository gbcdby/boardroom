import Database from "better-sqlite3";
import { z } from "zod";
import durableCatalog from "./internal/m2-durable-catalog.json" with { type: "json" };
import { digestJson, sha256 } from "../storage/maintenance/canonical.ts";
import { buildP1SqliteColumnContract } from "./m2-history-column-contracts.ts";
import { FROZEN_P1_UNIVERSE_DIGEST, type ArtifactRef } from "./v25-takeover-migration.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const artifactRefSchema = z.object({ ref: z.string().min(1), sha256: hash, bytes: z.string().regex(/^(0|[1-9][0-9]*)$/) }).strict();

export const targetSchemaInputSchema = z.object({
  contract: z.literal("m2-v25-takeover-target-schema/r1"),
  backend: z.literal("sqlite"),
  table: z.string().min(1).max(4096),
  createSql: z.string().min(1).max(262144),
  source: artifactRefSchema,
  sourceCatalogDigest: hash,
}).strict();

export type V25TargetSchemaInput = {
  readonly contract: "m2-v25-takeover-target-schema/r1";
  readonly backend: "sqlite";
  readonly table: string;
  readonly createSql: string;
  readonly source: ArtifactRef;
  readonly sourceCatalogDigest: string;
};

type KeyEntry = {
  readonly table: string;
  readonly primaryKey: readonly string[];
  readonly uniqueKeys: readonly { readonly name: string; readonly columns: readonly string[]; readonly partial: boolean; readonly deferrable: boolean }[];
  readonly foreignKeys: readonly { readonly columns: readonly string[]; readonly targetTable: string; readonly targetColumns: readonly string[] }[];
  readonly indexes: readonly unknown[];
};

const keyEntries = new Map<string, KeyEntry>((durableCatalog.keys as KeyEntry[]).map(entry => [entry.table, entry]));

function quote(name: string): string { return `"${name.replaceAll('"', '""')}"`; }

/** 去掉 SQL 注释与字符串字面量，避免 COLLATE 检测被 `COLLATE"NOCASE"` 之类绕过。 */
function stripSqlLiterals(sql: string): string {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/`(?:[^`]|``)*`/g, "``").replace(/\[[^\]]*\]/g, "[]");
}

function mismatch(detail: string): never { throw new Error(`target_schema_mismatch:${detail}`); }

type ObservedColumn = {
  readonly cid: number; readonly name: string; readonly type: string; readonly notnull: number;
  readonly dflt: string | null; readonly pk: number; readonly hidden: number;
};

function readObserved(db: Database.Database, table: string) {
  const columns = (db.prepare(`PRAGMA table_xinfo(${quote(table)})`).all() as {
    cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number;
  }[]).map(row => Object.freeze({
    cid: row.cid, name: row.name, type: row.type, notnull: row.notnull,
    dflt: row.dflt_value, pk: row.pk, hidden: row.hidden,
  }));
  const indexes = (db.prepare(`PRAGMA index_list(${quote(table)})`).all() as {
    seq: number; name: string; unique: number; origin: string; partial: number;
  }[]).map(row => {
    const items = (db.prepare(`PRAGMA index_xinfo(${quote(row.name)})`).all() as {
      seqno: number; cid: number; name: string | null; key: number;
    }[]).filter(item => item.key === 1).sort((a, b) => a.seqno - b.seqno).map(item => item.name ?? "");
    return Object.freeze({ name: row.name, origin: row.origin, unique: row.unique, partial: row.partial, columns: Object.freeze(items) });
  });
  const foreignKeys = (db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all() as {
    id: number; seq: number; table: string; from: string; to: string;
  }[]);
  const fkGroups = new Map<number, { targetTable: string; from: string[]; to: string[] }>();
  for (const row of [...foreignKeys].sort((a, b) => a.id - b.id || a.seq - b.seq)) {
    const group = fkGroups.get(row.id) ?? { targetTable: row.table, from: [], to: [] };
    group.from.push(row.from); group.to.push(row.to); fkGroups.set(row.id, group);
  }
  return Object.freeze({
    columns: Object.freeze(columns),
    indexes: Object.freeze(indexes),
    foreignKeys: Object.freeze([...fkGroups.values()].map(group => Object.freeze({
      targetTable: group.targetTable, columns: Object.freeze(group.from), targetColumns: Object.freeze(group.to),
    }))),
  });
}

/** 保留列序比较：UNIQUE/索引的列顺序属于冻结契约的一部分，不能归一化掉。 */
function signature(items: readonly (readonly string[])[]): string {
  return JSON.stringify(items.map(item => [...item]).sort());
}

/**
 * 核对受信来源提供的单表 CREATE TABLE 是否与冻结 P1 基准一致。
 * 只执行一条 CREATE TABLE，不生成也不推断任何 DDL；CHECK 等 catalog 不表达的语义由来源 digest 负责。
 */
export function verifySqliteTargetSchema(input: V25TargetSchemaInput) {
  const parsed = targetSchemaInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("invalid_v25_target_schema_input");
  const value = parsed.data;
  const checkSql = stripSqlLiterals(value.createSql);
  if (/\bCOLLATE\b(?![ \t\r\n]+BINARY\b)/i.test(checkSql)) mismatch("non_binary_collation");
  const sql = value.createSql.trim();
  if (!/^CREATE\s+TABLE\b/i.test(sql) || /;/.test(sql.slice(0, -1))) mismatch("not_single_create_table");

  const db = new Database(":memory:");
  try {
    db.exec(sql);
    const objects = db.prepare("SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all() as { type: string; name: string }[];
    if (objects.length !== 1 || objects[0]!.type !== "table" || objects[0]!.name !== value.table) mismatch("unexpected_schema_object");

    const key = keyEntries.get(value.table);
    if (!key) mismatch("no_frozen_key_contract");
    // 部分/独立索引不在单表 CREATE TABLE 的表达范围内；存在时必须拒绝，避免静默丢失冻结约束。
    if (key.indexes.length) mismatch("unsupported_index_contract");
    const frozen = buildP1SqliteColumnContract(value.table).value;
    const observed = readObserved(db, value.table);

    if (observed.columns.length !== frozen.columns.length) mismatch("column_count");
    for (let i = 0; i < frozen.columns.length; i++) {
      const want = frozen.columns[i]!, got = observed.columns[i] as ObservedColumn | undefined;
      if (!got || got.cid !== i || got.name !== want.name) mismatch(`column_name:${i}`);
      if (got.type !== want.declaredType) mismatch(`column_type:${want.name}`);
      if (got.hidden !== want.hidden) mismatch(`column_hidden:${want.name}`);
      if (got.pk !== want.primaryKeyOrdinal) mismatch(`column_pk:${want.name}`);
      if (got.dflt !== want.defaultExpression) mismatch(`column_default:${want.name}`);
      const observedNotNull = got.notnull === 1 || got.pk > 0;
      if (observedNotNull !== !want.nullable) mismatch(`column_nullable:${want.name}`);
    }

    // 列契约来自冻结 TABLE-UNIVERSE，是 PK 的权威来源；key catalog 的 primaryKey 仅作交叉核对。
    // 三张表（agent_runtime_bindings / agent_runner_states / agent_runtime_members）key.primaryKey 为空，
    // 不能据此否定冻结列契约的 PK；但若 key 显式声明了不同 PK，则两份冻结数据冲突，必须拒绝。
    const pkFromCatalog = frozen.columns.filter(column => column.primaryKeyOrdinal > 0)
      .slice().sort((a, b) => a.primaryKeyOrdinal - b.primaryKeyOrdinal).map(column => column.name);
    const pkObserved = observed.columns.filter(column => column.pk > 0)
      .slice().sort((a, b) => a.pk - b.pk).map(column => column.name);
    if (JSON.stringify(pkObserved) !== JSON.stringify(pkFromCatalog)) mismatch("primary_key");
    if (key.primaryKey.length && JSON.stringify(key.primaryKey) !== JSON.stringify(pkFromCatalog))
      mismatch("primary_key_contract_conflict");

    const uniqueCatalog = key.uniqueKeys.filter(item => !item.partial && !item.deferrable).map(item => item.columns as readonly string[]);
    const uniqueObserved = observed.indexes.filter(index => index.origin === "u" && index.unique === 1 && index.partial === 0).map(index => index.columns);
    if (signature(uniqueCatalog) !== signature(uniqueObserved)) mismatch("unique_keys");

    const fkCatalog = key.foreignKeys.map(item => [item.columns, item.targetColumns] as const);
    const fkObserved = observed.foreignKeys.map(item => [item.columns, item.targetColumns] as const);
    const fkSig = (items: readonly (readonly [readonly string[], readonly string[]])[]) =>
      JSON.stringify(items.map(([from, to]) => [from.join(","), to.join(",")]).sort());
    if (fkSig(fkCatalog) !== fkSig(fkObserved)) mismatch("foreign_keys");

    const payload = Object.freeze({
      contract: value.contract, backend: value.backend, table: value.table,
      createSql: sql, createSqlSha256: sha256(sql),
      frozenUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST,
      frozenColumnContractDigest: digestJson(frozen),
      frozenKeyContractDigest: digestJson(key),
      observedCatalogDigest: digestJson(observed),
      source: Object.freeze({ ...value.source }), sourceCatalogDigest: value.sourceCatalogDigest,
    });
    const envelope = Object.freeze({ formatVersion: 1 as const, kind: "v25-takeover-target-schema" as const, payload });
    return Object.freeze({ envelope, digest: digestJson(envelope) });
  } finally { db.close(); }
}
