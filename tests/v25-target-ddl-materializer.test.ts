import assert from "node:assert/strict";
import test from "node:test";
import durableCatalog from "../src/server/identity/internal/m2-durable-catalog.json" with { type: "json" };
import {
  MATERIALIZABLE_TABLES, MATERIALIZER_ALGORITHM, materializeV25TargetDdl, materializeAllV25TargetDdl,
  validateAndRenderFrozenTargetContract,
  type FrozenColumnContract, type FrozenKeyContract,
} from "../src/server/identity/v25-target-ddl-materializer.ts";
import { buildP1SqliteColumnContract } from "../src/server/identity/m2-history-column-contracts.ts";
import { publishVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-publisher.ts";
import { loadVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-loader.ts";
import { digestJson, sha256 } from "../src/server/storage/maintenance/canonical.ts";

const source = { ref: "m2/accepted-schema", sha256: "a".repeat(64), bytes: "256" };
const sourceCatalogDigest = "b".repeat(64);
const TABLE = "config_snapshots";
const realColumns = () => buildP1SqliteColumnContract(TABLE).value.columns as readonly FrozenColumnContract[];
const realKey = () => (durableCatalog.keys as FrozenKeyContract[]).find(k => k.table === TABLE)!;

function mockStore() {
  const objects = new Map<string, unknown>();
  return {
    objects,
    async putJson(kind: string, body: unknown) {
      const digest = digestJson(body);
      const ref = `snapshots/${digest}/${kind}.json`;
      objects.set(ref, body);
      return { ref, sha256: digest, bytes: String(Buffer.byteLength(JSON.stringify(body))) };
    },
    async confirmDurable(_ref: unknown) {},
    async resolveJsonRef(kind: string, digest: string) {
      const ref = `snapshots/${digest}/${kind}.json`;
      if (!objects.has(ref)) throw new Error("not_found");
      return { ref, sha256: digest, bytes: "1" };
    },
    async readJson(ref: { ref: string }, _kind: string) { return objects.get(ref.ref); },
  };
}

test("V25MAT-01: 三表物化的 createSql 与全部 provenance 字段真实绑定", () => {
  for (const table of MATERIALIZABLE_TABLES) {
    const m = materializeV25TargetDdl({ table, source, sourceCatalogDigest });
    assert.equal(m.table, table);
    assert.match(m.createSql, /^CREATE TABLE "/);
    assert.equal((m.createSql.match(/CREATE TABLE/g) ?? []).length, 1);
    // createSqlSha256 必须由实际 createSql 计算得出，不能自证
    assert.equal(m.provenance.createSqlSha256, sha256(m.createSql));
    // 契约 digest 必须等于真实冻结契约的 digest
    const built = buildP1SqliteColumnContract(table);
    assert.equal(m.provenance.columnContractDigest, built.valueDigest);
    const key = (durableCatalog.keys as FrozenKeyContract[]).find(k => k.table === table)!;
    assert.equal(m.provenance.keyContractDigest, digestJson(key));
    // 算法与 universe digest
    assert.equal(m.provenance.algorithm, MATERIALIZER_ALGORITHM);
    assert.equal(m.provenance.algorithmDigest, digestJson({ algorithm: MATERIALIZER_ALGORITHM, revision: 1 }));
    assert.equal(m.provenance.frozenUniverseDigest, "a18825bd529e22dd5b395f0416d3a26b90d5da773ea2ad4aa22efa20d7c27323");
    // source 引用逐字段绑定，禁止占位
    assert.equal(m.provenance.source.ref, source.ref);
    assert.equal(m.provenance.source.sha256, source.sha256);
    assert.equal(m.provenance.source.bytes, source.bytes);
    assert.equal(m.provenance.sourceCatalogDigest, sourceCatalogDigest);
  }
});

test("V25MAT-02: 物化确定性——同输入两次结果逐字节一致，digest 稳定", () => {
  for (const table of MATERIALIZABLE_TABLES) {
    const a = materializeV25TargetDdl({ table, source, sourceCatalogDigest });
    const b = materializeV25TargetDdl({ table, source, sourceCatalogDigest });
    assert.equal(a.createSql, b.createSql);
    assert.equal(digestJson(a.provenance), digestJson(b.provenance));
  }
});

test("V25MAT-03: 非白名单表 / 坏 provenance 一律 fail-closed", () => {
  assert.throws(() => materializeV25TargetDdl({ table: "agent_profiles", source, sourceCatalogDigest }), /table_not_materializable/);
  assert.throws(() => materializeV25TargetDdl({ table: TABLE, source: { ...source, sha256: "bad" }, sourceCatalogDigest }), /invalid_provenance/);
  assert.throws(() => materializeV25TargetDdl({ table: TABLE, source, sourceCatalogDigest: "bad" }), /invalid_provenance/);
  assert.throws(() => materializeV25TargetDdl({ table: TABLE, source: { ...source, bytes: "bad" }, sourceCatalogDigest }), /invalid_provenance/);
});

test("V25MAT-04: 结构 fail-closed 分支经变异契约逐项触发", () => {
  const baseCols = realColumns(), baseKey = realKey();
  const mutateCol = (i: number, patch: Partial<FrozenColumnContract>) =>
    baseCols.map((c, idx) => idx === i ? { ...c, ...patch } : c);
  const render = (cols: readonly FrozenColumnContract[], key: FrozenKeyContract | undefined) =>
    validateAndRenderFrozenTargetContract(TABLE, cols, key);

  assert.throws(() => render(baseCols, { ...baseKey, table: "other" }), /key_contract_table_mismatch/);
  assert.throws(() => render(baseCols, { ...baseKey, indexes: [{}] }), /unsupported_index_contract/);
  assert.throws(() => render(mutateCol(0, { ordinal: 99 }), baseKey), /invalid_column_ordinal/);
  assert.throws(() => render(mutateCol(0, { name: "bad-name" }), baseKey), /unsafe_column_name/);
  assert.throws(() => render(mutateCol(0, { declaredType: "BLOB" }), baseKey), /unsupported_column_type/);
  assert.throws(() => render(mutateCol(0, { collation: "NOCASE" }), baseKey), /non_binary_collation/);
  assert.throws(() => render(mutateCol(0, { defaultExpression: "'x'" }), baseKey), /unsupported_default_expression/);
  assert.throws(() => render(mutateCol(0, { generated: "always" as never }), baseKey), /unsupported_generated_column/);
  assert.throws(() => render(mutateCol(0, { identity: "x" as never }), baseKey), /unsupported_generated_column/);
  assert.throws(() => render(mutateCol(0, { hidden: 1 }), baseKey), /unsupported_hidden_column/);
  assert.throws(() => render(baseCols.map(c => ({ ...c, primaryKeyOrdinal: 0 })), baseKey), /missing_primary_key/);
  assert.throws(() => render(baseCols, { ...baseKey, primaryKey: ["agent_id"] }), /primary_key_contract_conflict/);
  assert.throws(() => render(baseCols, { ...baseKey, uniqueKeys: baseKey.uniqueKeys.map((u, i) => i === 0 ? { ...u, partial: true } : u) }), /unsupported_unique_key/);
  assert.throws(() => render(baseCols, { ...baseKey, uniqueKeys: baseKey.uniqueKeys.map((u, i) => i === 0 ? { ...u, deferrable: true } : u) }), /unsupported_unique_key/);
  assert.throws(() => render(baseCols, { ...baseKey, uniqueKeys: [{ ...baseKey.uniqueKeys[0]!, columns: [] }] }), /unsafe_unique_key_columns/);
  assert.throws(() => render(baseCols, { ...baseKey, foreignKeys: [{ columns: ["id"], targetTable: "bad-table", targetColumns: ["id"] }] }), /unsafe_fk_target_table/);
  assert.throws(() => render(baseCols, { ...baseKey, foreignKeys: [{ columns: ["id", "agent_id"], targetTable: "agents", targetColumns: ["id"] }] }), /fk_arity_mismatch/);
  assert.throws(() => render(baseCols, undefined), /no_frozen_key_contract/);
});

test("V25MAT-05: 生成的 DDL 能经 3D 发布并被 3C 装载器消费（端到端物化→发布→装载）", async () => {
  const store = mockStore();
  const materialized = materializeAllV25TargetDdl({ source, sourceCatalogDigest });
  assert.equal(materialized.length, 3);
  const published = await publishVerifiedTargetSchemas(store as never, source, sourceCatalogDigest,
    materialized.map(m => ({ table: m.table, createSql: m.createSql })));
  assert.equal(published.length, 3);
  for (let i = 0; i < materialized.length; i++) {
    assert.equal(published[i]!.createSqlSha256, materialized[i]!.provenance.createSqlSha256);
  }
  const loaded = await loadVerifiedTargetSchemas(store as never, published.map(p => ({
    table: p.table, artifactDigest: p.artifactDigest, createSqlSha256: p.createSqlSha256,
  })));
  assert.equal(loaded.size, 3);
  for (const m of materialized) {
    assert.equal(loaded.get(m.table)!.table, m.table);
    assert.equal(loaded.get(m.table)!.createSqlSha256, m.provenance.createSqlSha256);
  }
});
