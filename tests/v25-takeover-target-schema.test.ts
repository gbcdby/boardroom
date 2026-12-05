import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "../src/server/storage/maintenance/canonical.ts";
import durableCatalog from "../src/server/identity/internal/m2-durable-catalog.json" with { type: "json" };
import { buildP1SqliteColumnContract } from "../src/server/identity/m2-history-column-contracts.ts";
import { FROZEN_P1_UNIVERSE_DIGEST } from "../src/server/identity/v25-takeover-migration.ts";
import { verifySqliteTargetSchema } from "../src/server/identity/v25-takeover-target-schema.ts";

type KeyEntry = {
  table: string;
  primaryKey: string[];
  uniqueKeys: { name: string; columns: string[]; partial: boolean; deferrable: boolean }[];
  foreignKeys: { columns: string[]; targetTable: string; targetColumns: string[] }[];
  indexes: unknown[];
};
const keyMap = new Map((durableCatalog.keys as KeyEntry[]).map(entry => [entry.table, entry]));
const h = "a".repeat(64);
const source = { ref: "m2/accepted-physical-schema", sha256: h, bytes: "256" };
const sourceCatalogDigest = digestJson({ frozen: FROZEN_P1_UNIVERSE_DIGEST });

function q(name: string): string { return `"${name.replaceAll('"', '""')}"`; }

/** 测试夹具：按冻结列契约 + key 契约生成一张表的权威 DDL，模拟受信来源提供的 CREATE TABLE。 */
function authoritativeDdl(table: string): string {
  const columns = buildP1SqliteColumnContract(table).value.columns;
  const key = keyMap.get(table);
  if (!key) throw new Error("fixture_no_key");
  const defs = columns.map(c => {
    let d = `${q(c.name)} ${c.declaredType}`;
    if (c.collation === "BINARY") d += " COLLATE BINARY";
    if (c.defaultExpression !== null) d += ` DEFAULT ${c.defaultExpression}`;
    if (c.primaryKeyOrdinal === 0 && !c.nullable) d += " NOT NULL";
    return d;
  });
  const pkColumns = columns.filter(c => c.primaryKeyOrdinal > 0)
    .slice().sort((a, b) => a.primaryKeyOrdinal - b.primaryKeyOrdinal).map(c => c.name);
  const pk = pkColumns.length ? [`PRIMARY KEY (${pkColumns.map(q).join(",")})`] : [];
  const uqs = key.uniqueKeys.filter(u => !u.partial && !u.deferrable).map(u => `UNIQUE (${u.columns.map(q).join(",")})`);
  const fks = key.foreignKeys.map(f => `FOREIGN KEY (${f.columns.map(q).join(",")}) REFERENCES ${q(f.targetTable)} (${f.targetColumns.map(q).join(",")})`);
  return `CREATE TABLE ${q(table)} (\n  ${[...defs, ...pk, ...uqs, ...fks].join(",\n  ")}\n)`;
}

const input = (table: string, createSql: string) => ({
  contract: "m2-v25-takeover-target-schema/r1" as const, backend: "sqlite" as const,
  table, createSql, source, sourceCatalogDigest,
});

test("V25TS-01: 冻结契约表在权威 DDL 下通过验证并生成稳定 digest", () => {
  for (const table of ["agent_profiles", "agent_profile_versions", "group_bindings", "config_snapshots", "config_detach_snapshots", "config_workspace_mappings"]) {
    const ddl = authoritativeDdl(table);
    const built = verifySqliteTargetSchema(input(table, ddl));
    assert.equal(built.envelope.kind, "v25-takeover-target-schema");
    assert.equal(built.envelope.payload.table, table);
    assert.equal(built.envelope.payload.frozenUniverseDigest, FROZEN_P1_UNIVERSE_DIGEST);
    assert.match(built.envelope.payload.createSqlSha256, /^[a-f0-9]{64}$/);
    assert.match(built.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(verifySqliteTargetSchema(input(table, ddl)).digest, built.digest);
  }
});

test("V25TS-02: 类型/可空性/缺列/缺 UNIQUE/缺 FK/非建表语句一律拒绝", () => {
  const ddl = authoritativeDdl("agent_profiles");
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", ddl.replace("agent_id\" TEXT", "agent_id\" INTEGER"))), /column_type/);
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", ddl.replace("\"current_revision\" BIGINT NOT NULL", "\"current_revision\" BIGINT"))), /column_nullable/);
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", ddl.replace(/,\n  "compat_runtime_revision" BIGINT/, ""))), /column_count/);
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", ddl.replace(/,\n  UNIQUE \("legacy_runtime_id"\)/, ""))), /unique_keys/);
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", ddl.replace(/,\n  FOREIGN KEY \("legacy_runtime_id"\) REFERENCES "agent_runtimes" \("id"\)/, ""))), /foreign_keys/);
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", "DROP TABLE agent_profiles")), /not_single_create_table/);
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", ddl + "; CREATE TABLE x (id INTEGER)")), /not_single_create_table/);
});

test("V25TS-03: 非冻结表与非 BINARY collation 拒绝", () => {
  assert.throws(() => verifySqliteTargetSchema(input("no_such_table", "CREATE TABLE no_such_table (id INTEGER)")), /no_frozen_key_contract/);
  const ddl = authoritativeDdl("agent_profiles").replace('"agent_id" TEXT COLLATE BINARY', '"agent_id" TEXT COLLATE NOCASE');
  assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", ddl)), /non_binary_collation/);
});

test("V25TS-04: collation 绕过（无空格/注释/其他引号）一律拒绝", () => {
  const ddl = authoritativeDdl("agent_profiles");
  const variants = [
    ddl.replace('COLLATE BINARY', 'COLLATE"NOCASE"'),
    ddl.replace('COLLATE BINARY', 'COLLATE/*x*/NOCASE'),
    ddl.replace('COLLATE BINARY', 'COLLATE\nRTRIM'),
  ];
  for (const variant of variants) {
    assert.throws(() => verifySqliteTargetSchema(input("agent_profiles", variant)), /non_binary_collation/);
  }
});

test("V25TS-05: PK 数据冲突/带独立索引契约的表被明确拒绝而非静默误判", () => {
  // agent_runtime_bindings 带 partial index 契约，单表 CREATE TABLE 无法表达，必须显式拒绝。
  const withIndex = ["agent_runtime_bindings"];
  for (const table of withIndex) {
    assert.throws(() => verifySqliteTargetSchema(input(table, authoritativeDdl(table))), /unsupported_index_contract/);
  }
  // agent_runner_states / agent_runtime_members 的 key.primaryKey 为空，但列契约声明了 PK；
  // 二者不冲突（空即未覆盖），应按冻结列契约 PK 正常通过验证。
  for (const table of ["agent_runner_states", "agent_runtime_members"]) {
    const built = verifySqliteTargetSchema(input(table, authoritativeDdl(table)));
    assert.equal(built.envelope.payload.table, table);
  }
});

test("V25TS-06: 含独立/部分索引契约的表拒绝，UNIQUE 列序敏感", () => {
  assert.throws(() => verifySqliteTargetSchema(input("agent_runtime_bindings", authoritativeDdl("agent_runtime_bindings"))), /unsupported_index_contract/);
  const ddl = authoritativeDdl("agent_profile_versions");
  const swapped = ddl.replace('UNIQUE ("agent_id","revision","content_digest")', 'UNIQUE ("content_digest","revision","agent_id")');
  assert.notEqual(swapped, ddl);
  assert.throws(() => verifySqliteTargetSchema(input("agent_profile_versions", swapped)), /unique_keys/);
});
