import type { DbTransaction } from "../../db/driver.ts";
import type { M2RewriteFootprint } from "../../identity/m2-rewrite-footprint.ts";
import { commitAInTx, type CommitAInput, type CommitAResult } from "../../identity/config-takeover-commit.ts";
import { activateProtocolInTx } from "./protocol-activate.ts";
import { MaintenanceFailure } from "./error.ts";
import { sqliteGuardManifestForTables, sqliteGuardManifestFromRows, sqliteGuardTriggersForTables, STORAGE_CONTROL_TABLES } from "../schema-guards.ts";
import { COMMIT_A_TABLES } from "../../identity/m2-takeover-a-ddl.ts";
import { sourceClientColumnsV2 } from "./source-clients-read.ts";
import { maintenanceColumnsV2 } from "./maintenance-columns.ts";
import type { SourceClientRawRow } from "./types.ts";

type Dialect = "sqlite" | "postgres";

export interface ProfileTakeoverCommitInput {
  readonly controlBefore: Readonly<Record<string, string | number | null>>;
  readonly clientsBefore: readonly SourceClientRawRow[];
  readonly activation: {
    readonly guardManifestDigest: string;
    readonly journalRecordRef: string;
    readonly journalDigest: string;
    readonly journalSequence: string;
    readonly coordinator: { readonly clientIdHex: string; readonly writerFormatDigest: string };
  };
  readonly commitA: CommitAInput;
}

function reject(): never { throw new MaintenanceFailure("source_changed"); }

/**
 * 提交 A 的同事务编排：协议激活 → commit A → 回读。
 * 两表 DDL 必须已由 applyM2ControlSchemaSql 在同一事务完成；这里不发布 journal、不推断 COMMIT 结果。
 */
export async function commitProfileTakeoverInTx(tx: DbTransaction, dialect: Dialect,
  input: ProfileTakeoverCommitInput, now: () => string): Promise<CommitAResult> {
  const control = await tx.query<Record<string, unknown>>("SELECT * FROM storage_maintenance");
  if (control.length !== 1) reject();
  const row = control[0]!;
  if (Object.keys(row).length !== maintenanceColumnsV2.length
    || maintenanceColumnsV2.some(([name]) => !Object.hasOwn(row, name))
    || Number(row.protocol_version) !== 1 || row.admission !== "sealed"
    || row.profile_takeover_terminal_json !== null) reject();
  const clients = await tx.query<Record<string, unknown>>("SELECT * FROM storage_source_clients");
  if (clients.length !== input.clientsBefore.length
    || clients.some(item => Object.keys(item).length !== sourceClientColumnsV2.length
      || item.writer_format_digest !== null)) reject();

  if (dialect !== "sqlite") reject();
  const tables = (await tx.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
    .map(item => item.name).filter(name => !STORAGE_CONTROL_TABLES.includes(name as typeof STORAGE_CONTROL_TABLES[number]));
  // DR-27：写入前只按确定性表集验证 digest；触发器在 commitAInTx 之后安装，避免 sealed 下阻断自身写入。
  if (sqliteGuardManifestForTables(tables, 2) !== input.activation.guardManifestDigest) reject();

  await activateProtocolInTx(tx, dialect, {
    expectedControl: input.controlBefore,
    after: { guardManifestDigest: input.activation.guardManifestDigest,
      journalRecordRef: input.activation.journalRecordRef, journalDigest: input.activation.journalDigest,
      journalSequence: input.activation.journalSequence },
    expectedClients: input.clientsBefore,
    coordinator: input.activation.coordinator,
  });

  const committed = await commitAInTx(tx, input.commitA, now);

  const installedTriggers = new Set((await tx.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'")).map(row => row.name));
  for (const trigger of sqliteGuardTriggersForTables(COMMIT_A_TABLES)) {
    if (!installedTriggers.has(trigger.name)) await tx.exec(trigger.sql);
  }
  const finalTriggers = await tx.query<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'");
  if (sqliteGuardManifestFromRows(tables, finalTriggers, 2) !== input.activation.guardManifestDigest) reject();

  const afterControl = await tx.query<Record<string, unknown>>("SELECT * FROM storage_maintenance");
  if (afterControl.length !== 1 || Object.keys(afterControl[0]!).length !== maintenanceColumnsV2.length
    || maintenanceColumnsV2.some(([name]) => !Object.hasOwn(afterControl[0]!, name))
    || Number(afterControl[0]!.protocol_version) !== 2
    || afterControl[0]!.profile_takeover_terminal_json !== null
    || afterControl[0]!.guard_manifest_digest !== input.activation.guardManifestDigest) reject();
  const afterClients = await tx.query<Record<string, unknown>>("SELECT * FROM storage_source_clients");
  if (afterClients.length !== input.clientsBefore.length
    || afterClients.some(item => Object.keys(item).length !== sourceClientColumnsV2.length)) reject();
  return committed;
}
