type Digest = string;
type ArtifactLike = { readonly ref: string; readonly sha256: Digest; readonly bytes: string };

export interface V25TakeoverJournalInput {
  readonly migrationId: string;
  readonly source: { readonly kind: "sqlite" | "postgres"; readonly databaseInstanceId: string; readonly identityDigest: Digest };
  readonly plan: ArtifactLike;
  readonly requestId: string;
  readonly requestDigest: Digest;
  readonly predecessor: { readonly record: { readonly artifactId: string; readonly digest: Digest }; readonly sequence: number };
  readonly previousArtifact: ArtifactLike;
  readonly fenceEpoch: number;
  readonly ownerGeneration: number;
  readonly beforeCatalogDigest: Digest;
  readonly afterCatalogDigest: Digest;
  readonly frozenUniverseDigest: Digest;
  readonly contractDigest: Digest;
  readonly planSummaryDigest: Digest;
  readonly archives: readonly { readonly ref: string; readonly sha256: Digest; readonly digest: Digest; readonly table: string; readonly columns: readonly string[] }[];
  readonly targetSchemas: readonly { readonly table: string; readonly artifactDigest: Digest; readonly createSqlSha256: Digest }[];
  readonly completionProofDigest: Digest;
}

const digest = (value: unknown): value is Digest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const refLike = (value: unknown): value is ArtifactLike => !!value && typeof value === "object"
  && typeof (value as ArtifactLike).ref === "string" && (value as ArtifactLike).ref.length > 0
  && digest((value as ArtifactLike).sha256) && /^(0|[1-9][0-9]*)$/.test((value as ArtifactLike).bytes);

/**
 * 3B 受控迁移 journal 构造器：只构造 body/bindings，不接受 SQL、成功标志或任意正文。
 * 所有 digest 必须由调用方从真实观察/已登记 artifact 提供；完成判定 proof 必须已判定 complete。
 * 调用方仍须在同一可信事务内发布 journal 并更新 control。
 */
export function buildV25TakeoverJournal(input: V25TakeoverJournalInput) {
  if (!input || !input.migrationId || !input.requestId
    || !input.source || !digest(input.source.identityDigest) || !input.source.databaseInstanceId
    || !refLike(input.plan) || !digest(input.requestDigest)
    || !input.predecessor || !digest(input.predecessor.record.digest) || !input.predecessor.record.artifactId
    || !positive(input.predecessor.sequence) || !refLike(input.previousArtifact)
    || !positive(input.fenceEpoch) || !positive(input.ownerGeneration)
    || !digest(input.beforeCatalogDigest) || !digest(input.afterCatalogDigest)
    || !digest(input.frozenUniverseDigest) || !digest(input.contractDigest) || !digest(input.planSummaryDigest)
    || !Array.isArray(input.archives) || !Array.isArray(input.targetSchemas)
    || !digest(input.completionProofDigest)) throw new Error("invalid_v25_takeover_journal");
  for (const archive of input.archives) {
    if (!archive || typeof archive.table !== "string" || !archive.table || !digest(archive.sha256) || !digest(archive.digest)
      || !Array.isArray(archive.columns) || archive.columns.some((c: unknown) => typeof c !== "string" || !c)) throw new Error("invalid_v25_takeover_journal");
  }
  const seen = new Set<string>();
  for (const schema of input.targetSchemas) {
    if (!schema || typeof schema.table !== "string" || !schema.table || !digest(schema.artifactDigest) || !digest(schema.createSqlSha256)) throw new Error("invalid_v25_takeover_journal");
    if (seen.has(schema.table)) throw new Error("duplicate_v25_takeover_target_schema");
    seen.add(schema.table);
  }
  const body = Object.freeze({
    formatVersion: 1 as const, eventKind: "v25_takeover_completed" as const, phase: "v25_takeover_completed" as const,
    migrationId: input.migrationId, requestId: input.requestId, requestDigest: input.requestDigest,
    source: Object.freeze({ ...input.source }),
    predecessor: Object.freeze({ record: Object.freeze({ ...input.predecessor.record }), sequence: input.predecessor.sequence }),
    ownerGeneration: input.ownerGeneration, fenceEpoch: input.fenceEpoch,
    evidence: Object.freeze({
      beforeCatalogDigest: input.beforeCatalogDigest, afterCatalogDigest: input.afterCatalogDigest,
      frozenUniverseDigest: input.frozenUniverseDigest, contractDigest: input.contractDigest,
      planSummaryDigest: input.planSummaryDigest, completionProofDigest: input.completionProofDigest,
    }),
    archives: Object.freeze(input.archives.map(item => Object.freeze({ ...item }))),
    targetSchemas: Object.freeze(input.targetSchemas.map(item => Object.freeze({ ...item }))),
    // 迁移完成但不开放写入：terminal 仍 null，为提交 B 保留前置。
    after: Object.freeze({ admission: "sealed" as const, journal: "SELF" as const, terminal: null }),
  });
  return Object.freeze({
    formatVersion: 4 as const, kind: "journal" as const,
    migrationId: input.migrationId, sequence: input.predecessor.sequence + 1,
    previous: Object.freeze({ ...input.previousArtifact }), source: Object.freeze({ ...input.source }),
    plan: Object.freeze({ ...input.plan }), requestId: input.requestId, requestDigest: input.requestDigest,
    fenceEpoch: input.fenceEpoch, ownerGeneration: input.ownerGeneration,
    event: "v25_takeover_completed" as const, phase: "v25_takeover_completed" as const,
    body,
    bindings: Object.freeze({
      archives: Object.freeze(input.archives.map(item => Object.freeze({ ref: item.ref, sha256: item.sha256 }))),
      targetSchemas: Object.freeze(input.targetSchemas.map(item => Object.freeze({ table: item.table, artifactDigest: item.artifactDigest }))),
    }),
  });
}
