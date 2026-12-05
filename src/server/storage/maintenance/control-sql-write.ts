import type Database from "better-sqlite3";
import type { Client } from "pg";
import { MaintenanceFailure } from "./error.ts";
import { sourceClientRowFormat } from "./source-client-equality.ts";
import { sourceClientColumnsFor } from "./source-clients-read.ts";
import type { Json, SourceClientRawRow } from "./types.ts";
import type { ControlSqlMaintenance, ControlSqlPlan } from "./control-sql.ts";

const maintenanceColumns: Readonly<Record<keyof ControlSqlMaintenance, string>> = {
  singleton: "singleton", databaseInstanceId: "database_instance_id", admission: "admission", fenceEpoch: "fence_epoch",
  ownerGeneration: "owner_generation", activeMigrationId: "active_migration_id", planDigest: "plan_digest",
  controlRootJson: "control_root_json", mutexIdentityJson: "mutex_identity_json", journalRecordRef: "journal_record_ref",
  journalDigest: "journal_digest", journalSequence: "journal_sequence", protocolVersion: "protocol_version", guardManifestDigest: "guard_manifest_digest",
};
const terminal = "profile_takeover_terminal_json";
const keys = Object.keys(maintenanceColumns) as (keyof ControlSqlMaintenance)[];
const successorColumns = ["ownerGeneration", "journalRecordRef", "journalDigest", "journalSequence"] as const;
function changedColumns(plan: ControlSqlPlan): readonly (keyof ControlSqlMaintenance)[] {
  if (plan.transition === "sealed-successor") return successorColumns;
  if (plan.transition === "first-seal") return ["admission", ...successorColumns];
  if (plan.transition === "cancel-terminal") return ["admission", "fenceEpoch", "activeMigrationId", "planDigest", ...successorColumns];
  throw new MaintenanceFailure("journal_invalid");
}
function one(count: number | bigint | null): void { if (count !== 1 && count !== 1n) throw new MaintenanceFailure("source_changed"); }
function stateKeys(row: object): readonly string[] {
  return Object.hasOwn(row, terminal) ? [...keys, terminal] : keys;
}
function completeMaintenance(value: Record<string, unknown>[]): void {
  if (value.length !== 1) throw new MaintenanceFailure("schema_guard_incomplete");
  const row = value[0]!, expected = stateKeys(row);
  if (Object.keys(row).length !== expected.length
    || expected.some(key => !Object.hasOwn(row, key === terminal ? terminal : maintenanceColumns[key as keyof ControlSqlMaintenance]!))
    || Object.hasOwn(row, terminal) && row[terminal] !== null) throw new MaintenanceFailure("schema_guard_incomplete");
}
function physical(key: string): string {
  return key === terminal ? terminal : maintenanceColumns[key as keyof ControlSqlMaintenance]!;
}
function before(key: string, plan: ControlSqlPlan): unknown {
  return key === terminal ? null : plan.before.expectedMaintenance[key as keyof ControlSqlMaintenance];
}
function clientColumns(row: SourceClientRawRow) {
  return sourceClientColumnsFor(sourceClientRowFormat(row as unknown as Record<string, Json>) ?? "v1");
}
const cellOf = (value: SourceClientRawRow[keyof SourceClientRawRow]) => value[0] === "null" ? null
  : value[0] === "text" ? Buffer.from(value[1], "hex") : BigInt(value[1]);
const marker = (value: SourceClientRawRow[keyof SourceClientRawRow]) => value[0] === "text" ? "CAST(? AS TEXT)" : "?";

/** Only the adapter's already-held transaction passes its handle here. No input chooses SQL or columns. */
export function writeSqliteControlSql(db: Database.Database, plan: ControlSqlPlan): void {
  const changed = changedColumns(plan);
  const state = db.prepare("SELECT * FROM storage_maintenance").all() as Record<string, unknown>[];
  completeMaintenance(state);
  const allKeys = stateKeys(state[0]!);
  for (const change of plan.changes) {
    if (change.kind === "maintenance-registration") {
      const after = change.after, columns = clientColumns(after);
      one(db.prepare(`INSERT INTO storage_source_clients (${columns.map(column => column.name).join(",")}) VALUES (${columns.map(column => marker(after[column.name as keyof SourceClientRawRow])).join(",")})`)
        .run(...columns.map(column => cellOf(after[column.name as keyof SourceClientRawRow]))).changes);
    } else {
      const beforeRow = change.before, columns = clientColumns(beforeRow);
      const compare = columns.map(({ name }) => beforeRow[name as keyof SourceClientRawRow][0] === "text"
        ? `CAST(${name} AS BLOB) IS ?` : `${name} IS ?`).join(" AND ");
      one(db.prepare(`UPDATE storage_source_clients SET last_observed_at=${marker(change.after.last_observed_at)},ended_at=${marker(change.after.ended_at)} WHERE ${compare}`)
        .run(cellOf(change.after.last_observed_at), cellOf(change.after.ended_at),
          ...columns.map(column => cellOf(beforeRow[column.name as keyof SourceClientRawRow]))).changes);
    }
  }
  one(db.prepare(`UPDATE storage_maintenance SET ${changed.map(key => `${maintenanceColumns[key]}=?`).join(",")} WHERE ${allKeys.map(key => `${physical(key)} IS ?`).join(" AND ")}`)
    .run(...changed.map(key => plan.after.expectedMaintenance[key]), ...allKeys.map(key => before(key, plan))).changes);
}

/** The PG client and schema are fixed by the actual adapter, never by a mechanism input. */
export async function writePostgresControlSql(client: Client, plan: ControlSqlPlan): Promise<void> {
  const changed = changedColumns(plan);
  const state = (await client.query("SELECT * FROM storage_maintenance")).rows as Record<string, unknown>[];
  completeMaintenance(state);
  const allKeys = stateKeys(state[0]!);
  const expression = (value: SourceClientRawRow[keyof SourceClientRawRow], index: number) => value[0] === "text"
    ? `convert_from(decode($${index},'hex'),current_setting('server_encoding'))` : `$${index}`;
  const value = (cell: SourceClientRawRow[keyof SourceClientRawRow]) => cell[0] === "null" ? null : cell[1];
  for (const change of plan.changes) {
    if (change.kind === "maintenance-registration") {
      const after = change.after, columns = clientColumns(after);
      one((await client.query(`INSERT INTO storage_source_clients (${columns.map(column => column.name).join(",")}) VALUES (${columns.map((column, index) => expression(after[column.name as keyof SourceClientRawRow], index + 1)).join(",")})`,
        columns.map(column => value(after[column.name as keyof SourceClientRawRow])))).rowCount);
    } else {
      const beforeRow = change.before, columns = clientColumns(beforeRow);
      const where = columns.map((column, index) => beforeRow[column.name as keyof SourceClientRawRow][0] === "text"
        ? `convert_to(${column.name},current_setting('server_encoding')) IS NOT DISTINCT FROM decode($${index + 3},'hex')`
        : `${column.name} IS NOT DISTINCT FROM $${index + 3}`).join(" AND ");
      one((await client.query(`UPDATE storage_source_clients SET last_observed_at=${expression(change.after.last_observed_at, 1)},ended_at=${expression(change.after.ended_at, 2)} WHERE ${where}`,
        [value(change.after.last_observed_at), value(change.after.ended_at),
          ...columns.map(column => value(beforeRow[column.name as keyof SourceClientRawRow]))])).rowCount);
    }
  }
  one((await client.query(`UPDATE storage_maintenance SET ${changed.map((key, index) => `${maintenanceColumns[key]}=$${index + 1}`).join(",")} WHERE ${allKeys.map((key, index) => `${physical(key)} IS NOT DISTINCT FROM $${index + changed.length + 1}`).join(" AND ")}`,
    [...changed.map(key => plan.after.expectedMaintenance[key]), ...allKeys.map(key => before(key, plan))])).rowCount);
}
