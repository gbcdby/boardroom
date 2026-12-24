/** #512 scoped marker barrier acceptance. Not F1/F2 install or F3 authority proof.
 * Run only against new task-owned loopback fixture databases and restricted role.
 * No automatic allocation, no ordinary application DSN or legacy engine. */
import test from "node:test";
import assert from "node:assert/strict";
import { Client, type PoolClient } from "pg";
import { transactionTestPostgresUrl } from "./helpers/transaction-test-postgres-url.ts";
import { assertOrdinaryPostgresDatabase, assertOrdinaryPostgresSchema, StorageMaintenanceError } from "../src/server/storage/admission.ts";
import { PostgresDriver } from "../src/server/db/drivers/postgres.ts";
import { registerStorageSourceClient } from "../src/server/storage/source-client.ts";
import { createPostgresMaintenanceAdapter } from "../src/server/storage/maintenance/postgres.ts";

function denied(reason: StorageMaintenanceError["reason"]): (e: unknown) => boolean {
  return e => e instanceof StorageMaintenanceError && e.reason === reason;
}
test("catalog result is exact boolean, malformed or unavailable fails closed", async () => {
  let calls = 0;
  const fake = (rows: unknown) => ({query: async (sql: string, args: unknown[]) => {
    calls++;
    assert.match(sql, /pg_catalog\.pg_namespace/);
    assert.match(sql, /OPERATOR\(pg_catalog\.=\)/);
    assert.deepEqual(args, ["boardroom_fresh_internal"]);
    return { rows };
  }}) as unknown as Pick<PoolClient,"query">;
  await assertOrdinaryPostgresDatabase(fake([{fresh_managed:false}]));
  await assert.rejects(assertOrdinaryPostgresDatabase(fake([{fresh_managed:true}])), denied("fresh_managed"));
  for (const malformed of [[], null, [{fresh_managed:"false"}], [{fresh_managed:null}], [{fresh_managed:false},{fresh_managed:false}]])
    await assert.rejects(assertOrdinaryPostgresDatabase(fake(malformed)), denied("metadata_invalid"));
  await assert.rejects(assertOrdinaryPostgresDatabase({ query: async () => {throw new Error("opaque");} } as unknown as Pick<PoolClient,"query">), denied("metadata_invalid"));
  assert.equal(calls, 7);
  assert.throws(() => assertOrdinaryPostgresSchema("boardroom_fresh_internal"), denied("fresh_managed"));
  assert.throws(() => assertOrdinaryPostgresSchema("BOARDROOM_FRESH_INTERNAL"), denied("fresh_managed"));
});

const url = transactionTestPostgresUrl();
assert.ok(url, "explicit private fixture DSN required (no skips)");
const base = new URL(url);
assert.equal(base.pathname, "/boardroom_f3_marker");
assert.equal(base.username, "f3_ordinary_role");
assert.equal(base.hostname, "127.0.0.1");
assert.ok(base.password);
function connection(name: "boardroom_f3_marker" | "boardroom_f3_ordinary" | "boardroom_f3_catalog_denied"): string {
  const target = new URL(base);
  target.pathname = "/" + name;
  return target.href;
}
const marker = connection("boardroom_f3_marker");
const ordinary = connection("boardroom_f3_ordinary");
const noCatalog = connection("boardroom_f3_catalog_denied");
async function inspect<T>(dsn: string, use: (client: Client)=>Promise<T>): Promise<T> {
  const client = new Client({connectionString:dsn});
  await client.connect();
  try { return await use(client); } finally { await client.end(); }
}
test("real reserved marker hidden by schema ACL and search_path still denies driver normal and NONE before DDL", async () => {
  const before = await inspect(marker, async client => (await client.query(`
    SELECT current_user AS user, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
      has_schema_privilege(current_user,'boardroom_fresh_internal','USAGE') AS marker_usage,
      has_database_privilege(current_user,current_database(),'CREATE') AS can_create,
      (SELECT count(*)::int FROM pg_catalog.pg_namespace WHERE nspname='would_create') AS absent,
      (SELECT value FROM shadow.probe) AS value FROM pg_catalog.pg_roles r WHERE rolname=current_user`)).rows[0]);
  assert.deepEqual(before,{user:"f3_ordinary_role",rolsuper:false,rolcreatedb:false,rolcreaterole:false,marker_usage:false,can_create:true,absent:0,value:"unchanged"});
  for (const initializationOnConnect of ["normal","none"] as const) {
    for (const schema of [undefined,"shadow","would_create"]) {
      const driver = new PostgresDriver({connectionString:marker, ...(schema === undefined ? {} : {schema}), initializationOnConnect});
      try { await assert.rejects(driver.connect(), denied("fresh_managed")); }
      finally { await driver.close(); }
    }
  }
  // Explicit caller options do not grant a fresh path; include case-folding deny.
  assert.throws(() => new PostgresDriver({connectionString:ordinary,schema:"boardroom_fresh_internal"}), denied("fresh_managed"));
  assert.throws(() => new PostgresDriver({connectionString:ordinary,schema:"BOARDROOM_FRESH_INTERNAL",initializationOnConnect:"none"}), denied("fresh_managed"));
  await inspect(marker, async client => {
    const row=(await client.query("SELECT (SELECT count(*)::int FROM pg_catalog.pg_namespace WHERE nspname='would_create') AS absent,(SELECT value FROM shadow.probe) AS value")).rows[0];
    assert.deepEqual(row,{absent:0,value:"unchanged"});
    await assert.rejects(client.query("SELECT * FROM boardroom_fresh_internal.secret_probe"),{code:"42501"});
  });
});

test("ordinary existing nonempty PG positively absent marker remains readable/writable", async () => {
  const driver=new PostgresDriver({connectionString:ordinary,schema:"ordinary_app"});
  try {
    await driver.connect();
    assert.deepEqual(await driver.query("SELECT value FROM probe"),[{value:"before"}]);
    assert.equal(await driver.exec("UPDATE probe SET value=? WHERE id=?",["after",1]),1);
    assert.deepEqual(await driver.query("SELECT value FROM probe"),[{value:"after"}]);
    const state=await driver.readSnapshot(snapshot=>snapshot.query("SELECT value FROM probe"));
    assert.deepEqual(state,[{value:"after"}]);
  } finally { await driver.close(); }
  // Same service, independent DB remains ordinary; no reserved namespace created.
  await inspect(ordinary, async client => await assertOrdinaryPostgresDatabase(client));
});

test("actual catalog privilege denied is not a negative marker proof", async () => {
  const driver=new PostgresDriver({connectionString:noCatalog,schema:"would_create"});
  try { await assert.rejects(driver.connect(), denied("metadata_invalid")); }
  finally { await driver.close(); }
});

test("direct source-client and legacy maintenance adapter reject marked DB", async () => {
  const db=new PostgresDriver({connectionString:marker,schema:"shadow",initializationOnConnect:"none"});
  const database={kind:"postgres" as const, connectionString:marker,schema:"shadow"};
  try {
    await assert.rejects(registerStorageSourceClient({db,database,entrypoint:"owned-background"}), denied("fresh_managed"));
    const adapter=await createPostgresMaintenanceAdapter(database,undefined);
    try { await assert.rejects(adapter.observe(), /schema_guard_incomplete \(fresh-managed-source\)/); }
    finally { await adapter.close(); }
  } finally { await db.close(); }
});
