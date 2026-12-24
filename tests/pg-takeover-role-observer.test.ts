import test from "node:test";
import assert from "node:assert/strict";
import { observePgTakeoverRoles } from "../src/server/storage/maintenance/pg-takeover-role-observe.ts";

const request={databaseOid:"100",databaseName:"owned_db",schemaOid:"200",schemaName:"owned"};
const session={readOnly:"on",isolation:"repeatable read",searchPath:"pg_catalog",replicationRole:"origin",version:"160016",pid:123,
  snapshot:"1:1:",databaseName:"owned_db",sessionUser:"reader",currentUser:"reader",roleSetting:"none"};
const role=(oid:string,name:string,patch={})=>({oid,name,superuser:false,inheritDefault:true,createRole:false,createDb:false,canLogin:false,
  replication:false,bypassRls:false,connectionLimit:-1,validUntil:null,roleSettingCount:0,...patch});
const roles=[role("1","owner",{superuser:true}),role("2","reader",{canLogin:true,inheritDefault:false}),
  role("3","mid"),role("4","parent"),role("5","admin"),role("6","pg_database_owner"),role("7","pg_signal_backend"),role("8","member_only"),role("9","inherit_only")];
const membership=(oid:string,roleOid:string,memberOid:string,inherit:boolean,set:boolean,admin:boolean)=>({oid,roleOid,memberOid,grantorOid:"1",inherit,set,admin});
const memberships=[membership("11","4","3",true,false,false),membership("12","3","2",true,true,false),
  membership("13","4","5",false,false,true),membership("14","5","2",false,true,false),
  membership("16","5","8",false,false,false),membership("17","5","9",true,false,false),membership("18","1","7",true,false,false)];
const db={oid:"100",name:"owned_db",ownerOid:"1",aclOrigin:"default",aclCount:5};
const schema={oid:"200",name:"owned",ownerOid:"6",aclOrigin:"explicit",aclCount:1};
const relation={oid:"300",schemaOid:"200",name:"t",ownerOid:"4",kind:"r",aclOrigin:"explicit",aclCount:1,columnAclCount:0};
const acl=(scope:string,objectOid:string,grantorOid:string,granteeOid:string,privilege:string,grantable=false)=>({scope,objectOid,grantorOid,granteeOid,privilege,grantable});
const aclRows=[acl("database","100","1","0","CONNECT"),acl("database","100","1","0","TEMPORARY"),
  acl("database","100","1","1","CREATE"),acl("database","100","1","1","CONNECT"),acl("database","100","1","1","TEMPORARY"),
  acl("schema","200","6","3","USAGE"),acl("relation","300","4","2","SELECT",true)];
const raw=()=>({session,database:db,schema,roles,roleCount:roles.length,memberships,membershipCount:memberships.length,
  relations:[relation],relationCount:1,aclRows,aclCount:aclRows.length});
function tx(observation:unknown,first:unknown=session){
 let calls=0;return {async query(sql:string,params:readonly unknown[]){
   calls++;assert.match(sql,/^\s*SELECT|^\s*WITH/);
   if(calls===1){assert.deepEqual(params,[]);return [{session:first}];}
   assert.deepEqual(params,["100","owned_db","200","owned"]);return [{observation}];
 },calls:()=>calls};
}

test("显式 PG16 reverse paths: all-INHERIT/all-SET 独立；ADMIN direct 和 SET-to-holder 不冒充 live grantability",async()=>{
 const result=await observePgTakeoverRoles(tx(raw()),request);
 assert.equal(result.status,"OBSERVED_READ_ONLY_NOT_CLOSURE");assert.equal(result.executable,false);
 assert.equal(result.authority,"UNPROVEN");
 assert.deepEqual(result.request,request);
 const parent=result.reversePaths.find(row=>row.targetRoleOid==="4")!;
 assert.ok(parent.member.some(row=>row.memberOid==="2"));
 assert.ok(parent.inherit.some(row=>row.memberOid==="2")); // edge INHERIT despite NOINHERIT default
 assert.ok(!parent.set.some(row=>row.memberOid==="2")); // mid -> parent SET FALSE
 assert.deepEqual(parent.adminDirect,[{memberOid:"5",membershipOid:"13",grantorOid:"1"}]);
 assert.deepEqual(parent.canSetToAdminHolder,[{memberOid:"2",holderOid:"5",adminMembershipOid:"13"}]);
 assert.deepEqual(parent.adminViaMembership.map(row=>row.memberOid),["2","8","9"]);
 assert.deepEqual(parent.adminViaInherit.map(row=>row.memberOid),["9"]);
 assert.ok(result.implicitDatabaseOwnerPaths.memberViaOwner.some(row=>row.memberOid==="7"));
 assert.ok(result.implicitDatabaseOwnerPaths.inheritViaOwner.some(row=>row.memberOid==="7"));
 assert.ok(!result.implicitDatabaseOwnerPaths.setViaOwner.some(row=>row.memberOid==="7"));
 assert.deepEqual(result.implicitDatabaseOwner,{databaseOwnerOid:"1",predefinedRoleOid:"6"});
 assert.deepEqual(result.raw.aclRows,aclRows);
 assert.ok(result.unresolved.includes("external-authority-and-commit-fence"));
});
test("catalog scope/session/row counts、duplicate roles/edges、unknown references/cycles/ACL 冲突拒绝",async()=>{
 const malformed=[
  {...raw(),database:{...db,oid:"101"}},
  {...raw(),schema:{...schema,name:"other"}},
  {...raw(),session:{...session,snapshot:"2:2:"}},
  {...raw(),roles:[...roles,roles[0]],roleCount:roles.length+1},
  {...raw(),roleCount:roles.length+1},
  {...raw(),memberships:[...memberships,membership("15","2","4",true,true,false)],membershipCount:memberships.length+1},
  {...raw(),memberships:[...memberships,membership("15","4","99",true,true,false)],membershipCount:memberships.length+1},
  {...raw(),memberships:[...memberships,{...memberships[0]!,oid:"15"}],membershipCount:memberships.length+1},
  {...raw(),aclRows:[...aclRows,aclRows[0]],aclCount:aclRows.length+1},
  {...raw(),aclRows:[...aclRows.slice(0,-1),acl("relation","300","4","99","SELECT",true)]},
  {...raw(),aclRows:[...aclRows.slice(0,-1),acl("relation","300","4","0","SELECT",true)]},
  {...raw(),aclRows:[...aclRows.slice(0,-1),acl("relation","300","4","2","CONNECT")]},
  {...raw(),aclRows:[...aclRows.slice(0,-1),acl("schema","200","4","2","USAGE")]},
  {...raw(),relations:[{...relation,schemaOid:"201"}]},
  {...raw(),relations:[{...relation,kind:"x",aclOrigin:"unresolved"}]},
  {...raw(),roles:roles.filter(r=>r.oid!=="6"),roleCount:roles.length-1},
 ];
 for(const value of malformed)await assert.rejects(observePgTakeoverRoles(tx(value),request),/pg_role_observation_invalid/);
 for(const first of [{...session,readOnly:"off"},{...session,replicationRole:"replica"},{...session,searchPath:"public"},{...session,version:"150016"},{...session,databaseName:"other"}]){
  const adapter=tx(raw(),first);await assert.rejects(observePgTakeoverRoles(adapter,request),/pg_role_observation_invalid/);assert.equal(adapter.calls(),1);
 }
});
test("未观察字段、显式空 ACL、不同 grantor 与身份仍保持 detached",async()=>{
 const secondGrant=membership("15","4","3",false,true,false);secondGrant.grantorOid="5";
 const result=await observePgTakeoverRoles(tx({...raw(),relations:[{...relation,aclCount:0,columnAclCount:1},
  {oid:"301",schemaOid:"200",name:"idx",ownerOid:"4",kind:"i",aclOrigin:"not-applicable",aclCount:0,columnAclCount:0}],
  relationCount:2,aclRows:aclRows.slice(0,-1),aclCount:aclRows.length-1,memberships:[...memberships,secondGrant],membershipCount:memberships.length+1}),request);
 assert.equal(result.raw.relations[0]!.aclOrigin,"explicit");assert.equal(result.raw.relations[0]!.aclCount,0);
 assert.ok(result.reversePaths.find(row=>row.targetRoleOid==="4")!.set.some(row=>row.memberOid==="2"));
 assert.ok(result.unresolved.includes("column-acls-and-other-object-classes"));
 assert.equal(result.executable,false);
});

test("PG16 NULL ACL 的 native 默认行不可删减、伪造 owner/grantor/PUBLIC 或 grant option；explicit empty 合法",async()=>{
 const schemaDefault={...schema,aclOrigin:"default",aclCount:2};
 const tableDefault={...relation,aclOrigin:"default",aclCount:7};
 const seqDefault={oid:"301",schemaOid:"200",name:"seq",ownerOid:"3",kind:"S",aclOrigin:"default",aclCount:3,columnAclCount:0};
 const dbRows=aclRows.filter(row=>row.scope==="database");
 const schemaRows=[acl("schema","200","6","6","CREATE"),acl("schema","200","6","6","USAGE")];
 const tableRows=["INSERT","SELECT","UPDATE","DELETE","TRUNCATE","REFERENCES","TRIGGER"].map(p=>acl("relation","300","4","4",p));
 const seqRows=["USAGE","SELECT","UPDATE"].map(p=>acl("relation","301","3","3",p));
 const defaults=[...dbRows,...schemaRows,...tableRows,...seqRows];
 const example={...raw(),schema:schemaDefault,relations:[tableDefault,seqDefault],relationCount:2,aclRows:defaults,aclCount:defaults.length};
 const valid=await observePgTakeoverRoles(tx(example),request);
 assert.deepEqual(valid.raw.aclRows,defaults);
 assert.equal(valid.status,"OBSERVED_READ_ONLY_NOT_CLOSURE");
 const emptyDatabase=defaults.filter(row=>row.scope!=="database");
 await assert.rejects(observePgTakeoverRoles(tx({...example,database:{...db,aclCount:0},aclRows:emptyDatabase,aclCount:emptyDatabase.length}),request),/pg_role_observation_invalid/);
 const reducedDb=defaults.filter(row=>row.scope!=="database"||row.granteeOid==="0");
 await assert.rejects(observePgTakeoverRoles(tx({...example,database:{...db,aclCount:2},aclRows:reducedDb,aclCount:reducedDb.length}),request),/pg_role_observation_invalid/);
 for(const [subject,privilege] of [["schema","CREATE"],["relation:300","INSERT"],["relation:301","USAGE"]] as const){
  const rows=defaults.filter(row=>!(subject==="schema"?row.scope==="schema"&&row.privilege===privilege:
    row.scope==="relation"&&row.objectOid===subject.split(":")[1]&&row.privilege===privilege));
  const changed={...example,schema:subject==="schema"?{...schemaDefault,aclCount:1}:schemaDefault,
    relations:[subject==="relation:300"?{...tableDefault,aclCount:6}:tableDefault,subject==="relation:301"?{...seqDefault,aclCount:2}:seqDefault],
    aclRows:rows,aclCount:rows.length};
  await assert.rejects(observePgTakeoverRoles(tx(changed),request),/pg_role_observation_invalid/);
 }
 for(const replacement of [
   {...tableRows[0]!,grantorOid:"3"}, {...tableRows[0]!,granteeOid:"3"}, {...tableRows[0]!,granteeOid:"0"},
   {...tableRows[0]!,grantable:true}, {...tableRows[0]!,objectOid:"301",privilege:"USAGE"},
 ]) {
  const rows=defaults.map(row=>row===tableRows[0]?replacement:row);
  await assert.rejects(observePgTakeoverRoles(tx({...example,aclRows:rows}),request),/pg_role_observation_invalid/);
 }
 const wrongPublic=defaults.map(row=>row===dbRows[0]?{...row,privilege:"CREATE"}:row);
 await assert.rejects(observePgTakeoverRoles(tx({...example,aclRows:wrongPublic}),request),/pg_role_observation_invalid/);
 // Cross-target scope changes still cannot alter native default semantics.
 const duplicateOwnerGrant=defaults.map(row=>row===schemaRows[0]?{...row,grantorOid:"1",granteeOid:"1"}:row);
 await assert.rejects(observePgTakeoverRoles(tx({...example,aclRows:duplicateOwnerGrant}),request),/pg_role_observation_invalid/);
 // Explicit ACL is its own native observation, not required to equal defaults.
 const explicitEmpty=defaults.filter(row=>row.objectOid!=="100"&&row.objectOid!=="200"&&row.objectOid!=="300"&&row.objectOid!=="301");
 const explicit=await observePgTakeoverRoles(tx({...example,database:{...db,aclOrigin:"explicit",aclCount:0},
  schema:{...schemaDefault,aclOrigin:"explicit",aclCount:0},relations:[{...tableDefault,aclOrigin:"explicit",aclCount:0},{...seqDefault,aclOrigin:"explicit",aclCount:0}],
  aclRows:explicitEmpty,aclCount:0}),request);
 assert.equal(explicit.status,"OBSERVED_READ_ONLY_NOT_CLOSURE");
 assert.equal(explicit.raw.aclRows.length,0);
});
