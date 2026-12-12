import { digestJson } from "../storage/maintenance/canonical.ts";
import type { ArtifactRef, V25TakeoverOperation } from "./v25-takeover-migration.ts";

/** 验证器输出的 target schema artifact（verifySqliteTargetSchema 的返回值形状）。 */
export type TargetSchemaVerification = {
  readonly digest: string;
  readonly envelope: {
    readonly formatVersion: 1;
    readonly kind: "v25-takeover-target-schema";
    readonly payload: { readonly table: string; readonly createSqlSha256: string };
  };
};

/** 已验证 schema 的登记项：artifact store 的 ref 与验证器 digest 绑定，步骤只能引用它。 */
export type VerifiedTargetSchemaRef = {
  readonly table: string;
  readonly ref: ArtifactRef;
  readonly artifactDigest: string;
  readonly createSqlSha256: string;
};

/**
 * 把发布后的 artifact ref 与其验证证据绑定。
 * 项目 artifact 发布惯例是 putJson(kind, payload)，故 ref.sha256 = digestJson(payload)；
 * 同时核对 envelope digest 与验证器输出一致，避免调用方伪造 verified。
 */
export function verifiedTargetSchemaRef(input: {
  readonly table: string;
  readonly ref: ArtifactRef;
  readonly verified: TargetSchemaVerification;
}): VerifiedTargetSchemaRef {
  const { envelope, digest } = input.verified;
  const payload = envelope.payload;
  if (envelope.kind !== "v25-takeover-target-schema" || envelope.formatVersion !== 1)
    throw new Error("invalid_verified_schema_envelope");
  if (payload.table !== input.table) throw new Error("verified_schema_table_mismatch");
  if (digestJson(envelope) !== digest) throw new Error("verified_schema_digest_mismatch");
  if (input.ref.sha256 !== digestJson(payload)) throw new Error("verified_schema_ref_mismatch");
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("invalid_verified_schema_digest");
  if (!/^[a-f0-9]{64}$/.test(payload.createSqlSha256)) throw new Error("invalid_create_sql_digest");
  return Object.freeze({ table: input.table, ref: input.ref,
    artifactDigest: digest, createSqlSha256: payload.createSqlSha256 });
}

export type V25TakeoverStep =
  | { readonly kind: "archive-column"; readonly table: string; readonly name: string; readonly declaredType: string; readonly archive: ArtifactRef }
  | { readonly kind: "archive-table"; readonly table: string; readonly archive: ArtifactRef }
  | { readonly kind: "rebuild-table"; readonly table: string; readonly targetSchema: VerifiedTargetSchemaRef; readonly preservedColumns: readonly string[] }
  | { readonly kind: "add-column"; readonly table: string; readonly name: string; readonly declaredType: string }
  | { readonly kind: "create-index"; readonly table: string; readonly columns: readonly string[]; readonly sql: string; readonly ddlDigest: string }
  | { readonly kind: "create-table"; readonly table: string; readonly schemaRef: VerifiedTargetSchemaRef }
  | { readonly kind: "verify-catalog"; readonly beforeCatalogDigest: string; readonly afterCatalogDigest: string };

/**
 * 纯步骤编排：归档先于任何表重建；有额外列的表必须按冻结 schema 重建，
 * 不能只靠 ALTER；重建与建表只能引用已通过冻结契约回读验证的 target schema artifact。
 * 不生成 SQL，不执行 DDL。
 */
export function buildV25TakeoverSteps(plan: {
  readonly operations: readonly V25TakeoverOperation[];
  readonly beforeCatalogDigest: string;
  readonly afterCatalogDigest: string;
}, targetSchemas: ReadonlyMap<string, VerifiedTargetSchemaRef>,
  missingUniqueKeys: readonly { readonly table: string; readonly columns: readonly string[]; readonly sql: string; readonly digest: string }[] = []): readonly V25TakeoverStep[] {
  const archives: V25TakeoverStep[] = [];
  const addColumns: Extract<V25TakeoverStep, { readonly kind: "add-column" }>[] = [];
  const createTables: V25TakeoverStep[] = [];
  const rebuilt = new Set<string>();
  const preserved = new Map<string, string[]>();
  for (const operation of plan.operations) {
    if (operation.kind === "archive-column") {
      archives.push({ kind: "archive-column", table: operation.table, name: operation.name,
        declaredType: operation.declaredType, archive: operation.archive });
      const list = preserved.get(operation.table) ?? [];
      list.push(operation.name); preserved.set(operation.table, list);
    } else if (operation.kind === "archive-table") {
      archives.push({ kind: "archive-table", table: operation.table, archive: operation.archive });
    } else if (operation.kind === "add-column") {
      addColumns.push({ kind: "add-column", table: operation.table, name: operation.name, declaredType: operation.declaredType });
    } else if (operation.kind === "create-table") {
      const verified = targetSchemas.get(operation.table);
      if (!verified) throw new Error("missing_create_target_schema");
      if (digestJson(operation.schemaRef) !== digestJson(verified.ref)) throw new Error("unverified_create_schema_ref");
      createTables.push({ kind: "create-table", table: operation.table, schemaRef: verified });
    }
  }
  const rebuilds: V25TakeoverStep[] = [];
  for (const [table, columns] of preserved) {
    const verified = targetSchemas.get(table);
    if (!verified) throw new Error("missing_rebuild_target_schema");
    rebuilt.add(table);
    rebuilds.push({ kind: "rebuild-table", table, targetSchema: verified, preservedColumns: columns.slice().sort() });
  }
  const ordered: V25TakeoverStep[] = [
    ...archives,
    ...rebuilds,
    ...addColumns.filter(step => !rebuilt.has(step.table)),
    ...missingUniqueKeys.map(key => Object.freeze({ kind: "create-index" as const,
      table: key.table, columns: Object.freeze([...key.columns]), sql: key.sql, ddlDigest: key.digest })),
    ...createTables,
    Object.freeze({ kind: "verify-catalog" as const, beforeCatalogDigest: plan.beforeCatalogDigest,
      afterCatalogDigest: plan.afterCatalogDigest }),
  ];
  return Object.freeze(ordered.map(step => Object.freeze(step)));
}
