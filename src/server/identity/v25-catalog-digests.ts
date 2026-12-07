import type Database from "better-sqlite3";
import { digestJson } from "../storage/maintenance/canonical.ts";
import { sqliteGuardManifest } from "../storage/schema-guards.ts";
import { collectSqliteP1Views } from "./m2-p1-schema-collector.ts";

export interface V25CatalogDigests {
  readonly beforeCatalogDigest: string;
  readonly afterCatalogDigest: string;
  readonly guardBeforeDigest: string;
  readonly guardAfterDigest: string;
}

/**
 * 从迁移前的真实库计算受控迁移合同所需的四个 digest，全部来自真实观察：
 * - beforeCatalogDigest = digestJson({expected, actual})（迁移前的冻结期望 + 真实视图）
 * - afterCatalogDigest = digestJson(expected)（迁移达标后的冻结契约视图）
 * - guardBeforeDigest = guardAfterDigest = sqliteGuardManifest(db, 2)（迁移前的起点声明）。
 *   注意：CREATE TABLE 改变表集合后真实 guard manifest 会变化；迁移后完整性不靠字段相等断言，
 *   而由 service 在事务内为新表补装确定性触发器并重新计算 manifest 来验证（见 v25-takeover-service）。
 *   这两个字段在 3A 合同中仅为记录值，无消费者强校验。
 */
export function computeV25CatalogDigests(db: Database.Database): V25CatalogDigests {
  const { expected, actual } = collectSqliteP1Views(db);
  const guard = sqliteGuardManifest(db, 2);
  return Object.freeze({
    beforeCatalogDigest: digestJson({ expected, actual }),
    afterCatalogDigest: digestJson(expected),
    guardBeforeDigest: guard,
    guardAfterDigest: guard,
  });
}
