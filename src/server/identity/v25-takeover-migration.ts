import { z } from "zod";
import { canonicalJson, digestJson } from "../storage/maintenance/canonical.ts";
import type { P1MigrationPlan, P1MigrationOperation, P1MigrationBlocker } from "./m2-p1-migration-plan.ts";
import type { P1TableView } from "./m2-p1-schema-gap.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().min(1).max(4096);
const artifactRef = z.object({ ref: name, sha256: hash, bytes: z.string().regex(/^(0|[1-9][0-9]*)$/) }).strict();
export type ArtifactRef = z.infer<typeof artifactRef>;
type Digest = string;

export const FROZEN_P1_UNIVERSE_DIGEST = "a18825bd529e22dd5b395f0416d3a26b90d5da773ea2ad4aa22efa20d7c27323";

export type V25TakeoverOperation =
  | { readonly kind: "add-column"; readonly table: string; readonly name: string; readonly declaredType: string }
  | { readonly kind: "archive-column"; readonly table: string; readonly name: string; readonly declaredType: string; readonly archive: ArtifactRef }
  | { readonly kind: "archive-table"; readonly table: string; readonly archive: ArtifactRef }
  | { readonly kind: "create-table"; readonly table: string; readonly schemaRef: ArtifactRef };

const operationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add-column"), table: name, name, declaredType: name }).strict(),
  z.object({ kind: z.literal("archive-column"), table: name, name, declaredType: name, archive: artifactRef }).strict(),
  z.object({ kind: z.literal("archive-table"), table: name, archive: artifactRef }).strict(),
  z.object({ kind: z.literal("create-table"), table: name, schemaRef: artifactRef }).strict(),
]);

const contractSchema = z.object({
  contract: z.literal("m2-v25-takeover-migration/r1"),
  backend: z.enum(["sqlite", "postgres"]),
  source: z.object({ kind: z.enum(["sqlite", "postgres"]), databaseInstanceId: z.string().min(1), identityDigest: hash }).strict(),
  baseVersion: z.literal(25),
  targetUniverseDigest: z.literal(FROZEN_P1_UNIVERSE_DIGEST),
  beforeCatalogDigest: hash, afterCatalogDigest: hash,
  guardBeforeDigest: hash, guardAfterDigest: hash,
  operations: z.array(operationSchema).min(1),
}).strict();

export type V25TakeoverContractInput = Omit<z.infer<typeof contractSchema>, "targetUniverseDigest"> & {
  readonly targetUniverseDigest: Digest;
};

function operationKey(operation: V25TakeoverOperation): string {
  return operation.kind === "add-column" || operation.kind === "archive-column"
    ? `${operation.kind}:${operation.table}:${operation.name}` : `${operation.kind}:${operation.table}`;
}

/** 纯合同构造：没有任何 DDL 或执行许可；所有摘要与归档引用必须由调用方从真实观察/artifact 提供。 */
export function buildV25TakeoverContract(input: V25TakeoverContractInput) {
  const parsed = contractSchema.safeParse(input);
  if (!parsed.success) throw new Error("invalid_v25_takeover_contract");
  const keys = parsed.data.operations.map(operationKey);
  if (new Set(keys).size !== keys.length) throw new Error("duplicate_v25_takeover_operation");
  const value = Object.freeze({
    ...parsed.data,
    source: Object.freeze({ ...parsed.data.source }),
    operations: Object.freeze(parsed.data.operations.map(operation => Object.freeze({ ...operation }))),
  });
  return Object.freeze({ value, digest: digestJson(value) });
}

export function buildV25TakeoverArtifact(input: V25TakeoverContractInput) {
  const contract = buildV25TakeoverContract(input);
  const envelope = Object.freeze({ formatVersion: 1 as const, kind: "v25-takeover-migration" as const, payload: contract.value });
  return Object.freeze({ envelope, digest: digestJson(envelope), contractDigest: contract.digest });
}

export function archiveKey(blocker: P1MigrationBlocker): string {
  return blocker.kind === "extra-column" ? `archive-column:${blocker.table}:${blocker.name}`
    : blocker.kind === "extra-table" ? `archive-table:${blocker.table}` : "";
}

/** 把只读差异/计划投影为受控操作；额外列/表必须有归档引用，缺表必须有冻结 schema 引用。 */
export function buildV25TakeoverOperations(plan: P1MigrationPlan, actual: readonly P1TableView[],
  archives: ReadonlyMap<string, ArtifactRef>, missingTableSchemas: ReadonlyMap<string, ArtifactRef>): readonly V25TakeoverOperation[] {
  const declared = new Map(actual.map(table => [table.table, new Map(table.columns.map(c => [c.name, c.declaredType]))]));
  const operations: V25TakeoverOperation[] = [...plan.operations];
  for (const blocker of plan.blockers) {
    if (blocker.kind === "order-mismatch") throw new Error("unsupported_column_order_mismatch");
    if (blocker.kind === "extra-column") {
      const archive = archives.get(archiveKey(blocker));
      if (!archive) throw new Error("missing_extra_column_archive");
      operations.push({ kind: "archive-column", table: blocker.table, name: blocker.name,
        declaredType: declared.get(blocker.table)?.get(blocker.name) ?? "", archive });
    } else if (blocker.kind === "extra-table") {
      const archive = archives.get(archiveKey(blocker));
      if (!archive) throw new Error("missing_extra_table_archive");
      operations.push({ kind: "archive-table", table: blocker.table, archive });
    } else if (blocker.kind === "missing-table") {
      const schemaRef = missingTableSchemas.get(blocker.table);
      if (!schemaRef) throw new Error("missing_table_schema_ref");
      operations.push({ kind: "create-table", table: blocker.table, schemaRef });
    }
  }
  const used = new Set(archives.keys());
  for (const operation of operations) {
    if (operation.kind === "archive-column") used.delete(archiveKey({ kind: "extra-column", table: operation.table, name: operation.name }));
    if (operation.kind === "archive-table") used.delete(archiveKey({ kind: "extra-table", table: operation.table }));
  }
  if (used.size) throw new Error("stray_archive_ref");
  return operations;
}

export function v25TakeoverContractDigest(value: V25TakeoverContractInput): Digest { return digestJson(value); }
export function v25TakeoverCanonical(value: V25TakeoverContractInput): string { return canonicalJson(value); }
