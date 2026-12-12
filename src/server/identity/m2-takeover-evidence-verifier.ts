import { digestJson } from "../storage/maintenance/canonical.ts";

type P1View = { readonly table: string; readonly columns: readonly { readonly name: string; readonly declaredType: string }[] };

const shape = (views: readonly P1View[]) => views.map(view => ({
  table: view.table,
  columns: view.columns.map(column => ({ name: column.name, declaredType: column.declaredType })),
}));

/** DR-7：after = before 同形状；仅 control 两表替换为 protocol 2 契约列。 */
export function projectedAfterViews(before: readonly P1View[], expectedProtocol2: readonly P1View[],
  controlTables: readonly string[]) {
  const expectedByTable = new Map(expectedProtocol2.map(view => [view.table, view.columns]));
  return before.map(view => {
    if (!controlTables.includes(view.table)) return { table: view.table, columns: shape([view])[0]!.columns };
    const expectedColumns = expectedByTable.get(view.table);
    if (!expectedColumns) throw new Error("takeover_evidence_mismatch:control_schema_after_missing");
    const actualShape = shape([view])[0]!.columns;
    const expectedShape = shape([{ table: view.table, columns: expectedColumns }])[0]!.columns;
    if (digestJson(actualShape) !== digestJson(expectedShape))
      throw new Error("takeover_evidence_mismatch:control_schema_after");
    return { table: view.table, columns: expectedShape };
  });
}

export interface GuardEvidenceLike {
  readonly schemaBeforeDigest: string;
  readonly schemaAfterDigest: string;
  readonly guardBeforeDigest: string;
  readonly guardAfterDigest: string;
}

export interface TakeoverEvidenceCheck {
  readonly guardEvidence: GuardEvidenceLike;
  readonly planGuardTransition: GuardEvidenceLike;
  readonly actualBeforeDigest: string;
  readonly actualAfterDigest: string;
  readonly actualGuardBeforeDigest: string;
  readonly actualGuardAfterDigest: string;
  readonly expectedCoordinatorClientId: string;
  readonly actualCoordinatorHex: string;
  readonly controlObservationState: Record<string, unknown>;
  readonly actualControl: Record<string, unknown>;
}

function field(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * 提交 A 事务内在 DDL 后调用：任一 planned evidence 与真实回读不一致即抛错，
 * 使 control/authority 写入不执行，J_A 保留为未引用的失败尝试。
 */
export function verifyTakeoverEvidenceBeforeCommit(input: TakeoverEvidenceCheck): void {
  const guard = input.guardEvidence;
  const plan = input.planGuardTransition;
  for (const key of ["schemaBeforeDigest", "schemaAfterDigest", "guardBeforeDigest", "guardAfterDigest"] as const)
    if (guard[key] !== plan[key]) throw new Error(`takeover_evidence_mismatch:plan_${key}`);
  if (input.actualBeforeDigest !== guard.schemaBeforeDigest) throw new Error("takeover_evidence_mismatch:schema_before");
  if (input.actualAfterDigest !== guard.schemaAfterDigest)
    throw new Error(`takeover_evidence_mismatch:schema_after:${guard.schemaAfterDigest}:${input.actualAfterDigest}`);
  if (input.actualGuardBeforeDigest !== guard.guardBeforeDigest) throw new Error("takeover_evidence_mismatch:guard_before");
  if (input.actualGuardAfterDigest !== guard.guardAfterDigest) throw new Error("takeover_evidence_mismatch:guard_after");
  const actualCoordinator = Buffer.from(input.actualCoordinatorHex, "hex").toString("utf8");
  if (actualCoordinator !== input.expectedCoordinatorClientId) throw new Error("takeover_evidence_mismatch:coordinator");
  for (const key of ["database_instance_id", "admission", "protocol_version", "fence_epoch", "owner_generation",
    "journal_digest"] as const) {
    if (field(input.controlObservationState[key]) !== field(input.actualControl[key]))
      throw new Error(`takeover_evidence_mismatch:control_${key}`);
  }
}

export function takeoverSchemaDigest(views: readonly P1View[]): string { return digestJson(shape(views)); }
