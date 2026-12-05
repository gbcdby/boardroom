import { MaintenanceFailure } from "./error.ts";
import { sourceClientRawRowAnySchema, sourceClientsEncodingSchema } from "./source-clients.ts";
import type { SourceClientRawRow, SourceClientsRosterV1, SourceRef } from "./types.ts";

/** Native v18 positions, before any cast. Both real backend readers consume this profile. */
export const sourceClientColumns = [
  { name: "client_id", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "database_instance_id", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "entrypoint", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "build_id", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "protocol_version", sqlite: "INTEGER", postgres: "23", nullable: false },
  { name: "host_identity_json", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "process_identity_json", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "db_sessions_json", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "registered_epoch", sqlite: "BIGINT", postgres: "20", nullable: false },
  { name: "observed_epoch", sqlite: "BIGINT", postgres: "20", nullable: false },
  { name: "drain_epoch", sqlite: "BIGINT", postgres: "20", nullable: true },
  { name: "drain_state", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "drain_receipt_digest", sqlite: "TEXT", postgres: "25", nullable: true },
  { name: "registered_at", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "last_observed_at", sqlite: "TEXT", postgres: "25", nullable: false },
  { name: "ended_at", sqlite: "TEXT", postgres: "25", nullable: true },
] as const satisfies readonly { readonly name: keyof SourceClientRawRow; readonly sqlite: string;
  readonly postgres: string; readonly nullable: boolean }[];

/** v2 appends exactly one nullable text column; every earlier position is unchanged. */
export const writerFormatDigestColumn = {
  name: "writer_format_digest", sqlite: "TEXT", postgres: "25", nullable: true,
} as const;
export const sourceClientColumnsV2 = [...sourceClientColumns, writerFormatDigestColumn] as const;
export type SourceClientFormat = "v1" | "v2";

export function sourceClientColumnsFor(format: SourceClientFormat) {
  return format === "v1" ? sourceClientColumns : sourceClientColumnsV2;
}

/** The verified catalog selects one exact profile; unknown or mixed columns are rejected. */
export function sourceClientFormatForColumns(columns: readonly { readonly name: string }[]): SourceClientFormat | null {
  const matches = (profile: readonly { readonly name: string }[]) =>
    columns.length === profile.length && profile.every((column, index) => columns[index]?.name === column.name);
  if (matches(sourceClientColumns)) return "v1";
  if (matches(sourceClientColumnsV2)) return "v2";
  return null;
}

export function invalidSourceClients(): never { throw new MaintenanceFailure("snapshot_invalid", "source-clients"); }
export function sourceClientsEncoding(backend: SourceRef["kind"], name: unknown): SourceClientsRosterV1["textEncoding"] {
  const result = sourceClientsEncodingSchema.safeParse({ backend, name });
  if (!result.success) throw new MaintenanceFailure("schema_guard_incomplete", "source-clients");
  return result.data;
}
export function sourceClientsHex(value: unknown, byteCount: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-fA-F0-9]{2})*$/.test(value)
    || typeof byteCount !== "bigint" || byteCount < 0n || BigInt(value.length) !== byteCount * 2n) invalidSourceClients();
  return value.toLowerCase();
}
export function sourceClientsRows(values: readonly unknown[], count: bigint): readonly SourceClientRawRow[] {
  if (count < 0n) invalidSourceClients();
  if (BigInt(values.length) !== count) throw new MaintenanceFailure("source_changed", "source-clients");
  const ids = new Set<string>();
  const rows = values.map(value => {
    const result = sourceClientRawRowAnySchema.safeParse(value);
    if (!result.success || ids.has(result.data.client_id[1])) invalidSourceClients();
    ids.add(result.data.client_id[1]);
    return result.data;
  });
  if (new Set(rows.map(row => row.protocol_version[1])).size > 1
    || new Set(rows.map(row => Object.hasOwn(row, "writer_format_digest"))).size > 1) invalidSourceClients();
  // Native query order is not part of the full-row relation. Match the roster
  // and replay's unsigned original ID bytes only after every row is validated.
  return rows.sort((a, b) => a.client_id[1] < b.client_id[1] ? -1 : a.client_id[1] > b.client_id[1] ? 1 : 0) as unknown as readonly SourceClientRawRow[];
}
