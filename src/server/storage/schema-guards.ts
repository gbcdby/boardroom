import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { PoolClient } from "pg";
import { readSqliteMaintenanceState, readPostgresMaintenanceState, StorageMaintenanceError } from "./admission.ts";

import { STORAGE_CONTROL_TABLES, quoteStorageIdentifier as quote, storageGuardTriggerName as triggerName,
  POSTGRES_STORAGE_GUARD_FUNCTION_SQL, POSTGRES_GUARD_TABLE_ROWS_SQL,
  POSTGRES_GUARD_FUNCTION_ROWS_SQL, POSTGRES_GUARD_TRIGGER_ROWS_SQL,
  postgresGuardTableNames, postgresGuardFunctionNeedsCreation, postgresGuardTriggerPlan,
  postgresGuardTriggerSql } from "./postgres-guard-plan.ts";
export { STORAGE_CONTROL_TABLES } from "./postgres-guard-plan.ts";
const excluded = new Set<string>(STORAGE_CONTROL_TABLES);
const events = ["insert","update","delete"] as const;
function sqliteGuard(table: string, event: typeof events[number]): string {
  return `CREATE TRIGGER ${quote(triggerName(table,event))} BEFORE ${event.toUpperCase()} ON ${quote(table)}
WHEN COALESCE((SELECT admission FROM storage_maintenance WHERE singleton=1),'sealed') NOT IN ('open','draining')
BEGIN SELECT RAISE(ABORT,'BOARDROOM_STORAGE_MAINTENANCE'); END`;
}
function sqliteManifest(tables: readonly string[], protocol: 1 | 2): string {
  return createHash("sha256").update(JSON.stringify({protocol,kind:"sqlite",tables,
    definition:tables.flatMap(t=>events.map(e=>sqliteGuard(t,e)))})).digest("hex");
}
/** 纯计算：给定表集合计算 sqlite guard manifest，不读取库、不检查触发器是否安装。 */
export function sqliteGuardManifestForTables(tables: readonly string[], protocol: 1 | 2): string {
  return sqliteManifest(tables, protocol);
}
/** 纯计算：给定表集合返回应安装的确定性守卫触发器（名称+SQL），供受信事务为新建表安装。 */
export function sqliteGuardTriggersForTables(tables: readonly string[]): readonly { readonly name: string; readonly sql: string }[] {
  return tables.flatMap(table => events.map(event => ({ name: triggerName(table, event), sql: sqliteGuard(table, event) })));
}
function sqliteTables(db: Database.Database): string[] {
  const rows = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name:string;sql:string}[];
  if (rows.some(r=>/^CREATE VIRTUAL TABLE/i.test(r.sql))) throw new StorageMaintenanceError("guard_incomplete");
  return rows.map(r=>r.name).filter(t=>!excluded.has(t));
}
function sqliteVerify(db: Database.Database, install: boolean, protocol: 1 | 2): string {
  const tables = sqliteTables(db);
  const guards = new Map((db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'").all() as {name:string;sql:string}[]).map(r=>[r.name,r.sql]));
  for (const table of tables) for (const event of events) {
    const name=triggerName(table,event), sql=sqliteGuard(table,event), existing=guards.get(name);
    if (existing === undefined && install) db.exec(sql);
    else if (existing !== sql) throw new StorageMaintenanceError("guard_incomplete");
    guards.delete(name);
  }
  if (guards.size) throw new StorageMaintenanceError("guard_incomplete");
  return sqliteManifest(tables,protocol);
}
/** 只计算当前实际安装的 guard manifest；不读取控制行、不比较、不修复。 */
export function sqliteGuardManifest(db: Database.Database, protocol: 1 | 2): string {
  return sqliteVerify(db,false,protocol);
}
/** 从同一事务读到的实际表/触发器计算并验证 manifest，不读取控制行。 */
export function sqliteGuardManifestFromRows(tables: readonly string[],
  triggers: readonly { readonly name: string; readonly sql: string }[], protocol: 1 | 2): string {
  const guards = new Map(triggers.map(item => [item.name, item.sql]));
  for (const table of tables) for (const event of events) {
    const name = triggerName(table, event);
    if (guards.get(name) !== sqliteGuard(table, event)) throw new StorageMaintenanceError("guard_incomplete");
    guards.delete(name);
  }
  if (guards.size) throw new StorageMaintenanceError("guard_incomplete");
  return sqliteManifest(tables, protocol);
}
export function assertSqliteGuardCoverage(db: Database.Database): string {
  const state=readSqliteMaintenanceState(db,true)!;
  const hash=sqliteVerify(db,false,state.protocolVersion);
  if (hash!==state.guardManifestDigest) throw new StorageMaintenanceError("guard_incomplete");
  return hash;
}
/** Called only inside an admitted schema migration's real transaction, never as auto-repair. */
export function extendSqliteStorageGuards(db: Database.Database): void {
  const state=readSqliteMaintenanceState(db);
  if (!state) return;
  if (!db.inTransaction) throw new StorageMaintenanceError("metadata_invalid");
  const hash=sqliteVerify(db,true,state.protocolVersion);
  db.prepare("UPDATE storage_maintenance SET guard_manifest_digest=? WHERE singleton=1").run(hash);
}

async function pgTables(client: Pick<PoolClient,"query">): Promise<readonly string[]> {
  const rows=(await client.query(POSTGRES_GUARD_TABLE_ROWS_SQL)).rows;
  return postgresGuardTableNames(rows);
}
async function pgVerify(client: Pick<PoolClient,"query">, install:boolean, protocol: 1 | 2): Promise<string> {
  const tables=await pgTables(client);
  const functions=(await client.query(POSTGRES_GUARD_FUNCTION_ROWS_SQL)).rows;
  if (postgresGuardFunctionNeedsCreation(functions,install)) await client.query(POSTGRES_STORAGE_GUARD_FUNCTION_SQL);
  const rows=(await client.query(POSTGRES_GUARD_TRIGGER_ROWS_SQL)).rows;
  const plan=postgresGuardTriggerPlan(tables,rows,install,protocol);
  for (const table of plan.missingTables) await client.query(postgresGuardTriggerSql(table));
  return plan.manifestDigest;
}
/** 只计算当前实际安装的 guard manifest；不读取控制行、不比较、不修复。 */
export async function postgresGuardManifest(client: Pick<PoolClient,"query">, protocol: 1 | 2): Promise<string> {
  return pgVerify(client,false,protocol);
}
export async function assertPostgresGuardCoverage(client: Pick<PoolClient,"query">): Promise<string> {
  const state=(await readPostgresMaintenanceState(client,{required:true}))!;
  const hash=await pgVerify(client,false,state.protocolVersion);
  if (hash!==state.guardManifestDigest) throw new StorageMaintenanceError("guard_incomplete");
  return hash;
}
/** The migration runner owns BEGIN/COMMIT and has already checked existing guards. */
export async function extendPostgresStorageGuards(client: Pick<PoolClient,"query">): Promise<void> {
  const state=await readPostgresMaintenanceState(client);
  if (!state) return;
  const hash=await pgVerify(client,true,state.protocolVersion);
  await client.query("UPDATE storage_maintenance SET guard_manifest_digest=$1 WHERE singleton=1",[hash]);
}
