import { z } from "zod";
import type { PgCatalogReadTransaction } from "./pg-takeover-observe.ts";

/**
 * O2-N1a: detached observation of explicit PG16 membership graph and scoped
 * native database/schema/relation ACLs. No password or custom GUC values,
 * no native owner/fence, no permission to write. Caller owns one PG native
 * read-only repeatable-read/serializable transaction, pg_catalog search_path,
 * origin replication role, no concurrent session use; PID/snapshot comparison
 * is only consistency evidence, not proof of that ownership.
 */
const sessionSql=`SELECT pg_catalog.jsonb_build_object(
 'readOnly',pg_catalog.current_setting('transaction_read_only'),
 'isolation',pg_catalog.current_setting('transaction_isolation'),
 'searchPath',pg_catalog.current_setting('search_path'),
 'replicationRole',pg_catalog.current_setting('session_replication_role'),
 'version',pg_catalog.current_setting('server_version_num'),
 'pid',pg_catalog.pg_backend_pid(),'snapshot',pg_catalog.pg_current_snapshot()::pg_catalog.text,
 'databaseName',pg_catalog.current_database(),'sessionUser',SESSION_USER,
 'currentUser',CURRENT_USER,'roleSetting',pg_catalog.current_setting('role')
) AS session`;

// Exact bounded catalog queries. ACL defaults are expanded natively, never
// inferred from an empty ACL, owner name or application-level permissions.
const catalogSql=`WITH db AS (
 SELECT d.oid,d.datname,d.datdba,d.datacl FROM pg_catalog.pg_database d
 WHERE d.oid=$1::pg_catalog.oid AND d.datname=$2::pg_catalog.name AND d.datname=pg_catalog.current_database()
), ns AS (
 SELECT n.oid,n.nspname,n.nspowner,n.nspacl FROM pg_catalog.pg_namespace n
 WHERE n.oid=$3::pg_catalog.oid AND n.nspname=$4::pg_catalog.name AND EXISTS(SELECT 1 FROM db)
), roles AS (
 SELECT r.oid,r.rolname,r.rolsuper,r.rolinherit,r.rolcreaterole,r.rolcreatedb,r.rolcanlogin,
  r.rolreplication,r.rolbypassrls,r.rolconnlimit,r.rolvaliduntil,pg_catalog.cardinality(r.rolconfig) AS setting_count
 FROM pg_catalog.pg_roles r ORDER BY r.oid LIMIT 129
), memberships AS (
 SELECT m.oid,m.roleid,m.member,m.grantor,m.inherit_option,m.set_option,m.admin_option
 FROM pg_catalog.pg_auth_members m ORDER BY m.oid LIMIT 1025
), rels AS (
 SELECT c.oid,c.relnamespace,c.relname,c.relowner,c.relkind,c.relacl,
   (SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND a.attacl IS NOT NULL) AS column_acl_count
 FROM pg_catalog.pg_class c JOIN ns ON c.relnamespace=ns.oid ORDER BY c.oid LIMIT 257
), acl_scope AS (
 SELECT 'database'::pg_catalog.text AS scope,d.oid,d.datacl AS acl,d.datdba AS owner,'d'::pg_catalog."char" AS acl_kind FROM db d
 UNION ALL SELECT 'schema',n.oid,n.nspacl,n.nspowner,'n'::pg_catalog."char" FROM ns n
 UNION ALL SELECT 'relation',r.oid,r.relacl,r.relowner,
   CASE WHEN r.relkind='S' THEN 's'::pg_catalog."char" ELSE 'r'::pg_catalog."char" END
   FROM rels r WHERE r.relkind IN ('r','p','v','m','f','S')
), native_acl AS (
 SELECT a.scope,a.oid,p.grantor,p.grantee,p.privilege_type,p.is_grantable FROM acl_scope a
 CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(a.acl,pg_catalog.acldefault(a.acl_kind,a.owner))) p
 LIMIT 4097
), acl_counts AS (
 SELECT a.scope,a.oid,pg_catalog.count(*) AS n FROM native_acl a GROUP BY a.scope,a.oid
)
SELECT pg_catalog.jsonb_build_object(
 'session',(SELECT session FROM (${sessionSql}) s),
 'database',(SELECT pg_catalog.jsonb_build_object('oid',d.oid::pg_catalog.text,'name',d.datname,
  'ownerOid',d.datdba::pg_catalog.text,'aclOrigin',CASE WHEN d.datacl IS NULL THEN 'default' ELSE 'explicit' END,
  'aclCount',COALESCE((SELECT a.n FROM acl_counts a WHERE a.scope='database' AND a.oid=d.oid),0)) FROM db d),
 'schema',(SELECT pg_catalog.jsonb_build_object('oid',n.oid::pg_catalog.text,'name',n.nspname,
  'ownerOid',n.nspowner::pg_catalog.text,'aclOrigin',CASE WHEN n.nspacl IS NULL THEN 'default' ELSE 'explicit' END,
  'aclCount',COALESCE((SELECT a.n FROM acl_counts a WHERE a.scope='schema' AND a.oid=n.oid),0)) FROM ns n),
 'roleCount',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_roles),
 'roles',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
   'oid',r.oid::pg_catalog.text,'name',r.rolname,'superuser',r.rolsuper,'inheritDefault',r.rolinherit,
   'createRole',r.rolcreaterole,'createDb',r.rolcreatedb,'canLogin',r.rolcanlogin,'replication',r.rolreplication,
   'bypassRls',r.rolbypassrls,'connectionLimit',r.rolconnlimit,'validUntil',r.rolvaliduntil::pg_catalog.text,
   'roleSettingCount',COALESCE(r.setting_count,0)) ORDER BY r.oid) FROM roles r),'[]'::pg_catalog.jsonb),
 'membershipCount',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_auth_members),
 'memberships',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
   'oid',m.oid::pg_catalog.text,'roleOid',m.roleid::pg_catalog.text,'memberOid',m.member::pg_catalog.text,
   'grantorOid',m.grantor::pg_catalog.text,'inherit',m.inherit_option,'set',m.set_option,'admin',m.admin_option)
   ORDER BY m.oid) FROM memberships m),'[]'::pg_catalog.jsonb),
 'relationCount',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_class c JOIN ns ON c.relnamespace=ns.oid),
 'relations',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
   'oid',r.oid::pg_catalog.text,'schemaOid',r.relnamespace::pg_catalog.text,'name',r.relname,'ownerOid',r.relowner::pg_catalog.text,
   'kind',r.relkind,'aclOrigin',CASE WHEN r.relkind IN ('r','p','v','m','f','S') THEN
     CASE WHEN r.relacl IS NULL THEN 'default' ELSE 'explicit' END
     WHEN r.relkind IN ('i','I') AND r.relacl IS NULL THEN 'not-applicable' ELSE 'unresolved' END,
   'aclCount',COALESCE((SELECT a.n FROM acl_counts a WHERE a.scope='relation' AND a.oid=r.oid),0),
   'columnAclCount',r.column_acl_count) ORDER BY r.oid) FROM rels r),'[]'::pg_catalog.jsonb),
 'aclCount',(SELECT pg_catalog.count(*) FROM native_acl),
 'aclRows',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
   'scope',a.scope,'objectOid',a.oid::pg_catalog.text,'grantorOid',a.grantor::pg_catalog.text,'granteeOid',a.grantee::pg_catalog.text,
   'privilege',a.privilege_type,'grantable',a.is_grantable)
   ORDER BY a.scope,a.oid,a.grantor,a.grantee,a.privilege_type) FROM
   (SELECT * FROM native_acl ORDER BY scope,oid,grantor,grantee,privilege_type LIMIT 4097) a),'[]'::pg_catalog.jsonb)
) AS observation`;

const oid=z.string().min(1).max(10).refine(v=>!/[^0-9]/.test(v)&&v[0]!=="0"&&Number(v)<=4294967295);
const oid0=z.union([z.literal("0"),oid]);
const name=z.string().min(1).refine(value=>Buffer.byteLength(value,"utf8")<=63&&!value.includes("\0")&&Buffer.from(value,"utf8").toString("utf8")===value);
const identifier=z.string().min(1).max(63).refine(value=>!/[^A-Za-z_0-9]/.test(value)&&!/^[0-9]/.test(value));
const count=z.number().int().min(0).max(1000000);
const flag=z.boolean();
const requestSchema=z.object({databaseOid:oid,databaseName:identifier,schemaOid:oid,schemaName:identifier}).strict();
const sessionSchema=z.object({readOnly:z.literal("on"),isolation:z.enum(["repeatable read","serializable"]),searchPath:z.literal("pg_catalog"),
  replicationRole:z.literal("origin"),version:z.string().length(6).refine(v=>v.startsWith("160")&&!/[^0-9]/.test(v)),
  pid:z.number().int().positive(),snapshot:z.string().min(1).max(65536),databaseName:name,sessionUser:name,currentUser:name,roleSetting:name}).strict();
const scopeSchema=z.object({oid,name,ownerOid:oid,aclOrigin:z.enum(["default","explicit"]),aclCount:count}).strict();
const roleSchema=z.object({oid,name,superuser:flag,inheritDefault:flag,createRole:flag,createDb:flag,canLogin:flag,
  replication:flag,bypassRls:flag,connectionLimit:z.number().int().min(-1).max(2147483647),validUntil:z.string().max(128).nullable(),roleSettingCount:count}).strict();
const membershipSchema=z.object({oid,roleOid:oid,memberOid:oid,grantorOid:oid,inherit:flag,set:flag,admin:flag}).strict();
const relationSchema=z.object({oid,schemaOid:oid,name,ownerOid:oid,kind:z.enum(["r","i","S","t","v","m","c","f","p","I"]),
  aclOrigin:z.enum(["default","explicit","not-applicable","unresolved"]),aclCount:count,columnAclCount:count}).strict();
const aclSchema=z.object({scope:z.enum(["database","schema","relation"]),objectOid:oid,grantorOid:oid,granteeOid:oid0,
  privilege:z.string().min(1).max(32),grantable:flag}).strict();
const rawSchema=z.object({session:sessionSchema,database:scopeSchema,schema:scopeSchema,
  roles:z.array(roleSchema).min(1).max(128),roleCount:count,memberships:z.array(membershipSchema).max(1024),membershipCount:count,
  relations:z.array(relationSchema).max(256),relationCount:count,aclRows:z.array(aclSchema).max(4096),aclCount:count}).strict();
const firstSchema=z.array(z.object({session:sessionSchema}).strict()).length(1);
const resultSchema=z.array(z.object({observation:rawSchema}).strict()).length(1);
type Raw=z.infer<typeof rawSchema>;
type Scope=z.infer<typeof requestSchema>;
type Membership=z.infer<typeof membershipSchema>;
const fail=():never=>{throw new Error("pg_role_observation_invalid");};
function checked<T extends z.ZodTypeAny>(schema:T,input:unknown):z.output<T>{
 const value=schema.safeParse(input);return value.success?value.data:fail();
}
const distinct=<T>(rows:readonly T[])=>new Set(rows).size===rows.length;
const tableKinds=new Set(["r","p","v","m","f","S"]);
const privileges={
 database:new Set(["CREATE","CONNECT","TEMPORARY"]),schema:new Set(["CREATE","USAGE"]),
 table:new Set(["INSERT","SELECT","UPDATE","DELETE","TRUNCATE","REFERENCES","TRIGGER"]),sequence:new Set(["USAGE","SELECT","UPDATE"]),
};
function sameSession(a:z.infer<typeof sessionSchema>,b:z.infer<typeof sessionSchema>){
 return a.readOnly===b.readOnly&&a.isolation===b.isolation&&a.searchPath===b.searchPath&&a.replicationRole===b.replicationRole&&a.version===b.version&&
   a.pid===b.pid&&a.snapshot===b.snapshot&&a.databaseName===b.databaseName&&a.sessionUser===b.sessionUser&&a.currentUser===b.currentUser&&a.roleSetting===b.roleSetting;
}

function verify(raw:Raw,scope:Scope){
 if(raw.database.oid!==scope.databaseOid||raw.database.name!==scope.databaseName||raw.schema.oid!==scope.schemaOid||raw.schema.name!==scope.schemaName||
   raw.session.databaseName!==scope.databaseName||raw.roleCount!==raw.roles.length||raw.membershipCount!==raw.memberships.length||
   raw.relationCount!==raw.relations.length||raw.aclCount!==raw.aclRows.length||
   !distinct(raw.roles.map(r=>r.oid))||!distinct(raw.roles.map(r=>r.name))||!distinct(raw.memberships.map(m=>m.oid))||
   !distinct(raw.memberships.map(m=>`${m.roleOid}:${m.memberOid}:${m.grantorOid}`))||
   !distinct(raw.relations.map(r=>r.oid))||!distinct(raw.relations.map(r=>r.name))||
   !distinct(raw.aclRows.map(a=>`${a.scope}:${a.objectOid}:${a.grantorOid}:${a.granteeOid}:${a.privilege}`)))fail();
 const roleByOid=new Map(raw.roles.map(r=>[r.oid,r])),roleByName=new Map(raw.roles.map(r=>[r.name,r]));
 const implicit=roleByName.get("pg_database_owner");
 if(!implicit||implicit.oid===raw.database.ownerOid||!roleByOid.has(raw.database.ownerOid)||!roleByOid.has(raw.schema.ownerOid)||
   !roleByName.has(raw.session.sessionUser)||!roleByName.has(raw.session.currentUser)||
   (raw.session.roleSetting==="none"?raw.session.sessionUser!==raw.session.currentUser:raw.session.roleSetting!==raw.session.currentUser))fail();
 for(const m of raw.memberships)if(m.roleOid===m.memberOid||m.roleOid===implicit?.oid||m.memberOid===implicit?.oid||
   !roleByOid.has(m.roleOid)||!roleByOid.has(m.memberOid)||!roleByOid.has(m.grantorOid))fail();
 const relationByOid=new Map(raw.relations.map(r=>[r.oid,r]));
 for(const r of raw.relations){
   if(r.schemaOid!==scope.schemaOid||!roleByOid.has(r.ownerOid)||
      (tableKinds.has(r.kind)?!(r.aclOrigin==="default"||r.aclOrigin==="explicit"):
       (r.aclCount!==0||(r.aclOrigin!=="unresolved"&&!(r.aclOrigin==="not-applicable"&&["i","I"].includes(r.kind))))))fail();
 }
 const actualRows=new Map<string,Raw["aclRows"]>();
 for(const a of raw.aclRows){
   if(!roleByOid.has(a.grantorOid)||(a.granteeOid==="0"?a.grantable:!roleByOid.has(a.granteeOid)))fail();
   const r=a.scope==="relation"?relationByOid.get(a.objectOid):undefined;
   const target=a.scope==="database"?raw.database:a.scope==="schema"?raw.schema:r;
   if(!target||target.oid!==a.objectOid||target.aclOrigin==="not-applicable"||target.aclOrigin==="unresolved")fail();
   const allowed=a.scope==="database"?privileges.database:a.scope==="schema"?privileges.schema:r?.kind==="S"?privileges.sequence:privileges.table;
   if(!allowed.has(a.privilege))fail();
   const key=`${a.scope}:${a.objectOid}`;const rows=actualRows.get(key)??[];rows.push(a);actualRows.set(key,rows);
 }
 for(const [key,target,kind] of [[`database:${raw.database.oid}`,raw.database,"database"],[`schema:${raw.schema.oid}`,raw.schema,"schema"],
   ...raw.relations.map(r=>[`relation:${r.oid}`,r,r.kind==="S"?"sequence":"table"] as const)] as const){
   const rows=actualRows.get(key)??[];
   if(rows.length!==target.aclCount)fail();
   if(target.aclOrigin==="default"){
     // PG16 acldefault() / ACL_ALL_RIGHTS_* define the native expansion of
     // a NULL catalog ACL. Owner ordinary privileges are self-granted with
     // no explicit grant option; only a database adds PUBLIC CONNECT/TEMP.
     // Validate observed rows, never synthesize missing grants or reinterpret
     // an explicit ACL (including an explicit empty ACL) as a NULL default.
     // https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/utils/adt/acl.c
     // https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/include/utils/acl.h
     const expected=new Set([...privileges[kind]].map(privilege=>`${target.ownerOid}:${privilege}`));
     if(kind==="database"){expected.add("0:CONNECT");expected.add("0:TEMPORARY");}
     if(rows.length!==expected.size||rows.some(a=>a.grantorOid!==target.ownerOid||a.grantable||!expected.delete(`${a.granteeOid}:${a.privilege}`))||expected.size!==0)fail();
   }
 }
 return {databaseOwnerOid:raw.database.ownerOid,predefinedRoleOid:implicit!.oid};
}

type Witness=Readonly<{memberOid:string;nextRoleOid:string;membershipOid:string}>;
/**
 * Explicit membership only: PG16 edge options govern inheritance and SET
 * chains, not the member role's INHERIT default for future grants.
 * https://www.postgresql.org/docs/16/catalog-pg-auth-members.html
 * https://www.postgresql.org/docs/16/role-membership.html
 * Retain a deterministic witness edge so callers can reconstruct a path from
 * the complete edge list, without exponential all-path enumeration.
 */
function reverseGraph(raw:Raw){
 const reverse=new Map<string,Membership[]>();
 for(const m of [...raw.memberships].sort((a,b)=>Number(a.oid)-Number(b.oid))){
   const edges=reverse.get(m.roleOid)??[];edges.push(m);reverse.set(m.roleOid,edges);
 }
 // PG role memberships are acyclic; reject inconsistent inputs rather than
 // truncating recursive role chains.
 const active=new Set<string>(),done=new Set<string>();
 function visit(role:string){
   if(active.has(role))fail();if(done.has(role))return;
   active.add(role);for(const edge of reverse.get(role)??[])visit(edge.memberOid);
   active.delete(role);done.add(role);
 }
 for(const role of raw.roles)visit(role.oid);
 function reach(target:string,edgeAllowed:(edge:Membership)=>boolean):Witness[]{
   const seen=new Set([target]),queue=[target],result:Witness[]=[];
   for(let offset=0;offset<queue.length;offset++){
     const next=queue[offset]!;
     for(const edge of reverse.get(next)??[]){
       if(!edgeAllowed(edge)||seen.has(edge.memberOid))continue;
       seen.add(edge.memberOid);queue.push(edge.memberOid);result.push({memberOid:edge.memberOid,nextRoleOid:next,membershipOid:edge.oid});
     }
   }
   return result.sort((a,b)=>Number(a.memberOid)-Number(b.memberOid));
 }
 const paths=raw.roles.map(role=>({targetRoleOid:role.oid,member:reach(role.oid,()=>true),inherit:reach(role.oid,m=>m.inherit),set:reach(role.oid,m=>m.set),
   adminDirect:(reverse.get(role.oid)??[]).filter(m=>m.admin).map(m=>({memberOid:m.memberOid,membershipOid:m.oid,grantorOid:m.grantorOid}))}));
 const byTarget=new Map(paths.map(path=>[path.targetRoleOid,path]));
 // PG16 has distinct ADMIN membership inquiry and inherited-grantor
 // search; neither can be replaced by SET reachability. See REL_16_16
 // acl.c is_admin_of_role, has_admin_privs_of_role and select_best_admin:
 // https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/utils/adt/acl.c
 return paths.map(path=>{
   function viaHolder(kind:"member"|"inherit"|"set"){
     const seen=new Set<string>();const candidates:{memberOid:string;holderOid:string;adminMembershipOid:string}[]=[];
     for(const holder of path.adminDirect)for(const member of byTarget.get(holder.memberOid)![kind]){
       if(seen.has(member.memberOid))continue;seen.add(member.memberOid);
       candidates.push({memberOid:member.memberOid,holderOid:holder.memberOid,adminMembershipOid:holder.membershipOid});
     }
     return candidates.sort((a,b)=>Number(a.memberOid)-Number(b.memberOid));
   }
   // Each includes only indirect explicit paths; direct holders are separate.
   // ADMIN membership inquiry traverses any edge, inherited ADMIN candidates
   // traverse INHERIT edges, and SET-to-holder uses SET edges. None claims
   // grant legality, effective authorization or an actual role switch.
   return {...path,adminViaMembership:viaHolder("member"),adminViaInherit:viaHolder("inherit"),canSetToAdminHolder:viaHolder("set")};
 });
}

/** Raw observations and explicit path witnesses only, never authorization. */
export async function observePgTakeoverRoles(tx:PgCatalogReadTransaction,input:unknown){
 const request=checked(requestSchema,input);
 const first=checked(firstSchema,await tx.query(sessionSql,[]))[0]!.session;
 if(first.databaseName!==request.databaseName)fail();
 const raw=checked(resultSchema,await tx.query(catalogSql,[request.databaseOid,request.databaseName,request.schemaOid,request.schemaName]))[0]!.observation;
 if(!sameSession(first,raw.session))fail();
 const implicitDatabaseOwner=verify(raw,request);
 const reversePaths=reverseGraph(raw);
 const ownerPath=reversePaths.find(path=>path.targetRoleOid===implicitDatabaseOwner.databaseOwnerOid)!;
 // The PG16 implicit database owner edge is context-dependent, not a row in
 // pg_auth_members. It applies for MEMBER/INHERIT/SET recursion; preserve
 // explicit owner-path witnesses and the implicit final hop separately.
 const implicitDatabaseOwnerPaths={targetRoleOid:implicitDatabaseOwner.predefinedRoleOid, directMemberOid:implicitDatabaseOwner.databaseOwnerOid,
   memberViaOwner:ownerPath.member,inheritViaOwner:ownerPath.inherit,setViaOwner:ownerPath.set};
 return {status:"OBSERVED_READ_ONLY_NOT_CLOSURE" as const,executable:false as const,authority:"UNPROVEN" as const,
   request,raw,reversePaths,implicitDatabaseOwner,implicitDatabaseOwnerPaths,
   superuserRoleOids:raw.roles.filter(r=>r.superuser).map(r=>r.oid),
   predefinedRoleOids:raw.roles.filter(r=>r.name.startsWith("pg_")).map(r=>r.oid),
   unresolved:["effective-privileges-including-implicit-roles-and-superuser","role-setting-values-and-database-role-settings",
     "column-acls-and-other-object-classes","default-privileges-functions-extensions-and-all-schema-boundaries",
     "actual-native-owner-source-and-live-admission-provider","external-authority-and-commit-fence"] as const,
   terminal:null};
}
