import type { ArtifactRef } from "../storage/maintenance/types.ts";
import type { ArtifactStore } from "../storage/maintenance/objects.ts";
import { digestJson } from "../storage/maintenance/canonical.ts";
import { verifySqliteTargetSchema } from "./v25-takeover-target-schema.ts";

export interface V25TargetSchemaSource {
  readonly table: string;
  readonly createSql: string;
}

export interface PublishedTargetSchema {
  readonly table: string;
  readonly artifactDigest: string;
  readonly createSqlSha256: string;
}

/**
 * 外部受信来源提供权威 DDL 的录入工具：对每张表的 createSql 用 3A 验证器按冻结契约回读核对，
 * 通过后发布为 v25-takeover-target-schema artifact 并确认耐久，返回可直接用于
 * run-v25-takeover 命令的 targetSchemaArtifacts 声明。
 *
 * 本工具**不生成、不推断**任何 DDL：createSql 必须由外部受信来源提供（裁决 A 明示边界）。
 * fail-closed：任一表验证失败或重复表名，整体拒绝、不发布任何 artifact。
 * artifactDigest = ref.sha256 = digestJson(payload)（与 3C 装载器 resolveJsonRef 语义一致）。
 */
export async function publishVerifiedTargetSchemas(
  store: ArtifactStore,
  source: ArtifactRef,
  sourceCatalogDigest: string,
  definitions: readonly V25TargetSchemaSource[],
): Promise<readonly PublishedTargetSchema[]> {
  if (!Array.isArray(definitions) || definitions.length === 0) throw new Error("publish_target_schema:empty_definitions");
  if (!source || !source.ref || !/^[a-f0-9]{64}$/.test(source.sha256) || !/^[0-9]+$/.test(source.bytes)
    || !/^[a-f0-9]{64}$/.test(sourceCatalogDigest)) throw new Error("publish_target_schema:invalid_provenance");
  const seen = new Set<string>();
  for (const definition of definitions) {
    if (!definition || typeof definition.table !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(definition.table)
      || typeof definition.createSql !== "string" || !definition.createSql)
      throw new Error("publish_target_schema:invalid_definition");
    if (seen.has(definition.table)) throw new Error("publish_target_schema:duplicate_table");
    seen.add(definition.table);
  }

  // 先全部验证（内存库回读），任一失败即整体拒绝，不发布部分 artifact。
  const verified = definitions.map(definition => {
    const built = verifySqliteTargetSchema({
      contract: "m2-v25-takeover-target-schema/r1", backend: "sqlite",
      table: definition.table, createSql: definition.createSql, source, sourceCatalogDigest,
    });
    return { table: definition.table, built };
  });

  const published: PublishedTargetSchema[] = [];
  for (const { table, built } of verified) {
    const payload = built.envelope.payload;
    const ref = await store.putJson("v25-takeover-target-schema", payload);
    await store.confirmDurable(ref);
    if (ref.sha256 !== digestJson(payload)) throw new Error("publish_target_schema:ref_digest_mismatch");
    published.push({ table, artifactDigest: ref.sha256, createSqlSha256: payload.createSqlSha256 });
  }
  return Object.freeze(published);
}
