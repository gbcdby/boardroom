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
 * - guardDigest = sqliteGuardManifest(db, 2)；DROP COLUMN 只改列不改表集合/触发器，
 *   故迁移前后 guard manifest 相等，两个字段取同一真实值。
 * 不执行 DDL、不写库。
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
