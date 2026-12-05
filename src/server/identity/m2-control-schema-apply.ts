import type { DbTransaction } from "../db/driver.ts";
import { M2ControlSchemaSqlError, type M2ControlSchemaSqlPlan } from "./m2-control-schema-sql.ts";
import { canonicalJson, sha256 } from "../storage/maintenance/canonical.ts";

function fail(code: "invalid_footprint" | "unsupported_control_catalog"): never {
  throw new M2ControlSchemaSqlError(code);
}

async function zeroRows(tx: DbTransaction, checks: M2ControlSchemaSqlPlan["prechecks"]): Promise<void> {
  for (const check of checks) {
    if (check.expected !== "zero_rows") fail("invalid_footprint");
    const rows = await tx.query(check.sql, check.params);
    if (rows.length !== 0) fail("invalid_footprint");
  }
}

/**
 * 冻结计划的唯一生产执行器。计划由 buildM2ControlSchemaSql 从同一事务观察到的
 * catalog 生成；这里只按固定顺序执行，不接受回调、SQL 或成功标志，也不拥有事务。
 */
export async function applyM2ControlSchemaSql(tx: DbTransaction, plan: M2ControlSchemaSqlPlan, expectedFootprintDigest: string): Promise<void> {
  if (plan.kind !== "m2-control-schema-sql" || (plan.dialect !== "sqlite" && plan.dialect !== "postgres")) fail("invalid_footprint");
  const { digest, ...body } = plan;
  if (digest !== sha256(`boardroom:m2-control-schema-sql:internal\0${canonicalJson(body)}`)) fail("invalid_footprint");
  // 计划必须绑定到同一事务中从真实 catalog 读出的 footprint；仅靠无密钥摘要无法防伪造。
  if (!/^[a-f0-9]{64}$/.test(expectedFootprintDigest) || expectedFootprintDigest !== plan.footprintDigest) fail("invalid_footprint");
  if (plan.dialect === "postgres") {
    const current = await tx.query<{ name: string }>("SELECT current_schema() AS name");
    if (current.length !== 1 || current[0]!.name !== plan.namespace.name) fail("unsupported_control_catalog");
  }
  for (const lock of plan.locks) await tx.exec(lock.sql);
  await zeroRows(tx, plan.prechecks);
  for (const step of plan.writesBeforeCopyCheck) await tx.exec(step.sql);
  await zeroRows(tx, plan.copyChecks);
  for (const step of plan.cleanupWrites) await tx.exec(step.sql);
  await zeroRows(tx, plan.finalChecks);
}
