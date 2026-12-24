import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import {
  POSTGRES_STORAGE_GUARD_BODY, POSTGRES_STORAGE_GUARD_FUNCTION_SQL,
  POSTGRES_GUARD_TABLE_ROWS_SQL, POSTGRES_GUARD_FUNCTION_ROWS_SQL, POSTGRES_GUARD_TRIGGER_ROWS_SQL,
  postgresGuardTableNames, postgresGuardFunctionNeedsCreation, postgresGuardTriggerPlan,
  postgresGuardTriggerSql, planFreshPostgresGuardCatalog,
} from "../src/server/storage/postgres-guard-plan.ts";
import { postgresGuardManifest, extendPostgresStorageGuards } from "../src/server/storage/schema-guards.ts";

// Exact historical PG digest golden obtained from pre-change 92e722c2 source
// with the same detached/mock PG rows, no database. Native ORDER BY sequence
// is deliberately not JS-sorted; quoted and UTF-8 identifiers are preserved.
const golden1 = "2dac971ea44f5bbcaa4aa0b53b066cc613c9fdb40d64765fce455ebf01d8d188";
const golden2 = "15774ecc755ebe89a5dd66807aa496c8abdfd5a44b0baa8e7bac709c6459dfad";
const tables = ["agents",'quote"table',"storage_maintenance","storage_source_clients","任务","tasks"];
const tableRows = tables.map(name => ({name,relkind:"r"}));
const expectedTables = ["agents",'quote"table',"任务","tasks"];
const historicalBody = `DECLARE gate TEXT;
BEGIN
  EXECUTE format('SELECT admission FROM %I.storage_maintenance WHERE singleton=1 FOR SHARE', TG_TABLE_SCHEMA) INTO gate;
  IF gate IS NULL OR gate NOT IN ('open','draining') THEN
    RAISE EXCEPTION 'BOARDROOM_STORAGE_MAINTENANCE' USING ERRCODE='55000';
  END IF;
  RETURN NULL;
END;`;
const name = (t:string) => `br_storage_${createHash("sha256").update(t).digest("hex").slice(0,24)}_write`;
const triggers = expectedTables.map(t => ({tgname:name(t),relname:t,tgtype:62,tgenabled:"O",
  tgisinternal:false,tgconstraint:"0",proname:"boardroom_storage_write_guard",function_schema:"expected",schema:"expected"}));
const functions = [{prosrc:historicalBody,provolatile:"v",prosecdef:false,result:"trigger"}];
const state = {singleton:1,database_instance_id:"a".repeat(32),control_root_json:null,mutex_identity_json:null,
  fence_epoch:"0",admission:"open",active_migration_id:null,plan_digest:null,owner_generation:"0",
  journal_record_ref:null,journal_digest:null,journal_sequence:"0",protocol_version:1,guard_manifest_digest:"0".repeat(64)};
function fakeClient(install:boolean, fresh=false) {
  const calls: {sql:string, params:unknown[]}[] = [];
  const client = {query:async(sql:string,params:unknown[]=[]) => {
    calls.push({sql,params});
    if(sql === "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name) AS fresh_managed") {
      assert.deepEqual(params,["boardroom_fresh_internal"]); return {rows:[{fresh_managed:fresh}]};
    }
    if(sql.startsWith("SELECT to_regclass")) return {rows:[{maintenance:"storage_maintenance",migrations:"schema_migrations"}]};
    if(sql.startsWith("SELECT * FROM storage_maintenance")) return {rows:[state]};
    if(sql === POSTGRES_GUARD_TABLE_ROWS_SQL) return {rows:tableRows};
    if(sql === POSTGRES_GUARD_FUNCTION_ROWS_SQL) return {rows:install?[]:functions};
    if(sql === POSTGRES_GUARD_TRIGGER_ROWS_SQL) return {rows:install?[]:triggers};
    if(sql.startsWith("CREATE FUNCTION")||sql.startsWith("CREATE TRIGGER")||sql.startsWith("UPDATE storage_maintenance")) return {rows:[]};
    throw Error("unexpected query");
  }} as unknown as Pick<PoolClient,"query">;
  return {client,calls};
}
const denied = (run:()=>unknown) => assert.throws(run, /guard_incomplete/);

test("old exact PG guard digests and deterministic SQL survive pure extraction", async () => {
  const t=postgresGuardTableNames(tableRows);
  assert.deepEqual(t,expectedTables);
  assert.equal(POSTGRES_STORAGE_GUARD_BODY,historicalBody);
  assert.equal(postgresGuardFunctionNeedsCreation(functions,false),false);
  assert.deepEqual(postgresGuardTriggerPlan(t,triggers,false,1,"expected"),{missingTables:[],manifestDigest:golden1});
  assert.equal(postgresGuardTriggerPlan(t,triggers,false,2,"expected").manifestDigest,golden2);
  const ordinary=fakeClient(false);
  assert.equal(await postgresGuardManifest(ordinary.client,1),golden1);
  assert.equal(await postgresGuardManifest(ordinary.client,2),golden2);
  assert.deepEqual(ordinary.calls.map(x=>x.sql),[
    POSTGRES_GUARD_TABLE_ROWS_SQL,POSTGRES_GUARD_FUNCTION_ROWS_SQL,POSTGRES_GUARD_TRIGGER_ROWS_SQL,
    POSTGRES_GUARD_TABLE_ROWS_SQL,POSTGRES_GUARD_FUNCTION_ROWS_SQL,POSTGRES_GUARD_TRIGGER_ROWS_SQL]);
  assert.equal(postgresGuardFunctionNeedsCreation([],true),true);
  assert.deepEqual(postgresGuardTriggerPlan(t,[],true,1).missingTables,expectedTables);
  const install=fakeClient(true);
  await extendPostgresStorageGuards(install.client);
  assert.deepEqual(install.calls[0],{sql:"SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name) AS fresh_managed",params:["boardroom_fresh_internal"]});
  assert.deepEqual(install.calls.slice(3),[
    {sql:POSTGRES_GUARD_TABLE_ROWS_SQL,params:[]},
    {sql:POSTGRES_GUARD_FUNCTION_ROWS_SQL,params:[]},
    {sql:`CREATE FUNCTION boardroom_storage_write_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $maintenance$${historicalBody}$maintenance$`,params:[]},
    {sql:POSTGRES_GUARD_TRIGGER_ROWS_SQL,params:[]},
    ...expectedTables.map(table=>({sql:`CREATE TRIGGER "${name(table)}" BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${table.replaceAll('"','""')}" FOR EACH STATEMENT EXECUTE FUNCTION boardroom_storage_write_guard()`,params:[]})),
    {sql:"UPDATE storage_maintenance SET guard_manifest_digest=$1 WHERE singleton=1",params:[golden1]},
  ]);
  const marked=fakeClient(true,true);
  await assert.rejects(extendPostgresStorageGuards(marked.client), /fresh_managed/);
  assert.equal(marked.calls.length,1); // No ordinary guard DDL or control row reads.
  assert.equal(postgresGuardTriggerSql('quote"table'),
    `CREATE TRIGGER "${name('quote"table')}" BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "quote""table" FOR EACH STATEMENT EXECUTE FUNCTION boardroom_storage_write_guard()`);
});

test("detached typed rows reject malformed shapes, duplicate/unsupported tables and wrong function",()=>{
  denied(()=>postgresGuardTableNames([tableRows[0],tableRows[0]]));
  denied(()=>postgresGuardTableNames([{name:"partition",relkind:"p"}]));
  denied(()=>postgresGuardTableNames([{name:42,relkind:"r"}]));
  denied(()=>postgresGuardTableNames([{name:"bad\0",relkind:"r"}]));
  denied(()=>postgresGuardTableNames([{name:"x".repeat(64),relkind:"r"}]));
  denied(()=>postgresGuardTableNames([{name:"agents",relkind:"r",extra:true}]));
  const sparse = new Array(1);
  denied(()=>postgresGuardTableNames(sparse));
  denied(()=>postgresGuardFunctionNeedsCreation([],false));
  denied(()=>postgresGuardFunctionNeedsCreation([...functions,...functions],true));
  denied(()=>postgresGuardFunctionNeedsCreation([{...functions[0],prosrc:historicalBody+" "}],true));
  denied(()=>postgresGuardFunctionNeedsCreation([{...functions[0],prosecdef:true}],true));
  denied(()=>postgresGuardFunctionNeedsCreation([{...functions[0],provolatile:"s"}],true));
  denied(()=>postgresGuardFunctionNeedsCreation([{...functions[0],get result(){throw Error("getter");}}],true));
});

test("detached guard planning is fail-closed on collisions, wrong scope, metadata or missing admission",()=>{
  const t=postgresGuardTableNames(tableRows);
  const changed=(patch:Record<string,unknown>)=>[{...triggers[0],...patch},...triggers.slice(1)];
  for (const patch of [{tgtype:"062"},{tgenabled:"D"},{tgisinternal:true},{tgconstraint:"1"},
    {relname:"other"},{proname:"bad"},{function_schema:"wrong"},{schema:"wrong"},{unreviewed:1}])
    denied(()=>postgresGuardTriggerPlan(t,changed(patch),true,1,"expected"));
  denied(()=>postgresGuardTriggerPlan(t,changed({schema:"else",function_schema:"else"}),true,1,"expected"));
  denied(()=>postgresGuardTriggerPlan(t,[...triggers,triggers[0]],true,1));
  denied(()=>postgresGuardTriggerPlan(t,triggers.slice(1),false,1));
  denied(()=>postgresGuardTriggerPlan(t,[...triggers,{...triggers[0],tgname:"br_storage_surplus"}],true,1));
  denied(()=>postgresGuardTriggerPlan(["storage_maintenance"],[],true,1));
  denied(()=>postgresGuardTriggerPlan(["agents","agents"],[],true,1));
  denied(()=>postgresGuardTriggerPlan(t,triggers,true,3 as 1));
  assert.deepEqual(postgresGuardTriggerPlan(t,triggers.slice(1),true,1).missingTables,["agents"]);
  assert.equal(postgresGuardTriggerPlan(t,changed({tgtype:"62"}),false,1).manifestDigest,golden1);
});

test("fresh detached planner fixes schema/protocol and never authorizes native use",()=>{
  const fresh={contract:"FreshPgGuardCatalog/r1",schema:"boardroom_fresh",protocol:1,install:true,tableRows,
    functionRows:[],triggerRows:[]};
  assert.deepEqual(planFreshPostgresGuardCatalog(fresh),{contract:"FreshPgGuardPlan/r1",createFunction:true,
    missingTables:expectedTables,manifestDigest:golden1});
  const observed=triggers.map(t=>({...t,schema:"boardroom_fresh",function_schema:"boardroom_fresh"}));
  assert.deepEqual(planFreshPostgresGuardCatalog({...fresh,install:false,functionRows:functions,triggerRows:observed}),
    {contract:"FreshPgGuardPlan/r1",createFunction:false,missingTables:[],manifestDigest:golden1});
  for (const patch of [{schema:"other"},{protocol:2},{contract:"other"},{install:"true"},{extra:true},
    {install:false},{triggerRows:triggers,functionRows:functions}])
    denied(()=>planFreshPostgresGuardCatalog({...fresh,...patch}));
});

test("fixed engine-free CLI accepts only exact bounded catalog JSON, not commands or duplicate keys",()=>{
  const helper=fileURLToPath(new URL("../scripts/fresh_pg_guard_plan.ts",import.meta.url));
  const guard=fileURLToPath(new URL("../scripts/ci/identity-pg-no-sqlite.cjs",import.meta.url));
  const args=["--no-experimental-sqlite",...(process.env.BOARDROOM_IDENTITY_GUARD_LOG?["--require",guard]:[]),helper];
  const valid={contract:"FreshPgGuardCatalog/r1",schema:"boardroom_fresh",protocol:1,install:true,tableRows,
    functionRows:[],triggerRows:[]};
  const run=(input:string,extra:string[]=[])=>spawnSync(process.execPath,[...args,...extra],{
    input,encoding:"utf8",timeout:5000,maxBuffer:4*1024*1024,
    env:process.env.BOARDROOM_IDENTITY_GUARD_LOG?{BOARDROOM_IDENTITY_GUARD_LOG:process.env.BOARDROOM_IDENTITY_GUARD_LOG}:{}});
  const good=run(JSON.stringify(valid));
  assert.equal(good.status,0);
  assert.equal(good.stderr,"");
  assert.deepEqual(JSON.parse(good.stdout),{contract:"FreshPgGuardPlan/r1",createFunction:true,
    missingTables:expectedTables,manifestDigest:golden1});
  for (const [input,extras] of [
    ['{"contract":"FreshPgGuardCatalog/r1","contract":"other"}',[]],
    [JSON.stringify({...valid,command:"DROP SCHEMA public"}),[]],
    [JSON.stringify(valid),["--sql"]],
    [" "+JSON.stringify(valid),[]],
    ["\uFEFF"+JSON.stringify(valid),[]],
    ["x".repeat(2*1024*1024+1),[]],
  ] as const){
    const bad=run(input,[...extras]);
    assert.equal(bad.status,1);
    assert.equal(bad.stdout,"");
    assert.equal(bad.stderr,"fresh_pg_guard_plan_blocked\n");
  }
});
