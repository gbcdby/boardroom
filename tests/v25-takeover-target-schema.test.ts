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
  const pk = key.primaryKey.length ? [`PRIMARY KEY (${key.primaryKey.map(q).join(",")})`] : [];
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
