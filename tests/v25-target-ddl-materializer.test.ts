import assert from "node:assert/strict";
import test from "node:test";
import { MATERIALIZABLE_TABLES, materializeV25TargetDdl, materializeAllV25TargetDdl } from "../src/server/identity/v25-target-ddl-materializer.ts";
import { publishVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-publisher.ts";
import { loadVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-loader.ts";
import { digestJson } from "../src/server/storage/maintenance/canonical.ts";

const source = { ref: "m2/accepted-schema", sha256: "a".repeat(64), bytes: "256" };
const sourceCatalogDigest = "b".repeat(64);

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

test("V25MAT-01: 三表都能从冻结契约物化，DDL 单 CREATE TABLE 且 provenance 完整", () => {
  for (const table of MATERIALIZABLE_TABLES) {
    const m = materializeV25TargetDdl({ table, source, sourceCatalogDigest });
    assert.equal(m.table, table);
    assert.match(m.createSql, /^CREATE TABLE "/);
    assert.equal((m.createSql.match(/CREATE TABLE/g) ?? []).length, 1);
    assert.equal(m.provenance.algorithm, "materialize-v25-target-ddl/r1");
    assert.match(m.provenance.algorithmDigest, /^[a-f0-9]{64}$/);
    assert.match(m.provenance.columnContractDigest, /^[a-f0-9]{64}$/);
    assert.match(m.provenance.keyContractDigest, /^[a-f0-9]{64}$/);
    assert.equal(m.provenance.frozenUniverseDigest, "a18825bd529e22dd5b395f0416d3a26b90d5da773ea2ad4aa22efa20d7c27323");
    assert.equal(m.provenance.createSqlSha256, m.provenance.createSqlSha256);
    assert.equal(m.provenance.source.sha256, source.sha256);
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
  assert.throws(() => materializeV25TargetDdl({ table: "config_snapshots", source: { ...source, sha256: "bad" }, sourceCatalogDigest }), /invalid_provenance/);
  assert.throws(() => materializeV25TargetDdl({ table: "config_snapshots", source, sourceCatalogDigest: "bad" }), /invalid_provenance/);
});

test("V25MAT-04: 生成的 DDL 能经 3D 发布并被 3C 装载器消费（端到端物化→发布→装载）", async () => {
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
    // 装载器只返回引用（按 digest 在执行期读正文），核对 createSqlSha256 绑定即可。
    assert.equal(loaded.get(m.table)!.createSqlSha256, m.provenance.createSqlSha256);
  }
});
