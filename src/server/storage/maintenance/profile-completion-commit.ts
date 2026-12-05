import type { DbTransaction } from "../../db/driver.ts";
import { MaintenanceFailure } from "./error.ts";
import { maintenanceColumnsV2 } from "./maintenance-columns.ts";

type Dialect = "sqlite" | "postgres";
function reject(): never { throw new MaintenanceFailure("source_changed"); }
function one(count: number | null | undefined): void { if (count !== 1) reject(); }

export interface ProfileCompletionCommitInput {
  /** B 前态：v2 sealed + terminal null + 完整 15 列控制行。 */
  readonly expectedControl: Readonly<Record<string, string | number | null>>;
  /** B 后态：open + fence+1 + 清理迁移字段 + terminal binding。 */
  readonly after: {
    readonly fenceEpoch: number;
    readonly journalRecordRef: string;
    readonly journalDigest: string;
    readonly journalSequence: number;
    readonly terminalJson: string;
  };
  /** 客户端集合必须逐格不变。 */
  readonly expectedClients: readonly Record<string, unknown>[];
}

/** 提交 B 的唯一同事务控制转移：先 CAS 校验，再整行更新，最后回读。 */
export async function commitProfileCompletionInTx(tx: DbTransaction, dialect: Dialect,
  input: ProfileCompletionCommitInput): Promise<void> {
  const control = await tx.query<Record<string, unknown>>("SELECT * FROM storage_maintenance");
  if (control.length !== 1) reject();
  const row = control[0]!;
  if (Object.keys(row).length !== maintenanceColumnsV2.length
    || maintenanceColumnsV2.some(([name]) => !Object.hasOwn(row, name))
    || Number(row.protocol_version) !== 2 || row.admission !== "sealed"
    || row.profile_takeover_terminal_json !== null) reject();
  for (const [name, expected] of Object.entries(input.expectedControl)) {
    if (!Object.hasOwn(row, name)) reject();
    const actual = row[name];
    if (actual === undefined) reject();
    if (expected === null || actual === null) { if (actual !== expected) reject(); continue; }
    if (typeof expected === "number" || typeof actual === "number") {
      if (BigInt(expected) !== BigInt(actual as string | number)) reject();
    } else if (actual !== expected) reject();
  }
  const clients = await tx.query<Record<string, unknown>>("SELECT * FROM storage_source_clients");
  if (clients.length !== input.expectedClients.length) reject();
  const indexed = new Map<string, Record<string, unknown>>();
  for (const item of clients) {
    if (Object.keys(item).length !== 17 || typeof item.client_id !== "string") reject();
    indexed.set(item.client_id, item);
  }
  for (const expected of input.expectedClients) {
    const cell = (expected as Record<string, unknown>).client_id;
    if (!Array.isArray(cell) || cell[0] !== "text" || typeof cell[1] !== "string") reject();
    const id = Buffer.from(cell[1], "hex").toString("utf8");
    const actual = indexed.get(id);
    if (!actual) reject();
    for (const name of ["client_id", "database_instance_id", "entrypoint", "build_id", "protocol_version",
      "host_identity_json", "process_identity_json", "db_sessions_json", "registered_epoch", "observed_epoch",
      "drain_epoch", "drain_state", "drain_receipt_digest", "registered_at", "last_observed_at", "ended_at",
      "writer_format_digest"]) {
      const value = (expected as Record<string, unknown>)[name];
      if (!Array.isArray(value)) reject();
      const raw = actual[name];
      if (value[0] === "null") { if (raw !== null) reject(); }
      else if (value[0] === "text") {
        if (typeof raw !== "string" || Buffer.from(raw, "utf8").toString("hex") !== value[1]) reject();
      } else if (value[0] === "integer") {
        if (String(raw) !== value[1]) reject();
      } else reject();
    }
  }

  const changed = {
    admission: "open", fence_epoch: input.after.fenceEpoch, active_migration_id: null, plan_digest: null,
    journal_record_ref: input.after.journalRecordRef, journal_digest: input.after.journalDigest,
    journal_sequence: input.after.journalSequence, profile_takeover_terminal_json: input.after.terminalJson,
  };
  const assignments = Object.keys(changed).map((name, index) => `${name}=${dialect === "sqlite" ? "?" : `$${index + 1}`}`).join(",");
  const parameters: unknown[] = Object.values(changed);
  const predicates: string[] = [];
  for (const [name, expected] of Object.entries(input.expectedControl)) {
    const index = parameters.length + 1;
    predicates.push(`${name} IS ${dialect === "sqlite" ? "?" : `NOT DISTINCT FROM $${index}`}`);
    parameters.push(expected);
  }
  const result = await tx.exec(`UPDATE storage_maintenance SET ${assignments} WHERE ${predicates.join(" AND ")}`, parameters);
  one(typeof result === "number" ? result : (result as { changes?: number }).changes ?? null);

  const after = await tx.query<Record<string, unknown>>("SELECT * FROM storage_maintenance");
  if (after.length !== 1) reject();
  const current = after[0]!;
  if (current.admission !== "open" || Number(current.fence_epoch) !== input.after.fenceEpoch
    || current.active_migration_id !== null || current.plan_digest !== null
    || current.journal_record_ref !== input.after.journalRecordRef || current.journal_digest !== input.after.journalDigest
    || Number(current.journal_sequence) !== input.after.journalSequence
    || current.profile_takeover_terminal_json !== input.after.terminalJson
    || Number(current.protocol_version) !== 2) reject();
}
