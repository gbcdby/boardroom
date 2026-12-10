import assert from "node:assert/strict";
import test from "node:test";
import durableCatalog from "../src/server/identity/internal/m2-durable-catalog.json" with { type: "json" };
import { buildP1SqliteColumnContract } from "../src/server/identity/m2-history-column-contracts.ts";
import { digestJson } from "../src/server/storage/maintenance/canonical.ts";
import { publishVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-publisher.ts";
import { loadVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-loader.ts";

type KeyEntry = { table: string; primaryKey: string[];
  uniqueKeys: { columns: string[]; partial: boolean; deferrable: boolean }[];
  foreignKeys: { columns: string[]; targetTable: string; targetColumns: string[] }[]; indexes: unknown[] };
const keyMap = new Map((durableCatalog.keys as KeyEntry[]).map(k => [k.table, k]));
const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
function authoritativeDdl(table: string): string {
  const columns = buildP1SqliteColumnContract(table).value.columns;
  const key = keyMap.get(table)!;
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

const h = "a".repeat(64);
const source = { ref: "m2/accepted-schema", sha256: h, bytes: "256" };
const sourceCatalogDigest = "b".repeat(64);
type ArtifactLike = { ref: string; sha256: string; bytes: string };
function mockStore() {
  const objects = new Map<string, unknown>();
  return {
    objects,
    async putJson(kind: string, body: unknown): Promise<ArtifactLike> {
      const digest = digestJson(body);
      const ref = `snapshots/${digest}/${kind}.json`;
      objects.set(ref, body);
      return { ref, sha256: digest, bytes: String(Buffer.byteLength(JSON.stringify(body))) };
    },
    async confirmDurable(_ref: ArtifactLike) {},
    async resolveJsonRef(kind: string, digest: string): Promise<ArtifactLike> {
      const ref = `snapshots/${digest}/${kind}.json`;
      if (!objects.has(ref)) throw new Error("not_found");
      return { ref, sha256: digest, bytes: "1" };
    },
    async readJson(ref: ArtifactLike, _kind: string): Promise<unknown> { return objects.get(ref.ref); },
  };
}

test("V25PUB-01: 合法外部 DDL 验证后发布，返回声明可被 3C 装载器消费", async () => {
  const store = mockStore();
  const table = "config_snapshots";
  const published = await publishVerifiedTargetSchemas(store as never, source, sourceCatalogDigest,
    [{ table, createSql: authoritativeDdl(table) }]);
  assert.equal(published.length, 1);
  assert.equal(published[0]!.table, table);
  assert.match(published[0]!.artifactDigest, /^[a-f0-9]{64}$/);
  assert.equal(store.objects.size, 1);
  // 返回的声明正好是 run-v25-takeover 命令的 targetSchemaArtifacts 格式，可被装载器读取
  const loaded = await loadVerifiedTargetSchemas(store as never, published.map(p => ({
    table: p.table, artifactDigest: p.artifactDigest, createSqlSha256: p.createSqlSha256,
  })));
  assert.equal(loaded.get(table)!.table, table);
});

test("V25PUB-02: 非法 DDL 整体拒绝不发布部分 artifact；重复表拒绝", async () => {
  const store = mockStore();
  const badSql = authoritativeDdl("config_snapshots").replace('"content_json" TEXT', '"content_json" BLOB');
  await assert.rejects(publishVerifiedTargetSchemas(store as never, source, sourceCatalogDigest,
    [{ table: "config_snapshots", createSql: badSql }]), /target_schema_mismatch|invalid/);
  assert.equal(store.objects.size, 0); // 未发布任何 artifact
  await assert.rejects(publishVerifiedTargetSchemas(store as never, source, sourceCatalogDigest, [
    { table: "config_snapshots", createSql: authoritativeDdl("config_snapshots") },
    { table: "config_snapshots", createSql: authoritativeDdl("config_snapshots") },
  ]), /duplicate_table/);
});

test("V25PUB-03: 混合定义（合法+非法）整体拒绝，不发布合法那部分（R-153-3D-002）", async () => {
  const store = mockStore();
  const badSql = authoritativeDdl("config_snapshots").replace('"content_json" TEXT', '"content_json" BLOB');
  await assert.rejects(publishVerifiedTargetSchemas(store as never, source, sourceCatalogDigest, [
    { table: "config_detach_snapshots", createSql: authoritativeDdl("config_detach_snapshots") },
    { table: "config_snapshots", createSql: badSql },
  ]), /target_schema_mismatch/);
  assert.equal(store.objects.size, 0); // 合法定义在非法定义之后，也不得被发布
});

test("V25PUB-04: 非数组 definitions 与非法 provenance 带码拒绝（不抛裸 TypeError）", async () => {
  const store = mockStore();
  await assert.rejects(publishVerifiedTargetSchemas(store as never, source, sourceCatalogDigest, "not-array" as never),
    /publish_target_schema:empty_definitions/);
  await assert.rejects(publishVerifiedTargetSchemas(store as never, { ...source, sha256: "bad" }, sourceCatalogDigest,
    [{ table: "config_snapshots", createSql: authoritativeDdl("config_snapshots") }]),
    /publish_target_schema:invalid_provenance/);
  await assert.rejects(publishVerifiedTargetSchemas(store as never, source, "bad",
    [{ table: "config_snapshots", createSql: authoritativeDdl("config_snapshots") }]),
    /publish_target_schema:invalid_provenance/);
});
