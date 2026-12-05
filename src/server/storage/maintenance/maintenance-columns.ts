/** Two exact physical profiles for storage_maintenance during the v1→v2
 * transition. The terminal column is only a nullable slot at this stage;
 * protocol activation is a separate trusted-maintenance slice. */
export const maintenanceColumnsV1 = [
  ["singleton", "INTEGER", "23", false], ["database_instance_id", "TEXT", "25", false],
  ["control_root_json", "TEXT", "25", true], ["mutex_identity_json", "TEXT", "25", true],
  ["fence_epoch", "BIGINT", "20", false], ["admission", "TEXT", "25", false],
  ["active_migration_id", "TEXT", "25", true], ["plan_digest", "TEXT", "25", true],
  ["owner_generation", "BIGINT", "20", false], ["journal_record_ref", "TEXT", "25", true],
  ["journal_digest", "TEXT", "25", true], ["journal_sequence", "BIGINT", "20", false],
  ["protocol_version", "INTEGER", "23", false], ["guard_manifest_digest", "TEXT", "25", false],
] as const;

export const maintenanceTerminalColumn = ["profile_takeover_terminal_json", "TEXT", "25", true] as const;
export const maintenanceColumnsV2 = [...maintenanceColumnsV1, maintenanceTerminalColumn] as const;

export function maintenanceColumnsFor(row: object) {
  return Object.hasOwn(row, "profile_takeover_terminal_json") ? maintenanceColumnsV2 : maintenanceColumnsV1;
}

export function maintenanceColumnNames(row: object): readonly string[] {
  return maintenanceColumnsFor(row).map(([name]) => name);
}
