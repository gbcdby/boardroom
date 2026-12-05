import type { ArtifactRef, V25TakeoverOperation } from "./v25-takeover-migration.ts";

export type V25TakeoverStep =
  | { readonly kind: "archive-column"; readonly table: string; readonly name: string; readonly declaredType: string; readonly archive: ArtifactRef }
  | { readonly kind: "archive-table"; readonly table: string; readonly archive: ArtifactRef }
  | { readonly kind: "rebuild-table"; readonly table: string; readonly targetSchema: ArtifactRef; readonly preservedColumns: readonly string[] }
  | { readonly kind: "add-column"; readonly table: string; readonly name: string; readonly declaredType: string }
  | { readonly kind: "create-table"; readonly table: string; readonly schemaRef: ArtifactRef }
  | { readonly kind: "verify-catalog"; readonly beforeCatalogDigest: string; readonly afterCatalogDigest: string };

/**
 * 纯步骤编排：归档先于任何表重建；有额外列的表必须按冻结 schema 重建，
 * 不能只靠 ALTER；缺失表用已登记的 schema artifact 创建；最后才回读 catalog。
 * 不生成 SQL，不执行 DDL。
 */
export function buildV25TakeoverSteps(plan: {
  readonly operations: readonly V25TakeoverOperation[];
  readonly beforeCatalogDigest: string;
  readonly afterCatalogDigest: string;
}, targetSchemas: ReadonlyMap<string, ArtifactRef>): readonly V25TakeoverStep[] {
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
      createTables.push({ kind: "create-table", table: operation.table, schemaRef: operation.schemaRef });
    }
  }
  const rebuilds: V25TakeoverStep[] = [];
  for (const [table, columns] of preserved) {
    const targetSchema = targetSchemas.get(table);
    if (!targetSchema) throw new Error("missing_rebuild_target_schema");
    rebuilt.add(table);
    rebuilds.push({ kind: "rebuild-table", table, targetSchema, preservedColumns: columns.slice().sort() });
  }
  const ordered: V25TakeoverStep[] = [
    ...archives,
    ...rebuilds,
    ...addColumns.filter(step => !rebuilt.has(step.table)),
    ...createTables,
    Object.freeze({ kind: "verify-catalog" as const, beforeCatalogDigest: plan.beforeCatalogDigest,
      afterCatalogDigest: plan.afterCatalogDigest }),
  ];
  return Object.freeze(ordered.map(step => Object.freeze(step)));
}
