import assert from "node:assert/strict";
import test from "node:test";
import { observePgTakeoverCatalog } from "../src/server/storage/maintenance/pg-takeover-observe.ts";
import { comparePgColumn, comparePgKey, inspectCurrentPgPolicy } from "../src/server/identity/pg-takeover-key-plan.ts";

const request={schemaOid:"10",schemaName:"owned",tableOid:"20",tableName:"example",column:{name:"a",attnum:1},key:{name:"wanted",attnums:[1]}};
const session={readOnly:"on",isolation:"repeatable read",searchPath:"pg_catalog",replicationRole:"origin",version:"160016",pid:100,snapshot:"1:1:"};
const relation={schemaOid:"10",schemaName:"owned",tableOid:"20",tableName:"example",ownerOid:"30",kind:"r",persistence:"p",partition:false,inherits:0};
const coll={oid:"950",schema:"pg_catalog",name:"C",provider:"c",encoding:-1,deterministic:true,collate:"C",ctype:"C",icuLocale:null,storedVersion:null,actualVersion:null};
const col={attnum:1,name:"a",typeOid:"25",typeSchema:"pg_catalog",typeName:"text",typmod:-1,collationOid:"950",notNull:true,dropped:false,generated:"",identity:"",hasDefault:false};
const eq={oid:"98",schema:"pg_catalog",name:"=",leftOid:"25",rightOid:"25",resultOid:"16"};
const keyColumn={position:1,attnum:1,collationOid:"950",option:0,opclassOid:"3126",opclassSchema:"pg_catalog",opclassName:"text_ops",
  opclassInputOid:"25",opclassKeyOid:"0",familyOid:"1994",familySchema:"pg_catalog",familyName:"text_ops",opclassMethodOid:"403",familyMethodOid:"403",equality:[eq]};
const idx={oid:"40",tableOid:"20",schemaOid:"10",name:"wanted",kind:"i",persistence:"p",methodOid:"403",method:"btree",unique:true,primary:false,immediate:true,
   valid:true,ready:true,live:true,checkXmin:false,nullsNotDistinct:false,hasPredicate:false,hasExpressions:false,nkeys:1,nattrs:1,constraints:0,dependents:0,keys:[keyColumn]};
function raw(){return {session,relation,columns:[col],columnCount:1,indexes:[idx],indexCount:1,collations:[coll],collationCount:1,collision:{oid:"40",schemaOid:"10",name:"wanted",kind:"i"}};}
function tx(value:unknown, first:unknown=session){let calls=0;return {async query(sql:string,parameters:readonly unknown[]){calls++;assert.match(sql,/^\s*SELECT|^\s*WITH/);if(calls===1){assert.deepEqual(parameters,[]);return [{session:first}];}assert.deepEqual(parameters,["10","owned","20","example","wanted"]);return [{observation:value}];},calls:()=>calls};}

test("只读目录事实精确绑定请求，真实语义比较与权威资格分离",async()=>{
 const t=tx(raw());const observed=await observePgTakeoverCatalog(t,request);
 assert.equal(t.calls(),2);assert.equal(observed.status,"OBSERVED_READ_ONLY_NOT_QUALIFIED");
 assert.equal(observed.executable,false);assert.equal(observed.authority,"UNPROVEN");
 assert.deepEqual(observed.request,request);
 assert.equal(observed.column?.kind,"observed");
 if(observed.column?.kind!=="observed")assert.fail("missing actual column");
 assert.equal(comparePgColumn(observed.column.fact,observed.column),"exact");
 const actual=observed.key.candidates[0]!;
 assert.equal(comparePgKey(actual,observed.key),"exact");
 assert.equal(actual.columns[0]!.equalityOperatorOid,"98");
 assert.equal(inspectCurrentPgPolicy().status,"BLOCKED_UNRESOLVED_POLICY");
});
test("错误事务/源/结构和截断均拒绝，未发出任何 DDL",async()=>{
 for(const invalid of [
   {...raw(),session:{...session,pid:101}},
   {...raw(),relation:{...relation,tableOid:"21"}},
   {...raw(),relation:{...relation,kind:"v"}},
   {...raw(),columnCount:2},
   {...raw(),indexes:[idx,idx],indexCount:2},
   {...raw(),collations:[],collationCount:0},
   {...raw(),collations:[coll,{...coll,oid:"951"}],collationCount:2},
   {...raw(),indexes:[{...idx,keys:[{...keyColumn,attnum:2}]}]},
   {...raw(),indexes:[{...idx,name:"other"}]},
   {...raw(),indexes:[{...idx,keys:[{...keyColumn,position:2}]}]},
   {...raw(),unexpected:true},
 ]) await assert.rejects(observePgTakeoverCatalog(tx(invalid),request),/pg_catalog_observation_invalid/);
 for(const first of [{...session,readOnly:"off"},{...session,isolation:"read committed"},{...session,searchPath:"public"},{...session,replicationRole:"replica"},{...session,version:"170000"}]){
  const t=tx(raw(),first);await assert.rejects(observePgTakeoverCatalog(t,request),/pg_catalog_observation_invalid/);assert.equal(t.calls(),1);
 }
});
test("缺失、冲突、未知表达式/partial/排序/类型不能伪装为安全缺键",async()=>{
 const absent=await observePgTakeoverCatalog(tx({...raw(),indexes:[],indexCount:0,collision:null}),request);
 assert.equal(absent.key.catalogComplete,true);assert.equal(absent.key.nameCollision,false);assert.deepEqual(absent.key.candidates,[]);
 for(const bad of [
  {...idx,hasPredicate:true},{...idx,hasExpressions:true},{...idx,unique:false},{...idx,valid:false},
  {...idx,constraints:1},{...idx,dependents:1},{...idx,keys:[{...keyColumn,option:1}]},
  {...idx,keys:[{...keyColumn,equality:[]}]},{...idx,keys:[{...keyColumn,opclassInputOid:"23"}]},
 ]) {
  const result=await observePgTakeoverCatalog(tx({...raw(),indexes:[bad]}),request);
  assert.equal(result.key.catalogComplete,false);assert.equal(result.key.candidates.length,0);
 }
 const collision=await observePgTakeoverCatalog(tx({...raw(),indexes:[],indexCount:0,collision:{oid:"41",schemaOid:"10",name:"wanted",kind:"r"}}),request);
 assert.equal(collision.key.nameCollision,true);
 const unknownVersion=await observePgTakeoverCatalog(tx({...raw(),collations:[{...coll,actualVersion:"other"}]}),request);
 assert.equal(unknownVersion.column,null);assert.equal(unknownVersion.key.catalogComplete,false);
 const wrongEncoding=await observePgTakeoverCatalog(tx({...raw(),collations:[{...coll,encoding:6}]}),request);
 assert.equal(wrongEncoding.column,null);assert.equal(wrongEncoding.key.catalogComplete,false);
 const otherColumn=await observePgTakeoverCatalog(tx({...raw(),columns:[{...col,name:"other"}]}),request);
 assert.equal(otherColumn.column,null);
 assert.equal(otherColumn.executable,false);
});
