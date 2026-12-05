import type { DbTransaction } from "../../db/driver.ts";
import { MaintenanceFailure } from "./error.ts";
import { sourceClientColumns } from "./source-clients-read.ts";
import type { SourceClientRawRow } from "./types.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "../../identity/internal/m2-profile-writer-contract.ts";

type Cell = SourceClientRawRow[keyof SourceClientRawRow];
type Dialect = "sqlite" | "postgres";

export interface ProtocolActivationInput {
  /** v1 控制行的全部 14 个物理列值；terminal 槽位必须已存在且为 null。 */
  readonly expectedControl: Readonly<Record<string, string | number | null>>;
  readonly after: {
    readonly guardManifestDigest: string;
    readonly journalRecordRef: string;
    readonly journalDigest: string;
    readonly journalSequence: string;
  };
  /** v1（16 列）客户端行的原始 typed cells；升级后表中已有 17 列但 digest 全为 null。 */
  readonly expectedClients: readonly SourceClientRawRow[];
  /** coordinator 的 client_id 原始 hex 与已登记的 writer format digest（64 hex）。 */
  readonly coordinator: { readonly clientIdHex: string; readonly writerFormatDigest: string };
}

function reject(): never { throw new MaintenanceFailure("source_changed"); }
function one(count: number | null | undefined): void { if (count !== 1) reject(); }
function hex(value: unknown): value is string { return typeof value === "string" && /^(?:[a-f0-9]{2})*$/.test(value); }

/** 只对已经在同一事务完成 DDL 的库执行协议激活；每一步都是整行 CAS。 */
export async function activateProtocolInTx(tx: DbTransaction, dialect: Dialect, input: ProtocolActivationInput): Promise<void> {
  if (input.coordinator.writerFormatDigest !== M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest) reject();
  const coordinatorId = input.coordinator.clientIdHex.toLowerCase();
  const coordinators = input.expectedClients.filter(row => row.client_id[0] === "text" && row.client_id[1].toLowerCase() === coordinatorId);
  if (coordinators.length !== 1) reject();

  const control = await tx.query<Record<string, string | number | null>>("SELECT * FROM storage_maintenance");
  if (control.length !== 1) reject();
  const row = control[0]!;
  if (!Object.hasOwn(row, "profile_takeover_terminal_json") || row.profile_takeover_terminal_json !== null) reject();
  if (Number(row.protocol_version) !== 1) reject();
  for (const [name, expected] of Object.entries(input.expectedControl)) {
    if (!Object.hasOwn(row, name)) reject();
    const actual = row[name];
    if (actual === undefined) reject();
    if (expected === null || actual === null) { if (actual !== expected) reject(); continue; }
    if (typeof expected === "number" || typeof actual === "number") {
      if (BigInt(expected) !== BigInt(actual)) reject();
    } else if (actual !== expected) reject();
  }

  const clientRows = await tx.query<Record<string, unknown>>("SELECT * FROM storage_source_clients");
  if (clientRows.length !== input.expectedClients.length) reject();
  for (const observed of clientRows) {
    if (Object.keys(observed).length !== sourceClientColumns.length + 1
      || !Object.hasOwn(observed, "writer_format_digest") || observed.writer_format_digest !== null) reject();
  }

  for (const expected of input.expectedClients) {
    const isCoordinator = expected.client_id[0] === "text" && expected.client_id[1].toLowerCase() === coordinatorId;
    const offset = isCoordinator ? 1 : 0;
    const parameters: unknown[] = [];
    const predicates: string[] = [];
    for (const column of sourceClientColumns) {
      const cell: Cell = expected[column.name];
      if (cell[0] === "null") { predicates.push(`${column.name} IS NULL`); continue; }
      const index = parameters.length + 1 + offset;
      if (cell[0] === "text") {
        if (!hex(cell[1])) reject();
        predicates.push(dialect === "sqlite" ? `CAST(${column.name} AS BLOB) IS ?` :
          `convert_to(${column.name},current_setting('server_encoding')) IS NOT DISTINCT FROM decode($${index},'hex')`);
        parameters.push(dialect === "sqlite" ? Buffer.from(cell[1], "hex") : cell[1]);
      } else {
        predicates.push(`${column.name} IS ${dialect === "sqlite" ? "?" : `NOT DISTINCT FROM $${index}`}`);
        parameters.push(cell[1]);
      }
    }
    if (isCoordinator) parameters.unshift(input.coordinator.writerFormatDigest);
    const assignments = dialect === "sqlite"
      ? (isCoordinator ? "protocol_version=2, writer_format_digest=?" : "protocol_version=2")
      : (isCoordinator ? "protocol_version=2, writer_format_digest=convert_from(decode($1,'hex'),current_setting('server_encoding'))" : "protocol_version=2");
    const sql = `UPDATE storage_source_clients SET ${assignments} WHERE ${predicates.join(" AND ")} AND writer_format_digest IS NULL`;
    const result = await tx.exec(sql, parameters);
    one(typeof result === "number" ? result : (result as { changes?: number }).changes ?? null);
  }

  const changed = { protocol_version: 2, guard_manifest_digest: input.after.guardManifestDigest,
    journal_record_ref: input.after.journalRecordRef, journal_digest: input.after.journalDigest,
    journal_sequence: input.after.journalSequence };
  const assignments = Object.keys(changed).map((name, index) => `${name}=${dialect === "sqlite" ? "?" : `$${index + 1}`}`).join(",");
  const values = Object.values(changed);
  const predicates: string[] = [], parameters: unknown[] = [];
  for (const [name, expected] of Object.entries(input.expectedControl)) {
    const index = values.length + parameters.length + 1;
    predicates.push(`${name} IS ${dialect === "sqlite" ? "?" : `NOT DISTINCT FROM $${index}`}`);
    parameters.push(expected);
  }
  const result = await tx.exec(`UPDATE storage_maintenance SET ${assignments} WHERE ${predicates.join(" AND ")}`, [...values, ...parameters]);
  one(typeof result === "number" ? result : (result as { changes?: number }).changes ?? null);
}
