import { z } from "zod";
import type { PgColumnFact, PgKeyFact } from "../../identity/pg-takeover-key-plan.ts";

/**
 * PG-EV r2 O1 read-only observation component, NOT source admission. Caller
 * owns one native PG16 read-only REPEATABLE READ / SERIALIZABLE transaction,
 * SET LOCAL search_path=pg_catalog and origin replication role, and must
 * prevent concurrent use of that session. This component never opens a DB,
 * issues transaction control, acquires write authority or asserts sealed A.
 * Native $n parameter placeholders deliberately require a PG transaction
 * adapter (not the generic DbReadSnapshot '?' SQL contract).
 */
export interface PgCatalogReadTransaction {
  query(sql: string, parameters: readonly unknown[]): Promise<unknown>;
}

const sessionSql = `SELECT pg_catalog.jsonb_build_object(
  'readOnly',pg_catalog.current_setting('transaction_read_only'),
  'isolation',pg_catalog.current_setting('transaction_isolation'),
  'searchPath',pg_catalog.current_setting('search_path'),
  'replicationRole',pg_catalog.current_setting('session_replication_role'),
  'version',pg_catalog.current_setting('server_version_num'),
  'pid',pg_catalog.pg_backend_pid(),
  'snapshot',pg_catalog.pg_current_snapshot()::pg_catalog.text
) AS session`;

const catalogSql = `WITH target AS (
  SELECT c.oid AS table_oid, n.oid AS schema_oid, c.relname, n.nspname,
    c.relowner, c.relkind, c.relpersistence, c.relispartition
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.oid=$1::pg_catalog.oid AND n.nspname=$2::pg_catalog.name
    AND c.oid=$3::pg_catalog.oid AND c.relname=$4::pg_catalog.name
), column_rows AS (
  SELECT a.*, t.typname, n.nspname AS type_schema
  FROM pg_catalog.pg_attribute a JOIN target r ON a.attrelid=r.table_oid
  LEFT JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
  WHERE a.attnum>0
  ORDER BY a.attnum LIMIT 257
), index_rows AS (
  SELECT i.*, c.relname AS index_name,c.relkind,c.relpersistence,c.relnamespace,
    c.relam,am.amname
  FROM pg_catalog.pg_index i JOIN target r ON i.indrelid=r.table_oid
  JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
  LEFT JOIN pg_catalog.pg_am am ON am.oid=c.relam
  ORDER BY i.indexrelid LIMIT 129
), collation_rows AS (
  SELECT c.*, n.nspname
  FROM pg_catalog.pg_collation c JOIN pg_catalog.pg_namespace n ON n.oid=c.collnamespace
  WHERE c.oid IN (SELECT attcollation FROM column_rows
    UNION SELECT u.coll FROM index_rows i CROSS JOIN LATERAL pg_catalog.unnest(i.indcollation::pg_catalog.oid[]) u(coll))
  ORDER BY c.oid LIMIT 513
)
SELECT pg_catalog.jsonb_build_object(
  'session',(SELECT session FROM (${sessionSql}) s),
  'relation',(SELECT pg_catalog.jsonb_build_object(
    'schemaOid',r.schema_oid::pg_catalog.text,'schemaName',r.nspname,'tableOid',r.table_oid::pg_catalog.text,
    'tableName',r.relname,'ownerOid',r.relowner::pg_catalog.text,'kind',r.relkind,'persistence',r.relpersistence,
    'partition',r.relispartition,'inherits',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_inherits h
      WHERE h.inhrelid=r.table_oid OR h.inhparent=r.table_oid)) FROM target r),
  'columnCount',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute a JOIN target r ON a.attrelid=r.table_oid WHERE a.attnum>0),
  'columns',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'attnum',a.attnum,'name',a.attname,'typeOid',a.atttypid::pg_catalog.text,'typeSchema',a.type_schema,
    'typeName',a.typname,'typmod',a.atttypmod,'collationOid',a.attcollation::pg_catalog.text,'notNull',a.attnotnull,
    'dropped',a.attisdropped,'generated',a.attgenerated,'identity',a.attidentity,'hasDefault',a.atthasdef)
    ORDER BY a.attnum) FROM column_rows a),'[]'::pg_catalog.jsonb),
  'indexCount',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_index i JOIN target r ON i.indrelid=r.table_oid),
  'indexes',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'oid',i.indexrelid::pg_catalog.text,'tableOid',i.indrelid::pg_catalog.text,'schemaOid',i.relnamespace::pg_catalog.text,
    'name',i.index_name,'kind',i.relkind,'persistence',i.relpersistence,'methodOid',i.relam::pg_catalog.text,'method',i.amname,
    'unique',i.indisunique,'primary',i.indisprimary,'immediate',i.indimmediate,'valid',i.indisvalid,
    'ready',i.indisready,'live',i.indislive,'checkXmin',i.indcheckxmin,'nullsNotDistinct',i.indnullsnotdistinct,
    'hasPredicate',i.indpred IS NOT NULL,'hasExpressions',i.indexprs IS NOT NULL,
    'nkeys',i.indnkeyatts,'nattrs',i.indnatts,
    'constraints',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint c WHERE c.conindid=i.indexrelid),
    'dependents',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_depend d
      WHERE d.refclassid='pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid=i.indexrelid),
    'keys',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'position',k.pos,'attnum',k.num,'collationOid',i.indcollation[(k.pos-1)::pg_catalog.int4]::pg_catalog.text,
      'option',i.indoption[(k.pos-1)::pg_catalog.int4],
      'opclassOid',o.oid::pg_catalog.text,'opclassSchema',onsp.nspname,'opclassName',o.opcname,
      'opclassInputOid',o.opcintype::pg_catalog.text,'opclassKeyOid',o.opckeytype::pg_catalog.text,
      'familyOid',f.oid::pg_catalog.text,'familySchema',fnsp.nspname,'familyName',f.opfname,
      'opclassMethodOid',o.opcmethod::pg_catalog.text,'familyMethodOid',f.opfmethod::pg_catalog.text,
      'equality',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'oid',e.oid::pg_catalog.text,'schema',en.nspname,'name',e.oprname,
        'leftOid',e.oprleft::pg_catalog.text,'rightOid',e.oprright::pg_catalog.text,'resultOid',e.oprresult::pg_catalog.text))
        FROM (SELECT a.amopopr FROM pg_catalog.pg_amop a WHERE a.amopfamily=f.oid AND a.amopmethod=i.relam
          AND a.amopstrategy=3 AND a.amoppurpose='s' AND a.amoplefttype=att.atttypid AND a.amoprighttype=att.atttypid
          LIMIT 2) op JOIN pg_catalog.pg_operator e ON e.oid=op.amopopr
          JOIN pg_catalog.pg_namespace en ON en.oid=e.oprnamespace),'[]'::pg_catalog.jsonb))
      ORDER BY k.pos)
      FROM pg_catalog.unnest(i.indkey::pg_catalog.int2[]) WITH ORDINALITY k(num,pos)
      LEFT JOIN column_rows att ON att.attnum=k.num
      LEFT JOIN pg_catalog.pg_opclass o ON o.oid=i.indclass[(k.pos-1)::pg_catalog.int4]
      LEFT JOIN pg_catalog.pg_namespace onsp ON onsp.oid=o.opcnamespace
      LEFT JOIN pg_catalog.pg_opfamily f ON f.oid=o.opcfamily
      LEFT JOIN pg_catalog.pg_namespace fnsp ON fnsp.oid=f.opfnamespace),'[]'::pg_catalog.jsonb))
    ORDER BY i.indexrelid) FROM index_rows i),'[]'::pg_catalog.jsonb),
  'collationCount',(SELECT pg_catalog.count(*) FROM collation_rows),
  'collations',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'oid',c.oid::pg_catalog.text,'schema',c.nspname,'name',c.collname,'provider',c.collprovider,
    'encoding',c.collencoding,'deterministic',c.collisdeterministic,'collate',c.collcollate,'ctype',c.collctype,
    'icuLocale',c.colliculocale,'storedVersion',c.collversion,'actualVersion',pg_catalog.pg_collation_actual_version(c.oid))
    ORDER BY c.oid) FROM collation_rows c),'[]'::pg_catalog.jsonb),
  'collision',(SELECT pg_catalog.jsonb_build_object('oid',c.oid::pg_catalog.text,'schemaOid',c.relnamespace::pg_catalog.text,
    'name',c.relname,'kind',c.relkind) FROM pg_catalog.pg_class c JOIN target r ON c.relnamespace=r.schema_oid
    WHERE c.relname=$5::pg_catalog.name)
) AS observation`;

const oid=z.string().regex(/^[1-9][0-9]{0,9}$/).refine(v=>Number(v)<=4294967295);
const oid0=z.union([z.literal("0"),oid]);
const identifier=z.string().regex(/^[A-Za-z_][A-Za-z_0-9]{0,62}$/);
const catalogName=z.string().min(1).max(256);
const int=z.number().int().min(-1).max(32767);
const count=z.number().int().min(0).max(1000000);
const attr=z.number().int().min(1).max(32767);
const flag=z.boolean();
const requestSchema=z.object({
  schemaOid:oid,schemaName:identifier,tableOid:oid,tableName:identifier,
  column:z.object({name:identifier,attnum:attr}).strict(),
  key:z.object({name:identifier,attnums:z.array(attr).min(1).max(32)}).strict(),
}).strict().refine(r=>new Set(r.key.attnums).size===r.key.attnums.length);
const sessionSchema=z.object({readOnly:z.literal("on"),isolation:z.enum(["repeatable read","serializable"]),
  searchPath:z.literal("pg_catalog"),replicationRole:z.literal("origin"),
  version:z.string().regex(/^160[0-9]{3}$/),pid:z.number().int().positive(),snapshot:z.string().min(1).max(65536)}).strict();
const relationSchema=z.object({schemaOid:oid,schemaName:catalogName,tableOid:oid,tableName:catalogName,ownerOid:oid,
  kind:z.literal("r"),persistence:z.literal("p"),partition:z.literal(false),inherits:z.literal(0)}).strict();
const collationSchema=z.object({oid,schema:catalogName,name:catalogName,provider:catalogName,encoding:int,deterministic:flag,
  collate:catalogName.nullable(),ctype:catalogName.nullable(),icuLocale:catalogName.nullable(),
  storedVersion:catalogName.nullable(),actualVersion:catalogName.nullable()}).strict();
const columnSchema=z.object({attnum:attr,name:catalogName,typeOid:oid0,typeSchema:catalogName.nullable(),typeName:catalogName.nullable(),
  typmod:z.number().int(),collationOid:oid0,notNull:flag,dropped:flag,generated:z.string().max(1),identity:z.string().max(1),hasDefault:flag}).strict();
const equalitySchema=z.object({oid,schema:catalogName,name:catalogName,leftOid:oid0,rightOid:oid0,resultOid:oid}).strict();
const keyColumnSchema=z.object({position:attr,attnum:z.number().int().min(-32768).max(32767),
  collationOid:oid0.nullable(),option:int.nullable(),opclassOid:oid.nullable(),opclassSchema:catalogName.nullable(),opclassName:catalogName.nullable(),
  opclassInputOid:oid.nullable(),opclassKeyOid:oid0.nullable(),familyOid:oid.nullable(),familySchema:catalogName.nullable(),familyName:catalogName.nullable(),
  opclassMethodOid:oid.nullable(),familyMethodOid:oid.nullable(),equality:z.array(equalitySchema).max(2)}).strict();
const indexSchema=z.object({oid,tableOid:oid,schemaOid:oid,name:catalogName,kind:catalogName,persistence:catalogName,
  methodOid:oid0,method:catalogName.nullable(),unique:flag,primary:flag,immediate:flag,valid:flag,ready:flag,live:flag,
  checkXmin:flag,nullsNotDistinct:flag,hasPredicate:flag,hasExpressions:flag,nkeys:attr,nattrs:attr,constraints:count,dependents:count,
  keys:z.array(keyColumnSchema).min(1).max(32)}).strict();
const observationSchema=z.object({session:sessionSchema,relation:relationSchema,columns:z.array(columnSchema).max(256),columnCount:count,
  indexes:z.array(indexSchema).max(128),indexCount:count,collations:z.array(collationSchema).max(512),collationCount:count,
  collision:z.object({oid,schemaOid:oid,name:catalogName,kind:catalogName}).strict().nullable()}).strict();
type RawObservation=z.infer<typeof observationSchema>;
type Request=z.infer<typeof requestSchema>;
type RawColumn=z.infer<typeof columnSchema>;
type RawIndex=z.infer<typeof indexSchema>;
type PgCollation=PgColumnFact["collation"];
const fail=():never=>{throw new Error("pg_catalog_observation_invalid");};
function checked<T extends z.ZodTypeAny>(schema:T,input:unknown):z.output<T>{const parsed=schema.safeParse(input);return parsed.success?parsed.data:fail();}
const firstSchema=z.array(z.object({session:sessionSchema}).strict()).length(1);
const resultSchema=z.array(z.object({observation:observationSchema}).strict()).length(1);
const builtinTypes=new Map([["25","text"],["20","int8"],["23","int4"]]);
const distinct=<T>(values:readonly T[])=>new Set(values).size===values.length;
function sameSession(a:z.infer<typeof sessionSchema>,b:z.infer<typeof sessionSchema>){
  return a.readOnly===b.readOnly&&a.isolation===b.isolation&&a.searchPath===b.searchPath&&a.replicationRole===b.replicationRole&&
    a.version===b.version&&a.pid===b.pid&&a.snapshot===b.snapshot;
}
function verifyRaw(raw:RawObservation,request:Request){
  const r=raw.relation;
  if(r.schemaOid!==request.schemaOid||r.schemaName!==request.schemaName||r.tableOid!==request.tableOid||r.tableName!==request.tableName||
    raw.columnCount!==raw.columns.length||raw.indexCount!==raw.indexes.length||raw.collationCount!==raw.collations.length||
    !distinct(raw.columns.map(c=>c.attnum))||!distinct(raw.columns.map(c=>c.name))||
    !distinct(raw.indexes.map(i=>i.oid))||!distinct(raw.indexes.map(i=>i.name))||!distinct(raw.collations.map(c=>c.oid)))fail();
  const collations=new Set(raw.collations.map(c=>c.oid));
  const referencedCollations=new Set([...raw.columns.map(c=>c.collationOid),...raw.indexes.flatMap(i=>i.keys.map(k=>k.collationOid))].filter((o):o is string=>o!==null&&o!=="0"));
  if(collations.size!==referencedCollations.size||[...collations].some(o=>!referencedCollations.has(o)))fail();
  const present=(o:string|null)=>o===null||o==="0"||collations.has(o);
  if(raw.columns.some(c=>!present(c.collationOid)))fail();
  for(const i of raw.indexes){
    if(i.tableOid!==r.tableOid||i.schemaOid!==r.schemaOid||i.nkeys>i.nattrs||i.keys.length!==i.nattrs||
      i.keys.some((k,pos)=>k.position!==pos+1||!present(k.collationOid)||
        (k.attnum>0&&!raw.columns.some(c=>c.attnum===k.attnum&&!c.dropped))||
        (k.attnum===0&&!i.hasExpressions)))fail();
  }
  if(raw.collision&&(raw.collision.schemaOid!==r.schemaOid||raw.collision.name!==request.key.name))fail();
  const named=raw.indexes.find(i=>i.name===request.key.name);
  if(named&&(!raw.collision||raw.collision.oid!==named.oid||raw.collision.kind!==named.kind))fail();
  const byOid=raw.collision&&raw.indexes.find(i=>i.oid===raw.collision?.oid);
  if(byOid&&byOid.name!==request.key.name)fail();
}
function collation(raw:RawObservation,id:string,typeOid:string):PgCollation|null {
  if(id==="0")return typeOid!=="25"?{kind:"none",oid:"0"}:null;
  const row=raw.collations.find(c=>c.oid===id);
  // Only exact versionless C/POSIX is interpreted by this first observer.
  // All other collations (including actual_version values) remain raw facts.
  if(!row||typeOid!=="25"||row.schema!=="pg_catalog"||row.provider!=="c"||row.encoding!==-1||!row.deterministic||
    (row.name!=="C"&&row.name!=="POSIX")||row.collate!==row.name||row.ctype!==row.name||
    row.storedVersion!==null||row.actualVersion!==null||row.icuLocale!==null)return null;
  return {kind:"named",oid:row.oid,qualifiedName:`pg_catalog.${row.name}`,provider:"c",locale:row.name,
    deterministic:true,storedVersion:null,actualVersion:null};
}
function columnFact(raw:RawObservation,c:RawColumn):PgColumnFact|null{
  const co=collation(raw,c.collationOid,c.typeOid);
  if(!co||c.dropped||c.generated!==""||c.identity!==""||c.hasDefault||c.typmod!==-1||
    c.typeSchema!=="pg_catalog"||!builtinTypes.has(c.typeOid)||builtinTypes.get(c.typeOid)!==c.typeName)return null;
  return {tableOid:raw.relation.tableOid,attnum:c.attnum,name:c.name,typeOid:c.typeOid,typeName:`pg_catalog.${c.typeName}`,
    typmod:c.typmod,collation:co,nullable:!c.notNull,dropped:false,generated:"",identity:"",defaultExpression:null};
}
function indexFact(raw:RawObservation,i:RawIndex):PgKeyFact|null{
  if(i.kind!=="i"||i.persistence!=="p"||i.method!=="btree"||i.methodOid==="0"||!i.unique||i.primary||!i.immediate||
    !i.valid||!i.ready||!i.live||i.checkXmin||i.nullsNotDistinct||i.hasPredicate||i.hasExpressions||
    i.constraints||i.dependents||i.nattrs!==i.nkeys||!distinct(i.keys.map(k=>k.attnum)))return null;
  const columns:PgKeyFact["columns"][number][]=[];
  for(const k of i.keys){
    const c=raw.columns.find(a=>a.attnum===k.attnum),e=k.equality[0];
    if(!c||!columnFact(raw,c)||k.collationOid===null||k.collationOid!==c.collationOid||k.option!==0||
      k.opclassSchema!=="pg_catalog"||k.familySchema!=="pg_catalog"||!k.opclassOid||!k.opclassName||
      !k.familyOid||!k.familyName||k.opclassInputOid!==c.typeOid||k.opclassKeyOid!=="0"||
      k.opclassMethodOid!==i.methodOid||k.familyMethodOid!==i.methodOid||
      k.equality.length!==1||!e||e.schema!=="pg_catalog"||e.name!=="="||e.leftOid!==c.typeOid||e.rightOid!==c.typeOid||e.resultOid!=="16")return null;
    const co=collation(raw,k.collationOid,c.typeOid);if(!co)return null;
    columns.push({attnum:k.attnum,typeOid:c.typeOid,collation:co,opclass:`pg_catalog.${k.opclassName}`,opclassOid:k.opclassOid,
      opfamily:`pg_catalog.${k.familyName}`,opfamilyOid:k.familyOid,equalityOperator:"pg_catalog.=",equalityOperatorOid:e.oid,
      equalityLeftTypeOid:e.leftOid,equalityRightTypeOid:e.rightOid,descending:false,nullsFirst:false});
  }
  return {tableOid:i.tableOid,schemaOid:i.schemaOid,name:i.name,accessMethod:"btree",accessMethodOid:i.methodOid,unique:true,
    primary:false,deferrable:false,valid:true,ready:true,live:true,immediate:true,checkXmin:false,nullsNotDistinct:false,
    keyCount:i.nkeys,attributeCount:i.nattrs,predicate:null,expressions:null,dependency:"none",columns};
}
function projections(raw:RawObservation,request:Request){
  const exact=raw.columns.find(c=>c.attnum===request.column.attnum&&c.name===request.column.name);
  const conflicting=raw.columns.some(c=>c.attnum===request.column.attnum||c.name===request.column.name);
  const fact=exact?columnFact(raw,exact):null;
  const column=fact?{kind:"observed" as const,fact}:conflicting?null:
    {kind:"missing" as const,catalogComplete:true,request:{tableOid:request.tableOid,...request.column}};
  const requested=new Set(request.key.attnums);
  const sameSet=(i:RawIndex)=>i.nkeys===requested.size&&i.keys.slice(0,i.nkeys).every(k=>requested.has(k.attnum))&&
    distinct(i.keys.slice(0,i.nkeys).map(k=>k.attnum));
  const relevant=raw.indexes.filter(i=>i.name===request.key.name||sameSet(i));
  const candidates=relevant.map(i=>indexFact(raw,i));
  const keyColumnsKnown=request.key.attnums.every(num=>raw.columns.some(c=>c.attnum===num&&columnFact(raw,c)));
  const nameCollision=!!raw.collision&&!relevant.some(i=>i.oid===raw.collision?.oid&&sameSet(i));
  // A relevant unsupported/partial/expression key is never a safe absence.
  // Any expression index may conceal an unknown tuple; conservatively block.
  const catalogComplete=keyColumnsKnown&&!raw.indexes.some(i=>i.hasExpressions||i.keys.some(k=>k.attnum<=0))&&
    candidates.every((c):c is PgKeyFact=>c!==null);
  return {column,key:{request:{tableOid:request.tableOid,schemaOid:request.schemaOid,...request.key},
    catalogComplete,nameCollision,candidates:catalogComplete?candidates.filter((c):c is PgKeyFact=>c!==null):[]}};
}
/** Result is read-only component evidence; actual PG policy and closed authority remain unresolved. */
export async function observePgTakeoverCatalog(tx:PgCatalogReadTransaction,input:unknown){
  const request=checked(requestSchema,input);
  const first=checked(firstSchema,await tx.query(sessionSql,[]))[0]!.session;
  const raw=checked(resultSchema,await tx.query(catalogSql,[request.schemaOid,request.schemaName,request.tableOid,request.tableName,request.key.name]))[0]!.observation;
  if(!sameSession(first,raw.session))fail();
  verifyRaw(raw,request);
  return {status:"OBSERVED_READ_ONLY_NOT_QUALIFIED" as const,executable:false as const,authority:"UNPROVEN" as const,
    request,raw,...projections(raw,request),p1ForeignKeyComplete:false as const,terminal:null};
}
