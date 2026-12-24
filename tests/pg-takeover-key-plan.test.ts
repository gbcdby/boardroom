import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pgCatalogIntent, comparePgColumn, comparePgKey, classifyPgKeyOnlyMatrix, inspectCurrentPgPolicy } from "../src/server/identity/pg-takeover-key-plan.ts";
import type { PgColumnFact, PgKeyFact, PgKeyOnlyFacts } from "../src/server/identity/pg-takeover-key-plan.ts";

// Synthetic identities only; these values are not a live PG catalog proof.
const versionlessC = {kind:"named", oid:"950", qualifiedName:"pg_catalog.C", provider:"c", locale:"C", deterministic:true, storedVersion:null, actualVersion:null} as const;
const column: PgColumnFact = {
  tableOid:"1234", attnum:1, name:"agent_id", typeOid:"25", typeName:"pg_catalog.text", typmod:-1,
  collation:versionlessC, nullable:false, dropped:false, generated:"", identity:"", defaultExpression:null,
};
const key: PgKeyFact = {
  tableOid:"1234", schemaOid:"123", name:"m2_example", accessMethod:"btree", accessMethodOid:"403", unique:true, primary:false, deferrable:false, valid:true, ready:true,
  live:true, immediate:true, checkXmin:false, nullsNotDistinct:false, keyCount:1, attributeCount:1,
  predicate:null, expressions:null, dependency:"none",
  columns:[{attnum:1, typeOid:"25", collation:versionlessC, opclass:"pg_catalog.text_ops", opclassOid:"3126",
    opfamily:"pg_catalog.text_ops", opfamilyOid:"1994", equalityOperator:"pg_catalog.=", equalityOperatorOid:"98", equalityLeftTypeOid:"25", equalityRightTypeOid:"25", descending:false, nullsFirst:false}],
};
const columnRequest = {tableOid:"1234",name:"agent_id",attnum:1} as const;
const keyRequest = {tableOid:"1234",schemaOid:"123",name:"m2_example",attnums:[1]} as const;
const context = {backend:"postgres", phase:"s2_profile_committed", protocol:2, terminal:null, sealed:true, actualA:"verified", closedAuthority:"verified"} as const;
function matrix(): PgKeyOnlyFacts {
  const policy=pgCatalogIntent();
  return { context:{...context},
    columns: policy.columns.map(c=>({id:c.id,status:"exact"})),
    primaryKeys: policy.primaryKeys.map(k=>({id:k.id,status:"exact"})),
    keys: policy.uniqueKeys.map(k=>({id:k.id,status:"exact"})) };
}

test("冻结目录来源和范围精确；缺失目标语义不冒充事实",()=>{
  const p=pgCatalogIntent();
  const bytes=readFileSync(new URL("../src/server/identity/internal/m2-durable-catalog.json",import.meta.url));
  assert.equal(createHash("sha256").update(bytes).digest("hex"),"8e1560d3043a19affb53cb080a094eddf205f4d25d79e2d1bb0930b2e3c42c5e");
  assert.equal(p.sourceSha256,"8e1560d3043a19affb53cb080a094eddf205f4d25d79e2d1bb0930b2e3c42c5e");
  assert.equal(new Set(p.columns.map(c=>c.table)).size,15);
  assert.equal(p.columns.length,148);
  assert.equal(p.columns.filter(c=>c.typeNameIntent===null).length,10);
  assert.equal(p.primaryKeys.length,11);
  assert.equal(p.uniqueKeys.length,25);
  assert.equal(p.foreignKeys.length,51);
  assert.deepEqual(p.partialIndexes.map(v=>v.name),["ux_m2_attached_runtime_scope","ux_m2_attached_member_group","ux_m2_attached_binding"]);
  assert.ok(p.uniqueKeys.every(v=>v.binding==="unresolved"));
  const first=p.uniqueKeys[0]!.id; p.uniqueKeys[0]!.columns.push("invented");
  assert.equal(pgCatalogIntent().uniqueKeys[0]!.id,first);
  assert.ok(!pgCatalogIntent().uniqueKeys[0]!.columns.includes("invented"));
  assert.ok(p.foreignKeys.every(v=>v.binding==="unresolved"));
  assert.ok(p.partialIndexes.every(v=>v.binding==="unresolved"));
  assert.equal(inspectCurrentPgPolicy().status,"BLOCKED_UNRESOLVED_POLICY");
  assert.equal(inspectCurrentPgPolicy().p1ForeignKeyComplete,false);
});

test("列事实：精确的声明、类型、typmod、collation、attnum 和 nullability",()=>{
  assert.equal(comparePgColumn(column,{kind:"observed",fact:column}),"exact");
  assert.equal(comparePgColumn(column,{kind:"missing",catalogComplete:true,request:columnRequest}),"missing");
  assert.equal(comparePgColumn(column,{kind:"missing",catalogComplete:false,request:columnRequest}),"reject");
  const missing={kind:"missing",catalogComplete:true,request:columnRequest} as const;
  for(const other of [{...column,tableOid:"1235"},{...column,name:"other"},{...column,attnum:2}])
    assert.equal(comparePgColumn(other,missing),"reject");
  assert.equal(comparePgColumn(column,{kind:"missing",catalogComplete:true} as never),"reject");
  for(const fact of [
    {...column,typeOid:"23"},{...column,typeName:"pg_catalog.int4"},{...column,typmod:1},
    {...column,attnum:2},{...column,tableOid:"1235"},{...column,nullable:true},
    {...column,dropped:true},{...column,identity:"d"},{...column,generated:"s"},
    {...column,defaultExpression:"arbitrary"},{...column,collation:{...versionlessC,actualVersion:"unexpected"}},
    {...column,collation:{...versionlessC,locale:"POSIX"}},
    {...column,collation:{...versionlessC,deterministic:false}},
  ]) assert.equal(comparePgColumn(column,{kind:"observed",fact} as never),"reject");
  assert.equal(comparePgColumn({...column,collation:{...versionlessC,provider:"i",locale:"en",storedVersion:"v1",actualVersion:"v2"}},{kind:"observed",fact:column}),"reject");
  assert.equal(comparePgColumn({...column,collation:undefined} as never,{kind:"observed",fact:column}),"reject");
});

test("完整键事实：仅允许唯一、有效、ready/live/immediate、无 expression/partial/include 的精确有序项",()=>{
  assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[key]}),"exact");
  assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[{...key,name:"equivalent"}]}),"exact");
  assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[]}),"safe-missing");
  const missing={request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[]} as const;
  for(const other of [{...key,tableOid:"1235"},{...key,schemaOid:"124"},{...key,name:"other"},
    {...key,columns:[{...key.columns[0]!,attnum:2}]}])
    assert.equal(comparePgKey(other,missing),"reject");
  assert.equal(comparePgKey(key,{catalogComplete:true,nameCollision:false,candidates:[]} as never),"reject");
  assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:false,nameCollision:false,candidates:[]}),"reject");
  assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:true,nameCollision:true,candidates:[]}),"reject");
  assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[key,key]}),"reject");
  const sparse={...key,columns:new Array(1)};
  assert.equal(comparePgKey(sparse,{request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[sparse]}),"reject");
  assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[key,{...key,unique:false} as never]}),"reject");
  for(const fact of [
    {...key,unique:false},{...key,primary:true},{...key,deferrable:true},{...key,valid:false},{...key,ready:false},{...key,live:false},{...key,immediate:false},
    {...key,checkXmin:true},{...key,nullsNotDistinct:true},{...key,predicate:"not null"},
    {...key,expressions:"expression"},{...key,attributeCount:2},{...key,dependency:"unknown"},
    {...key,columns:[{...key.columns[0]!,attnum:2}]},{...key,columns:[{...key.columns[0]!,descending:true}]},
    {...key,columns:[{...key.columns[0]!,nullsFirst:true}]},{...key,columns:[{...key.columns[0]!,opclass:"other"}]},
    {...key,columns:[{...key.columns[0]!,opfamily:"other"}]},
    {...key,columns:[{...key.columns[0]!,opclassOid:"3127"}]},
    {...key,columns:[{...key.columns[0]!,opfamilyOid:"1995"}]},
    {...key,columns:[{...key.columns[0]!,equalityOperatorOid:"99"}]},
    {...key,columns:[{...key.columns[0]!,equalityOperator:"other"}]},
    {...key,columns:[{...key.columns[0]!,equalityLeftTypeOid:"23"}]},
    {...key,columns:[{...key.columns[0]!,collation:{...versionlessC,oid:"951"}}]},
  ]) assert.equal(comparePgKey(key,{request:keyRequest,catalogComplete:true,nameCollision:false,candidates:[fact as never]}),"reject");
  const composite={...key,keyCount:2,attributeCount:2,columns:[key.columns[0]!,{...key.columns[0]!,attnum:2}]};
  assert.equal(comparePgKey(composite,{request:{...keyRequest,attnums:[1,2]},catalogComplete:true,nameCollision:false,candidates:[composite]}),"exact");
  const absentComposite={request:{...keyRequest,attnums:[1,2]},catalogComplete:true,nameCollision:false,candidates:[]} as const;
  assert.equal(comparePgKey(composite,absentComposite),"safe-missing");
  assert.equal(comparePgKey({...composite,columns:[...composite.columns].reverse()},absentComposite),"reject");
  assert.equal(comparePgKey(composite,{...absentComposite,request:{...keyRequest,attnums:[2,1]}}),"reject");
  assert.equal(comparePgKey(composite,{request:{...keyRequest,attnums:[1,2]},catalogComplete:true,nameCollision:false,candidates:[{...composite,columns:[...composite.columns].reverse()}]}),"reject");
});

test("四类分类仅为纯建议；完整事实、A predecessor 及闭合权限是正分支的必要条件",()=>{
  const noOp=classifyPgKeyOnlyMatrix(matrix());
  assert.equal(noOp.outcome,"NO_OP"); assert.deepEqual(noOp.missingKeyIds,[]);
  assert.equal(noOp.executable,false); assert.equal(noOp.p1ForeignKeyComplete,false); assert.equal(noOp.terminal,null);
  const missing=matrix(); missing.keys[0]!.status="safe-missing";
  assert.equal(classifyPgKeyOnlyMatrix(missing).outcome,"REPAIR_PLAN");
  assert.deepEqual(classifyPgKeyOnlyMatrix(missing).missingKeyIds,[missing.keys[0]!.id]);
  const columnMissing=matrix(); columnMissing.columns[0]!.status="missing";
  assert.equal(classifyPgKeyOnlyMatrix(columnMissing).outcome,"BLOCKED_FULL_A");
  columnMissing.context={...context,phase:"snapshot_ready",protocol:1,actualA:"unknown"};
  assert.equal(classifyPgKeyOnlyMatrix(columnMissing).outcome,"BLOCKED_FULL_A");
  const primaryMissing=matrix(); primaryMissing.columns[0]!.status="missing"; primaryMissing.primaryKeys[0]!.status="safe-missing";
  assert.equal(classifyPgKeyOnlyMatrix(primaryMissing).outcome,"REJECT");
  columnMissing.keys[0]!.status="reject";
  assert.equal(classifyPgKeyOnlyMatrix(columnMissing).outcome,"REJECT");
  for (const mutation of [
    (x:PgKeyOnlyFacts)=>{x.columns[0]!.status="reject"},
    (x:PgKeyOnlyFacts)=>{x.keys[0]!.status="reject"},
    (x:PgKeyOnlyFacts)=>{x.primaryKeys[0]!.status="safe-missing"},
    (x:PgKeyOnlyFacts)=>{x.keys.pop()},
    (x:PgKeyOnlyFacts)=>{x.keys.push({...x.keys[0]!})},
    (x:PgKeyOnlyFacts)=>{x.columns[0]!.id="invented"},
    (x:PgKeyOnlyFacts)=>{x.keys[0]!.status="unknown" as never},
    (x:PgKeyOnlyFacts)=>{x.context={...context,phase:"snapshot_ready"} as never},
    (x:PgKeyOnlyFacts)=>{x.context={...context,actualA:"unknown"}},
    (x:PgKeyOnlyFacts)=>{x.context={...context,closedAuthority:"unknown"}},
    (x:PgKeyOnlyFacts)=>{x.context={...context,terminal:"anything"} as never},
    (x:PgKeyOnlyFacts)=>{x.context={...context,sealed:false}},
    (x:PgKeyOnlyFacts)=>{x.context={...context,protocol:1}},
  ]) { const facts=matrix();mutation(facts);assert.equal(classifyPgKeyOnlyMatrix(facts).outcome,"REJECT"); }
  assert.equal(inspectCurrentPgPolicy().status,"BLOCKED_UNRESOLVED_POLICY");
});
