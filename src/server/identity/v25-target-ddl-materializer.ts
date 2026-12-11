import durableCatalog from "./internal/m2-durable-catalog.json" with { type: "json" };
import { buildP1SqliteColumnContract } from "./m2-history-column-contracts.ts";
import { digestJson, sha256 } from "../storage/maintenance/canonical.ts";
import { verifySqliteTargetSchema } from "./v25-takeover-target-schema.ts";
import type { ArtifactRef } from "../storage/maintenance/types.ts";

/**
 * 独立受信转换步骤（裁决 A / Codex 2026-12-10 结论）：
 * 从已接受的冻结 M2 P1 契约，对三张"目标态"业务表确定性物化出单表 CREATE TABLE。
 *
 * 边界：
 * - 这是冻结权威契约的物化，不是手工编写 DDL，也不是 3D 工具自行推断；
 * - "外部于 3D 工具"指本步骤独立于 publishVerifiedTargetSchemas / verifySqliteTargetSchema；
 * - 只输出 DDL 与 provenance，不发布 artifact、不接触真实库、不解锁提交 B。
 *
 * fail-closed：三表之外的表、任何 catalog 无法无损表达到单表 CREATE TABLE 的结构
 * （非 BINARY collation、默认值、generated/identity、非 0 hidden、部分/延迟 UNIQUE、
 * 独立索引、未知列类型、PK 冲突）一律拒绝，不生成半成品。
 */

export const MATERIALIZER_ALGORITHM = "materialize-v25-target-ddl/r1" as const;

/** 唯一允许物化的三张目标态表。产品 v22/v25 从未实现，冻结 catalog 是其结构唯一权威源。 */
export const MATERIALIZABLE_TABLES = Object.freeze([
  "config_snapshots", "config_detach_snapshots", "config_workspace_mappings",
] as const);
export type MaterializableTable = typeof MATERIALIZABLE_TABLES[number];

export type FrozenKeyContract = {
  readonly table: string;
  readonly primaryKey: readonly string[];
  readonly uniqueKeys: readonly { readonly name: string; readonly columns: readonly string[]; readonly partial: boolean; readonly deferrable: boolean }[];
  readonly foreignKeys: readonly { readonly columns: readonly string[]; readonly targetTable: string; readonly targetColumns: readonly string[] }[];
  readonly indexes: readonly unknown[];
};
export type FrozenColumnContract = {
  readonly ordinal: number; readonly name: string; readonly declaredType: string; readonly nullable: boolean;
  readonly primaryKeyOrdinal: number; readonly hidden: number; readonly generated: null | string; readonly identity: null | string;
  readonly defaultExpression: string | null; readonly collation: string | null;
};

const keyEntries = new Map<string, FrozenKeyContract>((durableCatalog.keys as FrozenKeyContract[]).map(entry => [entry.table, entry]));
const ALLOWED_TYPES = new Set(["TEXT", "BIGINT", "INTEGER"]);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function fail(detail: string): never { throw new Error(`v25_target_ddl_materialize:${detail}`); }
function quote(name: string): string {
  if (!IDENT.test(name)) fail("unsafe_identifier");
  return `"${name}"`;
}

export interface MaterializeInput {
  readonly table: string;
  /** 真实来源 artifact 引用，由调用方从已登记 artifact 提供；本步骤不生成、不占位。 */
  readonly source: ArtifactRef;
  /** 真实来源 catalog 摘要（64 hex），由调用方提供。 */
  readonly sourceCatalogDigest: string;
}

export interface MaterializedTargetDdl {
  readonly table: MaterializableTable;
  readonly createSql: string;
  readonly provenance: {
    readonly algorithm: typeof MATERIALIZER_ALGORITHM;
    readonly algorithmDigest: string;
    readonly columnContractDigest: string;
    readonly keyContractDigest: string;
    readonly frozenUniverseDigest: string;
    readonly createSqlSha256: string;
    readonly source: ArtifactRef;
    readonly sourceCatalogDigest: string;
  };
}

/**
 * 纯验证 + 渲染：给定契约数据，fail-closed 校验后渲染单表 CREATE TABLE。
 * 导出以便用变异契约独立测试每个 fail-closed 分支，不放宽生产路径。
 */
export function validateAndRenderFrozenTargetContract(
  table: string, columns: readonly FrozenColumnContract[], key: FrozenKeyContract | undefined,
): { createSql: string; keyContractDigest: string } {
  if (!key) fail("no_frozen_key_contract");
  if (key.table !== table) fail("key_contract_table_mismatch");
  if (key.indexes.length) fail("unsupported_index_contract");

  for (let i = 0; i < columns.length; i++) {
    const c = columns[i]!;
    if (c.ordinal !== i + 1) fail("invalid_column_ordinal");
    if (!IDENT.test(c.name)) fail("unsafe_column_name");
    if (!ALLOWED_TYPES.has(c.declaredType)) fail("unsupported_column_type");
    if (c.collation !== null && c.collation !== "BINARY") fail("non_binary_collation");
    if (c.defaultExpression !== null) fail("unsupported_default_expression");
    if (c.generated !== null || c.identity !== null) fail("unsupported_generated_column");
    if (c.hidden !== 0) fail("unsupported_hidden_column");
  }

  const pkFromContract = columns.filter(c => c.primaryKeyOrdinal > 0)
    .slice().sort((a, b) => a.primaryKeyOrdinal - b.primaryKeyOrdinal).map(c => c.name);
  if (pkFromContract.length === 0) fail("missing_primary_key");
  if (key.primaryKey.length && JSON.stringify(key.primaryKey) !== JSON.stringify(pkFromContract))
    fail("primary_key_contract_conflict");

  for (const u of key.uniqueKeys) {
    if (u.partial || u.deferrable) fail("unsupported_unique_key");
    if (!u.columns.length || u.columns.some(c => !IDENT.test(c))) fail("unsafe_unique_key_columns");
  }
  for (const fk of key.foreignKeys) {
    if (!IDENT.test(fk.targetTable)) fail("unsafe_fk_target_table");
    if (fk.columns.length === 0 || fk.columns.length !== fk.targetColumns.length) fail("fk_arity_mismatch");
    if (fk.columns.some(c => !IDENT.test(c)) || fk.targetColumns.some(c => !IDENT.test(c))) fail("unsafe_fk_columns");
  }

  const defs = columns.map(c => {
    let d = `${quote(c.name)} ${c.declaredType}`;
    if (c.collation === "BINARY") d += " COLLATE BINARY";
    if (c.primaryKeyOrdinal === 0 && !c.nullable) d += " NOT NULL";
    return d;
  });
  const pk = `PRIMARY KEY (${pkFromContract.map(quote).join(",")})`;
  const uqs = key.uniqueKeys.map(u => `UNIQUE (${u.columns.map(quote).join(",")})`);
  const fks = key.foreignKeys.map(f =>
    `FOREIGN KEY (${f.columns.map(quote).join(",")}) REFERENCES ${quote(f.targetTable)} (${f.targetColumns.map(quote).join(",")})`);
  const createSql = `CREATE TABLE ${quote(table)} (\n  ${[...defs, pk, ...uqs, ...fks].join(",\n  ")}\n)`;
  return { createSql, keyContractDigest: digestJson(key) };
}

/**
 * 从冻结契约物化指定表的 CREATE TABLE，并返回完整 provenance。
 * 内置 3A 验证器自检：生成的 DDL 必须按冻结契约回读一致，否则拒绝返回。
 */
export function materializeV25TargetDdl(input: MaterializeInput): MaterializedTargetDdl {
  const { table, source, sourceCatalogDigest } = input;
  if (!(MATERIALIZABLE_TABLES as readonly string[]).includes(table)) fail("table_not_materializable");
  if (!source || typeof source.ref !== "string" || !source.ref
    || !/^[a-f0-9]{64}$/.test(source.sha256) || !/^[0-9]+$/.test(source.bytes)
    || !/^[a-f0-9]{64}$/.test(sourceCatalogDigest)) fail("invalid_provenance");

  const built = buildP1SqliteColumnContract(table as MaterializableTable);
  const { createSql, keyContractDigest } =
    validateAndRenderFrozenTargetContract(table, built.value.columns, keyEntries.get(table));
  // 自检：用 3A 验证器按冻结契约回读核对；任何不一致即 fail-closed。
  verifySqliteTargetSchema({
    contract: "m2-v25-takeover-target-schema/r1", backend: "sqlite", table, createSql,
    source, sourceCatalogDigest,
  });
  const provenance = Object.freeze({
    algorithm: MATERIALIZER_ALGORITHM,
    algorithmDigest: digestJson({ algorithm: MATERIALIZER_ALGORITHM, revision: 1 }),
    columnContractDigest: built.valueDigest,
    keyContractDigest,
    frozenUniverseDigest: "a18825bd529e22dd5b395f0416d3a26b90d5da773ea2ad4aa22efa20d7c27323",
    createSqlSha256: sha256(createSql),
    source: Object.freeze({ ...source }),
    sourceCatalogDigest,
  });
  return Object.freeze({ table: table as MaterializableTable, createSql, provenance });
}

/** 一次性物化全部三张表；逐表 fail-closed，任一失败整体拒绝。 */
export function materializeAllV25TargetDdl(input: Omit<MaterializeInput, "table">): readonly MaterializedTargetDdl[] {
  return Object.freeze(MATERIALIZABLE_TABLES.map(table => materializeV25TargetDdl({ ...input, table })));
}
