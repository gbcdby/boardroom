import type { DbTransaction } from "../../db/driver.ts";
import { maintenanceColumnNames } from "./maintenance-columns.ts";
import { MaintenanceFailure } from "./error.ts";

function reject(): never { throw new MaintenanceFailure("source_changed"); }
function one(count: number): void { if (count !== 1) reject(); }

export interface V25TakeoverControlCommitInput {
  readonly expectedControl: Readonly<Record<string, string | number | null>>;
  readonly after: {
    readonly journalRecordRef: string;
    readonly journalDigest: string;
    readonly journalSequence: string;
    readonly guardManifestDigest: string;
  };
}

/**
 * 3B 迁移的同事务 control 更新：推进 journal 三字段 + guard_manifest_digest，
 * protocol_version 保持 2、admission 保持 sealed、terminal 保持 null（为提交 B 保留前置）。
 * guard digest 必须刷新为事务内重算的 post-state 值：含建表迁移会改变表集合，
 * 若不刷新，后续 withSourceLock 的 assertSqliteGuardCoverage 会因 manifest 过期而拒绝所有维护命令。
 * 整行 CAS：任何字段被并发改动即失败。不发布 journal、不推断 COMMIT。
 */
export async function commitV25TakeoverInTx(tx: DbTransaction, input: V25TakeoverControlCommitInput): Promise<void> {
  const control = await tx.query<Record<string, string | number | null>>("SELECT * FROM storage_maintenance");
  if (control.length !== 1) reject();
  const row = control[0]!;
  const names = maintenanceColumnNames(row);
  if (names.length !== Object.keys(row).length || names.some(name => !Object.hasOwn(row, name))) reject();
  if (Number(row.protocol_version) !== 2 || row.admission !== "sealed" || row.profile_takeover_terminal_json !== null) reject();
  // 更新前整行必须与 expectedControl 逐字段一致（含 journal 旧值）。
  if (Object.keys(input.expectedControl).length !== names.length) reject();
  for (const name of names) {
    const expected = input.expectedControl[name], actual = row[name];
    if (expected === undefined || actual === undefined) reject();
    if (expected === null || actual === null) { if (actual !== expected) reject(); continue; }
    if (typeof expected === "number" || typeof actual === "number") {
      if (BigInt(expected) !== BigInt(actual)) reject();
    } else if (actual !== expected) reject();
  }
  if (!/^[a-f0-9]{64}$/.test(input.after.journalDigest)
    || !/^[1-9][0-9]*$/.test(input.after.journalSequence)
    || !/^[a-f0-9]{64}$/.test(input.after.guardManifestDigest)
    || !input.after.journalRecordRef) reject();

  const changed = { journal_record_ref: input.after.journalRecordRef,
    journal_digest: input.after.journalDigest, journal_sequence: input.after.journalSequence,
    guard_manifest_digest: input.after.guardManifestDigest };
  const fields = Object.keys(changed);
  const assignments = fields.map(name => `${name}=?`).join(",");
  const predicates = names.map(name => `${name} IS ?`);
  const result = await tx.exec(`UPDATE storage_maintenance SET ${assignments} WHERE ${predicates.join(" AND ")}`,
    [...Object.values(changed), ...names.map(name => input.expectedControl[name] ?? null)]);
  one(typeof result === "number" ? result : 0);

  const after = await tx.query<Record<string, string | number | null>>("SELECT * FROM storage_maintenance");
  if (after.length !== 1) reject();
  const next = after[0]!;
  if (Number(next.protocol_version) !== 2 || next.admission !== "sealed" || next.profile_takeover_terminal_json !== null) reject();
  for (const [name, value] of Object.entries(changed)) {
    if (typeof value === "string" && /^[0-9]+$/.test(value) && name === "journal_sequence") {
      if (BigInt(next[name] as string) !== BigInt(value)) reject();
    } else if (next[name] !== value) reject();
  }
}
