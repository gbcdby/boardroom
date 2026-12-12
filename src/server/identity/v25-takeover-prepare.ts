import type Database from "better-sqlite3";
import type { SourceRef, ArtifactRef } from "../storage/maintenance/types.ts";
import type { ArtifactStore } from "../storage/maintenance/objects.ts";
import { collectSqliteP1Views } from "./m2-p1-schema-collector.ts";
import { buildP1MigrationPlan, renderP1MigrationPlan } from "./m2-p1-migration-plan.ts";
import { readSqliteV25TakeoverArchive } from "./v25-takeover-archive.ts";
import { buildV25TakeoverOperations, buildV25TakeoverArtifact, FROZEN_P1_UNIVERSE_DIGEST } from "./v25-takeover-migration.ts";
import { buildV25TakeoverSteps } from "./v25-takeover-steps.ts";
import { buildV25TakeoverActions } from "./v25-takeover-actions.ts";
import { loadVerifiedTargetSchemas } from "./v25-target-schema-loader.ts";
import { findMissingUniqueKeys } from "./v25-create-index-ddl.ts";
import { assertRebuildColumnsAreExtra } from "./v25-rebuild-guard.ts";

export interface V25TakeoverPrepareInput {
  readonly db: Database.Database;
  readonly store: ArtifactStore;
  readonly source: SourceRef;
  readonly targetSchemaArtifacts: readonly { readonly table: string; readonly artifactDigest: string; readonly createSqlSha256: string }[];
  readonly beforeCatalogDigest: string;
  readonly afterCatalogDigest: string;
  readonly guardBeforeDigest: string;
  readonly guardAfterDigest: string;
}

/**
 * 事务外只读准备：采集计划 → 归档额外列/表并发布确认耐久 → 装载已验证 target schema →
 * 构造受控迁移合同与动作计划。归档必须先发布拿到真实 ref，合同里的 archive 引用才是真实证据。
 * 不执行 DDL、不碰 control；DDL 与 journal 由 service 在事务内完成。
 */
export async function prepareV25Takeover(input: V25TakeoverPrepareInput) {
  const { expected, actual } = collectSqliteP1Views(input.db);
  const plan = buildP1MigrationPlan(expected, actual);
  if (plan.applicable) throw new Error("prepare_v25_takeover:no_migration_needed");

  // 归档额外列/表（只读），发布到 artifact store 并确认耐久，得到真实 ref。
  const archive = readSqliteV25TakeoverArchive(input.db, input.source, plan.blockers);
  const hasExtra = archive.value.columns.length > 0 || archive.value.tables.length > 0;
  let archiveRef: ArtifactRef | undefined;
  if (hasExtra) {
    archiveRef = await input.store.putJson("v25-takeover-archive", archive.value);
    await input.store.confirmDurable(archiveRef);
  }
  const archives = new Map<string, ArtifactRef>();
  if (archiveRef) {
    for (const blocker of plan.blockers) {
      if (blocker.kind === "extra-column") archives.set(`archive-column:${blocker.table}:${blocker.name}`, archiveRef);
      else if (blocker.kind === "extra-table") archives.set(`archive-table:${blocker.table}`, archiveRef);
    }
  }

  const verified = await loadVerifiedTargetSchemas(input.store, input.targetSchemaArtifacts);
  const missingSchemas = new Map<string, ArtifactRef>();
  for (const [table, schema] of verified) missingSchemas.set(table, schema.ref);

  const operations = buildV25TakeoverOperations(plan, actual, archives, missingSchemas);
  // 带 predicate 的 partial 唯一索引不在 uniqueKeys 里（catalog 的 indexes 单独登记，按 r10 转豁免）；
  // 这里只补全冻结契约里非 partial 的完整唯一键。
  const missingUniqueKeys = findMissingUniqueKeys(input.db, input.targetSchemaArtifacts.map(item => item.table));
  const steps = buildV25TakeoverSteps({ operations,
    beforeCatalogDigest: input.beforeCatalogDigest, afterCatalogDigest: input.afterCatalogDigest },
    verified, missingUniqueKeys);
  const actionPlan = buildV25TakeoverActions(steps);

  // R3B-003：rebuild 前校验待 DROP 列都是额外列，不碰冻结列数据。
  for (const step of steps) {
    if (step.kind === "rebuild-table") assertRebuildColumnsAreExtra(step.table, step.preservedColumns, actual);
  }

  const contract = buildV25TakeoverArtifact({
    contract: "m2-v25-takeover-migration/r1", backend: "sqlite", source: input.source,
    baseVersion: 25, targetUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST,
    beforeCatalogDigest: input.beforeCatalogDigest, afterCatalogDigest: input.afterCatalogDigest,
    guardBeforeDigest: input.guardBeforeDigest, guardAfterDigest: input.guardAfterDigest,
    operations: [...operations],
  });
  const summary = renderP1MigrationPlan(plan);
  return Object.freeze({ plan, archive, archiveRef, actionPlan, operations, steps, verified, contract, summary });
}
