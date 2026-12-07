import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "../src/server/storage/maintenance/canonical.ts";
import { loadVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-loader.ts";

type ArtifactLike = { readonly ref: string; readonly sha256: string; readonly bytes: string };
const h = "a".repeat(64);
const table = "config_snapshots";
const payload = {
  contract: "m2-v25-takeover-target-schema/r1", table, createSqlSha256: "b".repeat(64),
  frozenUniverseDigest: "a18825bd529e22dd5b395f0416d3a26b90d5da773ea2ad4aa22efa20d7c27323",
};
const artifactDigest = digestJson(payload);
const ref: ArtifactLike = { ref: `snapshots/${artifactDigest}/v25-takeover-target-schema.json`, sha256: artifactDigest, bytes: "256" };
const declaration = { table, artifactDigest, createSqlSha256: payload.createSqlSha256 };
function store(body: unknown = payload, overrideRef = ref) {
  return {
    resolveJsonRef: async (_kind: "v25-takeover-target-schema", digest: string) => digest === artifactDigest ? overrideRef : { ...overrideRef, sha256: digest },
    readJson: async (_ref: ArtifactLike, _kind: "v25-takeover-target-schema") => body,
  };
}

test("V25LOAD-01: 合法装载返回与验证 envelope digest 绑定的 VerifiedTargetSchemaRef", async () => {
  const map = await loadVerifiedTargetSchemas(store(), [declaration]);
  const v = map.get(table)!;
  assert.ok(v);
  assert.equal(v.table, table);
  assert.equal(v.ref.sha256, artifactDigest);
  assert.equal(v.createSqlSha256, payload.createSqlSha256);
  assert.match(v.artifactDigest, /^[a-f0-9]{64}$/);
});

test("V25LOAD-02: body 篡改 / createSql 不匹配 / 错 digest / 错表一律拒绝", async () => {
  const rejects = (s: ReturnType<typeof store>, d = declaration) =>
    assert.rejects(loadVerifiedTargetSchemas(s, [d]), /load_target_schema|verified_schema/);
  await rejects(store({ ...payload, table: "other_table" })); // body 表与声明不符
  await rejects(store({ ...payload, frozenUniverseDigest: "tampered" })); // body 被篡改 → payload digest 不匹配
  await rejects(store(), { ...declaration, createSqlSha256: h }); // 命令声明的 createSql 与 body 不符
  await rejects(store(), { ...declaration, artifactDigest: h }); // 不存在的 artifact digest
  await rejects(store(payload, { ...ref, sha256: h })); // ref.sha256 与声明不符
  await rejects(store(), { ...declaration, table: "other_table" }); // 声明表与 body 不符
});

test("V25LOAD-03: frozenUniverseDigest 与冻结基准不符被拒（即使 body digest 自洽，STD-004）", async () => {
  const wrong = { ...payload, frozenUniverseDigest: "f".repeat(64) };
  const wrongDigest = digestJson(wrong);
  const wrongRef = { ref: `snapshots/${wrongDigest}/v25-takeover-target-schema.json`, sha256: wrongDigest, bytes: "256" };
  const s = {
    resolveJsonRef: async (_kind: "v25-takeover-target-schema", digest: string) => digest === wrongDigest ? wrongRef : { ...wrongRef, sha256: digest },
    readJson: async () => wrong,
  };
  await assert.rejects(
    loadVerifiedTargetSchemas(s, [{ table, artifactDigest: wrongDigest, createSqlSha256: payload.createSqlSha256 }]),
    /universe_digest_mismatch/);
});
