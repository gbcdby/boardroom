import { isIP } from "node:net";
import { z } from "zod";
import { PG_CATALOG_GUARD_MODULE, PG_CATALOG_GUARD_SOURCE_DIGESTS } from "./postgres-catalog-guard/fixed-module.ts";
import { readModuleJson } from "./postgres-catalog-guard/strict-json.ts";

/**
 * EV-PG-O2-P1, detached NEGATIVE-ONLY diagnostic. No serialization of native
 * ownership is authority. This module has no capability factory, live handle,
 * connection, SQL executor, ledger mutation, or success result. Actual O2-N1/N2
 * and independent provider/native commit fence remain necessary; a complete
 * matching report is not a qualification, permit, rollback or release.
 */
const MAX_REPORT_BYTES=1024*1024; // Value parsing bound, not operation budget.
const hash=z.string().length(64).refine(value=>!/[^a-f0-9]/.test(value));
const uint0=z.string().min(1).max(20).refine(value=>!/[^0-9]/.test(value)&&
  (value==="0"||value[0]!=="0")&&BigInt(value)<=18446744073709551615n);
const positive=uint0.refine(value=>value!=="0");
const oid=positive.refine(value=>BigInt(value)<=4294967295n);
const oid0=z.union([z.literal("0"),oid]);
const name=z.string().min(1).refine(value=>Buffer.byteLength(value,"utf8")<=63&&!value.includes("\0"));
const serverVersion=z.string().length(6).refine(value=>value[0]!=="0"&&!/[^0-9]/.test(value));
const count=z.number().int().min(0).max(Math.floor(Number.MAX_SAFE_INTEGER/8));
const positiveCount=count.refine(value=>value>0);
const bindingSchema=z.object({
  systemIdentifier:positive,databaseOid:oid,databaseName:name,schemaOid:oid,schemaName:name,
  serverAddress:z.string().max(64).refine(value=>isIP(value)!==0).nullable(),serverPort:z.number().int().min(1).max(65535).nullable(),
  descriptorDigest:hash,markerDigest:hash,rootDigest:hash,serverVersion,postmasterEpochDigest:hash,
  backendPid:positiveCount,backendStartDigest:hash,sessionUserOid:oid,currentUserOid:oid,roleOid:oid,transactionId:positive,
  guardDigest:hash,admission:z.enum(["sealed","open","draining","unknown"]),phase:z.enum(["snapshot_ready","s2_profile_committed"]),protocol:z.union([z.literal(1),z.literal(2)]),terminal:z.null(),
  planDigest:hash,predecessorDigest:hash,headDigest:hash,ownerGeneration:uint0,fenceEpoch:uint0,leaseDigest:hash,
  ledgerOriginDigest:hash,originalStartedAtMs:count,originalDeadlineMs:positiveCount,
  originalSqlBudget:positiveCount,originalRowsBudget:positiveCount,originalBytesBudget:positiveCount,
  beforeSqlCharged:count,beforeRowsCharged:count,beforeBytesCharged:count,
}).strict().refine(value=>(value.serverAddress===null)===(value.serverPort===null));
type Binding=z.infer<typeof bindingSchema>;

const lockSchema=z.object({databaseOid:oid0,relationOid:oid,granted:z.boolean(),mode:z.string().min(1).max(64)}).strict();
const h04Schema=z.object({
  purpose:z.enum(["source-control","verification-only"]),serverVersion,
  moduleSha256:hash,directDependenciesSha256:hash,helper:z.string().min(1).max(128),
  helperReturnedVoid:z.boolean(),firstQueryIndex:positiveCount,isolation:z.string().min(1).max(32),transactionReadOnly:z.boolean(),
  sessionReplicationRole:z.string().min(1).max(16),searchPath:z.string().min(1).max(128),
  databaseOid:oid,backendPid:positiveCount,backendStartDigest:hash,transactionId:positive,postmasterEpochDigest:hash,
  inRecovery:z.boolean(),fsync:z.string().min(1).max(16),
  locks:z.array(lockSchema).max(128),
}).strict();
type H04=z.infer<typeof h04Schema>;

const ledgerSchema=z.object({
  originDigest:hash,startedAtMs:count,deadlineMs:positiveCount,
  wireCalls:count,fixedModePredicates:count,utilityStatements:count,relationLockRequests:count,fixedSqlPrecharge:count,
  fixedWireRowsPrecharge:count,fixedGuardRowBytesPrecharge:count,
  beforeSqlCharged:count,beforeRowsCharged:count,beforeBytesCharged:count,
  readbackSql:count,monitoringSql:count,cleanupSql:count,totalSqlCharged:count,sqlBudget:positiveCount,
  returnedRows:count,returnedBytes:count,rowsBudget:positiveCount,bytesBudget:positiveCount,
}).strict();
type Ledger=z.infer<typeof ledgerSchema>;

const refsSchema=z.object({
  currentStrictSourceReceipt:hash.nullable(),roleClosure:hash.nullable(),externalActorBarrier:hash.nullable(),
  sourceWriterClosure:hash.nullable(),nativeDependencyObservation:hash.nullable(),continuousFenceObservation:hash.nullable(),
}).strict();

const lifecycleSchema=z.object({
  progress:z.enum(["before-j-a","mutation-started","commit-boundary-unresolved","unknown"]),
  fence:z.enum(["none-observed","loss-observed","unknown"]),
  transport:z.enum(["not-attempted","commit-reported","abort-reported","uncertain"]),
  effectReadback:z.enum(["not-observed","unchanged-reported","changed-reported"]),
}).strict();

const reportSchema=z.object({
  contract:z.literal("boardroom-pg-authority-detached-diagnostic/r1"),
  providerMethod:z.enum(["absent","serialized-caller-claim","ordinary-advisory-lock","existing-table-locks","repeat-snapshots","external-provider-report"]),
  expected:bindingSchema,observed:bindingSchema,h04:h04Schema.nullable(),ledger:ledgerSchema.nullable(),
  evidenceRefs:refsSchema,lifecycle:lifecycleSchema,
}).strict();

const baseBlockers=[
  "LIVE_PROVIDER_UNAVAILABLE","NATIVE_OWNER_UNAVAILABLE","SAME_NATIVE_TRANSACTION_UNPROVEN","CONTINUOUS_COMMIT_FENCE_UNPROVEN",
  "ROLE_DDL_CLOSURE_UNPROVEN","CURRENT_STRICT_SOURCE_UNPROVEN","SOURCE_WRITER_CLOSURE_UNPROVEN",
  "H04_NATIVE_DEPENDENCIES_UNPROVEN","H04_NATIVE_LOCKS_UNPROVEN","H04_NATIVE_LEDGER_UNPROVEN","NATIVE_SQL_FACADE_UNPROVEN",
] as const;
type Blocker=typeof baseBlockers[number]|
  "DETACHED_REPORT_MISSING"|"DETACHED_REPORT_INVALID"|"REPORTED_PROVIDER_NOT_LIVE"|
  "SOURCE_IDENTITY_MISMATCH"|"SESSION_TRANSACTION_MISMATCH"|"FENCE_HEAD_MISMATCH"|
  "H04_EVIDENCE_MISSING"|"H04_CONTEXT_MISMATCH"|"H04_LOCK_SET_MISMATCH"|"H04_LEDGER_MISSING"|"H04_LEDGER_MISMATCH"|
  "DETACHED_EVIDENCE_INCOMPLETE"|"FENCE_LOSS_REPORTED"|"FENCE_STATE_UNPROVEN"|"EFFECT_UNVERIFIED";

type Common=Readonly<{
  executable:false;authority:"UNPROVEN";effect:"UNVERIFIED";blockers:readonly Blocker[];
}>;
export type PgAuthorityDiagnostic =
  | Common & Readonly<{status:"BLOCKED_AUTHORITY";requiredAction:"DO_NOT_START_IF_STARTED_ABORT_AND_REVALIDATE"}>
  | Common & Readonly<{status:"INCONCLUSIVE";requiredAction:"PREVENT_OR_ABORT_AND_INDEPENDENT_READBACK"}>;

function result(extra:readonly Blocker[],inconclusive=false):PgAuthorityDiagnostic {
  const common={executable:false as const,authority:"UNPROVEN" as const,effect:"UNVERIFIED" as const,
    blockers:Object.freeze([...new Set<Blocker>([...baseBlockers,...extra])])};
  return Object.freeze(inconclusive?
    {...common,status:"INCONCLUSIVE" as const,requiredAction:"PREVENT_OR_ABORT_AND_INDEPENDENT_READBACK" as const}:
    {...common,status:"BLOCKED_AUTHORITY" as const,requiredAction:"DO_NOT_START_IF_STARTED_ABORT_AND_REVALIDATE" as const});
}

const differs=(a:Binding,b:Binding,fields:readonly (keyof Binding)[])=>fields.some(field=>a[field]!==b[field]);
function contextBlockers(a:Binding,b:Binding):Blocker[] {
  const extra:Blocker[]=[];
  if(differs(a,b,["systemIdentifier","databaseOid","databaseName","schemaOid","schemaName","serverAddress","serverPort","descriptorDigest","markerDigest","rootDigest"]))
    extra.push("SOURCE_IDENTITY_MISMATCH");
  if(differs(a,b,["backendPid","backendStartDigest","sessionUserOid","currentUserOid","roleOid","transactionId","postmasterEpochDigest"]))
    extra.push("SESSION_TRANSACTION_MISMATCH");
  if(differs(a,b,["guardDigest","admission","phase","protocol","terminal","planDigest","predecessorDigest","headDigest","ownerGeneration","fenceEpoch","leaseDigest"])||
    [a,b].some(v=>v.admission!=="sealed"||(v.phase==="snapshot_ready"?v.protocol!==1:v.protocol!==2)))
    extra.push("FENCE_HEAD_MISMATCH");
  if(a.serverVersion!==PG_CATALOG_GUARD_MODULE.serverVersionNum||b.serverVersion!==PG_CATALOG_GUARD_MODULE.serverVersionNum)
    extra.push("H04_CONTEXT_MISMATCH");
  if(differs(a,b,["ledgerOriginDigest","originalStartedAtMs","originalDeadlineMs","originalSqlBudget","originalRowsBudget","originalBytesBudget",
      "beforeSqlCharged","beforeRowsCharged","beforeBytesCharged"])||
    [a,b].some(v=>v.originalStartedAtMs>=v.originalDeadlineMs))extra.push("H04_LEDGER_MISMATCH");
  return extra;
}

function h04Blockers(binding:Binding,h04:H04|null):Blocker[] {
  if(!h04)return ["H04_EVIDENCE_MISSING"];
  const extra:Blocker[]=[];
  const expectedHelper=PG_CATALOG_GUARD_MODULE.helpers.find(h=>h.mode==="SHARE ROW EXCLUSIVE")!;
  if(h04.purpose!=="source-control"||h04.serverVersion!==binding.serverVersion||
    h04.serverVersion!==PG_CATALOG_GUARD_MODULE.serverVersionNum||h04.inRecovery!==false||h04.fsync!=="on"||
    h04.moduleSha256!==PG_CATALOG_GUARD_SOURCE_DIGESTS.module||h04.directDependenciesSha256!==PG_CATALOG_GUARD_SOURCE_DIGESTS.dependencies||
    h04.helper!==expectedHelper.key||!h04.helperReturnedVoid||h04.firstQueryIndex!==1||h04.isolation!=="read committed"||
    h04.transactionReadOnly!==false||h04.sessionReplicationRole!=="origin"||h04.searchPath!=="pg_catalog, pg_temp"||
    h04.databaseOid!==binding.databaseOid||h04.backendPid!==binding.backendPid||h04.backendStartDigest!==binding.backendStartDigest||
    h04.transactionId!==binding.transactionId||h04.postmasterEpochDigest!==binding.postmasterEpochDigest)
    extra.push("H04_CONTEXT_MISMATCH");
  // The 64 fixed relation requests, including 11 shared entries, are not 64
  // SQL statements; this only diagnoses the exact detached lock-set shape.
  const expected=new Set(PG_CATALOG_GUARD_MODULE.catalogRelations.map(row=>`${row.relisshared?"0":binding.databaseOid}:${row.oid}`));
  const actual=new Set(h04.locks.map(row=>`${row.databaseOid}:${row.relationOid}`));
  if(h04.locks.length!==expected.size||actual.size!==expected.size||[...actual].some(key=>!expected.has(key))||
    h04.locks.some(row=>!row.granted||row.mode!=="ShareRowExclusiveLock"))
    extra.push("H04_LOCK_SET_MISMATCH");
  return extra;
}

function ledgerBlockers(binding:Binding,ledger:Ledger|null):Blocker[] {
  if(!ledger)return ["H04_LEDGER_MISSING"];
  const cost=PG_CATALOG_GUARD_MODULE.helpers.find(h=>h.mode==="SHARE ROW EXCLUSIVE")!.costUpperBound;
  if(ledger.originDigest!==binding.ledgerOriginDigest||ledger.startedAtMs!==binding.originalStartedAtMs||
    ledger.deadlineMs!==binding.originalDeadlineMs||ledger.startedAtMs>=ledger.deadlineMs||
    ledger.sqlBudget!==binding.originalSqlBudget||ledger.rowsBudget!==binding.originalRowsBudget||ledger.bytesBudget!==binding.originalBytesBudget||
    ledger.beforeSqlCharged!==binding.beforeSqlCharged||ledger.beforeRowsCharged!==binding.beforeRowsCharged||ledger.beforeBytesCharged!==binding.beforeBytesCharged||
    ledger.wireCalls!==cost.wireCalls||ledger.fixedModePredicates!==cost.fixedModePredicates||
    ledger.utilityStatements!==cost.utilityStatements||ledger.relationLockRequests!==cost.relationLockRequests||
    ledger.fixedSqlPrecharge!==cost.sqlPrechargeIncludingWireAndPredicates||ledger.fixedWireRowsPrecharge!==cost.wireRowsUpperBound||
    ledger.fixedGuardRowBytesPrecharge!==cost.fixedGuardRowUtf8Bytes||
    ledger.fixedSqlPrecharge!==ledger.wireCalls+ledger.fixedModePredicates+ledger.utilityStatements||
    ledger.readbackSql<1||ledger.totalSqlCharged<ledger.beforeSqlCharged+ledger.fixedSqlPrecharge+ledger.readbackSql+ledger.monitoringSql+ledger.cleanupSql||
    ledger.returnedRows<ledger.beforeRowsCharged+ledger.fixedWireRowsPrecharge||
    ledger.returnedBytes<ledger.beforeBytesCharged+ledger.fixedGuardRowBytesPrecharge||
    ledger.totalSqlCharged>ledger.sqlBudget||ledger.returnedRows>ledger.rowsBudget||ledger.returnedBytes>ledger.bytesBudget)
    return ["H04_LEDGER_MISMATCH"];
  return [];
}

/**
 * Only primitive JSON text is accepted. It is detached diagnostic material;
 * nonempty matching hashes, H04 parser success, live-looking claims, or even
 * complete structurally consistent reports cannot supply native authority.
 * Every outcome remains nonexecutable; no honest UNKNOWN-after-commit outcome
 * is possible here because continuous native closure is not established.
 */
export function diagnosePgAuthority(input:unknown):PgAuthorityDiagnostic {
  if(input===undefined||input===null)return result(["DETACHED_REPORT_MISSING"]);
  if(typeof input!=="string"||input.length>MAX_REPORT_BYTES||Buffer.byteLength(input,"utf8")>MAX_REPORT_BYTES)
    return result(["DETACHED_REPORT_INVALID"]);
  let report:z.infer<typeof reportSchema>;
  try{
    const parsed=reportSchema.safeParse(readModuleJson(input));
    if(!parsed.success)return result(["DETACHED_REPORT_INVALID"]);
    report=parsed.data;
  }catch{return result(["DETACHED_REPORT_INVALID"]);}
  const extra:Blocker[]=[
    ...contextBlockers(report.expected,report.observed),
    ...h04Blockers(report.observed,report.h04),
    ...ledgerBlockers(report.observed,report.ledger),
  ];
  if(report.providerMethod!=="absent")extra.push("REPORTED_PROVIDER_NOT_LIVE");
  if(Object.values(report.evidenceRefs).some(value=>value===null))extra.push("DETACHED_EVIDENCE_INCOMPLETE");
  if(report.lifecycle.fence==="loss-observed")extra.push("FENCE_LOSS_REPORTED");
  if(report.lifecycle.fence==="unknown")extra.push("FENCE_STATE_UNPROVEN");
  // Caller-reported abort/unchanged state is not independent proof. Any
  // possible already-started effect requires real prevention/abort and fresh
  // authority+head/catalog readback. A contradictory phase cannot hide it.
  const possibleEffect=report.lifecycle.progress!=="before-j-a"||
    report.lifecycle.transport!=="not-attempted"||report.lifecycle.effectReadback!=="not-observed";
  if(possibleEffect)extra.push("EFFECT_UNVERIFIED");
  return result(extra,possibleEffect);
}
