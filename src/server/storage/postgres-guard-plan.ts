// Pure PostgreSQL storage guard planning. Native catalog provenance, query
// ordering, transaction ownership, and admission are caller obligations.
// No SQL is executed and detached values do not grant a storage capability.
import { createHash } from "node:crypto";
import { StorageMaintenanceError } from "./admission.ts";

export const STORAGE_CONTROL_TABLES = ["storage_maintenance", "storage_source_clients"] as const;
const excluded = new Set<string>(STORAGE_CONTROL_TABLES);
export function quoteStorageIdentifier(name: string): string { return `"${name.replaceAll('"','""')}"`; }
export function storageGuardTriggerName(table: string, event: string): string {
  return `br_storage_${createHash("sha256").update(table).digest("hex").slice(0,24)}_${event}`;
}
export const POSTGRES_STORAGE_GUARD_BODY = `DECLARE gate TEXT;
BEGIN
  EXECUTE format('SELECT admission FROM %I.storage_maintenance WHERE singleton=1 FOR SHARE', TG_TABLE_SCHEMA) INTO gate;
  IF gate IS NULL OR gate NOT IN ('open','draining') THEN
    RAISE EXCEPTION 'BOARDROOM_STORAGE_MAINTENANCE' USING ERRCODE='55000';
  END IF;
  RETURN NULL;
END;`;
export const POSTGRES_STORAGE_GUARD_FUNCTION_SQL = `CREATE FUNCTION boardroom_storage_write_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $maintenance$${POSTGRES_STORAGE_GUARD_BODY}$maintenance$`;

export const POSTGRES_GUARD_TABLE_ROWS_SQL = "SELECT c.relname AS name,c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relkind IN ('r','p','f') ORDER BY c.relname";
export const POSTGRES_GUARD_FUNCTION_ROWS_SQL = "SELECT p.prosrc,p.provolatile,p.prosecdef,p.prorettype::regtype::text AS result FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='boardroom_storage_write_guard'";
export const POSTGRES_GUARD_TRIGGER_ROWS_SQL = `SELECT t.tgname,c.relname,t.tgtype,t.tgenabled,t.tgisinternal,t.tgconstraint::text,p.proname,n.nspname AS function_schema,current_schema() AS schema
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace s ON s.oid=c.relnamespace
    JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE s.nspname=current_schema() AND t.tgname LIKE 'br_storage_%'`;
function invalid(): never { throw new StorageMaintenanceError("guard_incomplete"); }
function record(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
  const fields = Reflect.ownKeys(value);
  if (fields.length !== names.length || names.some(name => !Object.hasOwn(value, name))) invalid();
  // Actual PG rows / JSON values are plain own data properties, not getters.
  const entries = names.map(name => {
    const entry = Object.getOwnPropertyDescriptor(value, name);
    if (!entry || !("value" in entry) || !entry.enumerable) invalid();
    return [name, entry.value] as const;
  });
  return Object.fromEntries(entries);
}
function rows(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > 16384 || Reflect.ownKeys(value).length !== value.length + 1) invalid();
  return Array.from({length:value.length}, (_,index) => {
    const item = Object.getOwnPropertyDescriptor(value,String(index));
    if (!item || !("value" in item) || !item.enumerable) invalid();
    return item.value;
  });
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") ||
      Buffer.byteLength(value, "utf8") > 63 || Buffer.from(value, "utf8").toString("utf8") !== value) invalid();
  return value;
}
function strictTables(tables: readonly string[]): string[] {
  const seen = new Set<string>();
  return rows(tables).map(item => {
    const name = identifier(item);
    if (seen.has(name) || excluded.has(name)) invalid();
    seen.add(name);
    return name;
  });
}
export function postgresGuardTableNames(value: unknown): readonly string[] {
  const seen = new Set<string>();
  return Object.freeze(rows(value).map(item => {
    const r = record(item, ["name", "relkind"]);
    const name = identifier(r.name);
    if (r.relkind !== "r" || seen.has(name)) invalid();
    seen.add(name);
    return name;
  }).filter(t => !excluded.has(t)));
}
export function postgresGuardFunctionNeedsCreation(value: unknown, install: boolean): boolean {
  const entries = rows(value);
  if (typeof install !== "boolean") invalid();
  if (entries.length === 0 && install) return true;
  if (entries.length !== 1) invalid();
  const entry = record(entries[0], ["prosrc","provolatile","prosecdef","result"]);
  if (entry.prosrc !== POSTGRES_STORAGE_GUARD_BODY || entry.provolatile !== "v" ||
      entry.prosecdef !== false || entry.result !== "trigger") invalid();
  return false;
}
export interface PostgresGuardTriggerPlan {
  readonly missingTables: readonly string[];
  readonly manifestDigest: string;
}
export function postgresGuardTriggerSql(table: string): string {
  const valid = identifier(table);
  if (excluded.has(valid)) invalid();
  return `CREATE TRIGGER ${quoteStorageIdentifier(storageGuardTriggerName(valid,"write"))} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${quoteStorageIdentifier(valid)} FOR EACH STATEMENT EXECUTE FUNCTION boardroom_storage_write_guard()`;
}
export function postgresGuardTriggerPlan(
  tableNames: readonly string[], value: unknown, install: boolean, protocol: 1|2,
  expectedSchema?: string,
): PostgresGuardTriggerPlan {
  if (typeof install !== "boolean" || (protocol !== 1 && protocol !== 2)) invalid();
  if (expectedSchema !== undefined) identifier(expectedSchema);
  const tables = strictTables(tableNames);
  const guards = new Map<string, Record<string,unknown>>();
  for (const item of rows(value)) {
    const r = record(item, ["tgname","relname","tgtype","tgenabled","tgisinternal","tgconstraint",
      "proname","function_schema","schema"]);
    const name = identifier(r.tgname);
    if (guards.has(name)) invalid();
    guards.set(name, r);
  }
  const missingTables: string[] = [];
  for (const table of tables) {
    const name = storageGuardTriggerName(table,"write"), existing = guards.get(name);
    if (!existing && install) missingTables.push(table);
    else if (!existing || (existing.tgtype !== 62 && existing.tgtype !== "62") ||
        existing.tgenabled !== "O" || existing.tgisinternal !== false || existing.tgconstraint !== "0" ||
        existing.relname !== table || existing.proname !== "boardroom_storage_write_guard" ||
        typeof existing.schema !== "string" || existing.function_schema !== existing.schema ||
        (expectedSchema !== undefined && existing.schema !== expectedSchema)) invalid();
    guards.delete(name);
  }
  if (guards.size) invalid();
  // Preserve exact old property order/definition/native table order. Do not
  // re-sort by JS locale or change version/domain of historical manifest.
  const manifestDigest = createHash("sha256").update(JSON.stringify({
    protocol,kind:"postgres",tables,definition:POSTGRES_STORAGE_GUARD_BODY,
  })).digest("hex");
  return Object.freeze({missingTables:Object.freeze(missingTables),manifestDigest});
}

/**
 * Fixed fresh-only detached catalog operation. The caller must independently
 * bind these actual rows to the exact F1/F2 native transaction and approved
 * common schema roster. Returned data is a plan, never admission or evidence
 * that the statements ran. Re-observe with install=false before commit.
 */
export function planFreshPostgresGuardCatalog(input: unknown): Readonly<{
  contract: "FreshPgGuardPlan/r1"; createFunction: boolean;
  missingTables: readonly string[]; manifestDigest: string;
}> {
  const r = record(input, ["contract","schema","protocol","install","tableRows","functionRows","triggerRows"]);
  if (r.contract !== "FreshPgGuardCatalog/r1" || r.schema !== "boardroom_fresh" ||
      r.protocol !== 1 || typeof r.install !== "boolean") invalid();
  const tables = postgresGuardTableNames(r.tableRows);
  const createFunction = postgresGuardFunctionNeedsCreation(r.functionRows,r.install);
  const plan = postgresGuardTriggerPlan(tables,r.triggerRows,r.install,1,"boardroom_fresh");
  return Object.freeze({contract:"FreshPgGuardPlan/r1",createFunction,
    missingTables:plan.missingTables,manifestDigest:plan.manifestDigest});
}
