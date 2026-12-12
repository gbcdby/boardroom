import { digestJson, sha256 } from "../storage/maintenance/canonical.ts";
import { buildV25AddColumnDdl } from "./v25-add-column-ddl.ts";
import type { V25TakeoverStep } from "./v25-takeover-steps.ts";

/** 3B 动作：由 3A 步骤派生的、可被受信维护命令执行的最小单元。纯描述，不执行。 */
export type V25TakeoverAction =
  | { readonly kind: "archive"; readonly source: "column" | "table"; readonly table: string; readonly name?: string; readonly archiveRef: string; readonly archiveDigest: string }
  | { readonly kind: "alter-table"; readonly table: string; readonly name: string; readonly sql: string; readonly ddlDigest: string }
  | { readonly kind: "create-index"; readonly table: string; readonly columns: readonly string[]; readonly sql: string; readonly ddlDigest: string }
  | { readonly kind: "rebuild-table"; readonly table: string; readonly schemaRef: string; readonly schemaArtifactDigest: string; readonly createSqlSha256: string; readonly preservedColumns: readonly string[] }
  | { readonly kind: "create-table"; readonly table: string; readonly schemaRef: string; readonly schemaArtifactDigest: string; readonly createSqlSha256: string }
  | { readonly kind: "verify-catalog"; readonly beforeCatalogDigest: string; readonly afterCatalogDigest: string };

/**
 * 把已编排的 3A 步骤转成 3B 动作计划。
 * 只做纯值变换与确定性 DDL 生成；不接触连接、不执行 SQL、不发布 artifact。
 * 重建/建表动作的 schema 必须已经过 verifySqliteTargetSchema 验证（由 VerifiedTargetSchemaRef 保证）。
 */
export function buildV25TakeoverActions(steps: readonly V25TakeoverStep[]) {
  const actions: V25TakeoverAction[] = [];
  for (const step of steps) {
    switch (step.kind) {
      case "archive-column":
        actions.push({ kind: "archive", source: "column", table: step.table, name: step.name,
          archiveRef: step.archive.ref, archiveDigest: step.archive.sha256 });
        break;
      case "archive-table":
        actions.push({ kind: "archive", source: "table", table: step.table,
          archiveRef: step.archive.ref, archiveDigest: step.archive.sha256 });
        break;
      case "add-column": {
        const ddl = buildV25AddColumnDdl({ table: step.table, name: step.name, declaredType: step.declaredType });
        // ddlDigest 必须与执行器校验一致：sha256(sql)，不是 ddl.body 的 canonical digest。
        actions.push({ kind: "alter-table", table: step.table, name: step.name, sql: ddl.body.sql, ddlDigest: sha256(ddl.body.sql) });
        break;
      }
      case "create-index":
        actions.push({ kind: "create-index", table: step.table, columns: step.columns,
          sql: step.sql, ddlDigest: step.ddlDigest });
        break;
      case "rebuild-table":
        actions.push({ kind: "rebuild-table", table: step.table, schemaRef: step.targetSchema.ref.ref,
          schemaArtifactDigest: step.targetSchema.artifactDigest, createSqlSha256: step.targetSchema.createSqlSha256,
          preservedColumns: step.preservedColumns });
        break;
      case "create-table":
        actions.push({ kind: "create-table", table: step.table, schemaRef: step.schemaRef.ref.ref,
          schemaArtifactDigest: step.schemaRef.artifactDigest, createSqlSha256: step.schemaRef.createSqlSha256 });
        break;
      case "verify-catalog":
        actions.push({ kind: "verify-catalog", beforeCatalogDigest: step.beforeCatalogDigest,
          afterCatalogDigest: step.afterCatalogDigest });
        break;
    }
  }
  const frozen = Object.freeze(actions.map(action => Object.freeze(action)));
  const body = Object.freeze({ contract: "m2-v25-takeover-actions/r1", actions: frozen });
  return Object.freeze({ body, actions: frozen, digest: digestJson(body) });
}
