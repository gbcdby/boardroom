import { digestJson } from "../storage/maintenance/canonical.ts";
import { FROZEN_P1_UNIVERSE_DIGEST } from "./v25-takeover-migration.ts";
import { verifiedTargetSchemaRef, type VerifiedTargetSchemaRef } from "./v25-takeover-steps.ts";

type ArtifactLike = { readonly ref: string; readonly sha256: string; readonly bytes: string };
type StoreReader = {
  readonly resolveJsonRef: (kind: "v25-takeover-target-schema", digest: string) => Promise<ArtifactLike>;
  readonly readJson: (ref: ArtifactLike, kind: "v25-takeover-target-schema") => Promise<unknown>;
};
type TargetSchemaPayload = {
  readonly contract: string; readonly table: string; readonly createSqlSha256: string;
  readonly frozenUniverseDigest?: string;
};

/**
 * 按命令声明的 artifact 引用装载已验证 target schema。
 * - artifactDigest 是 ref.sha256（= sha256(canonical(payload))，项目 putJson 惯例）。
 * - 不信任命令提供的 createSql 正文；只从 artifact store 按 digest 读取并核对。
 * - 重构验证 envelope 后交给 verifiedTargetSchemaRef 做最终绑定与防伪造校验。
 */
export async function loadVerifiedTargetSchemas(store: StoreReader,
  declarations: readonly { readonly table: string; readonly artifactDigest: string; readonly createSqlSha256: string }[],
): Promise<ReadonlyMap<string, VerifiedTargetSchemaRef>> {
  const result = new Map<string, VerifiedTargetSchemaRef>();
  for (const declaration of declarations) {
    if (!/^[a-f0-9]{64}$/.test(declaration.artifactDigest) || !/^[a-f0-9]{64}$/.test(declaration.createSqlSha256))
      throw new Error("load_target_schema:invalid_digest");
    const ref = await store.resolveJsonRef("v25-takeover-target-schema", declaration.artifactDigest);
    if (ref.sha256 !== declaration.artifactDigest) throw new Error("load_target_schema:ref_digest_mismatch");
    const body = await store.readJson(ref, "v25-takeover-target-schema");
    if (!body || typeof body !== "object") throw new Error("load_target_schema:invalid_body");
    const payload = body as TargetSchemaPayload;
    if (payload.contract !== "m2-v25-takeover-target-schema/r1" || payload.table !== declaration.table)
      throw new Error("load_target_schema:body_mismatch");
    if (digestJson(payload) !== declaration.artifactDigest) throw new Error("load_target_schema:payload_digest_mismatch");
    if (payload.createSqlSha256 !== declaration.createSqlSha256) throw new Error("load_target_schema:create_sql_digest_mismatch");
    if (payload.frozenUniverseDigest !== undefined && payload.frozenUniverseDigest !== FROZEN_P1_UNIVERSE_DIGEST)
      throw new Error("load_target_schema:universe_digest_mismatch");
    const envelope = Object.freeze({ formatVersion: 1 as const, kind: "v25-takeover-target-schema" as const, payload });
    const verified = { digest: digestJson(envelope), envelope };
    result.set(declaration.table, verifiedTargetSchemaRef({ table: declaration.table, ref, verified }));
  }
  return result;
}
