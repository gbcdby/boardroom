import assert from "node:assert/strict";
import test from "node:test";
import manifest from "../src/server/storage/maintenance/postgres-catalog-guard/module-manifest.json" with {type:"json"};
import { diagnosePgAuthority } from "../src/server/storage/maintenance/pg-takeover-authority-gate.ts";

const h=(s:string)=>s.repeat(64);
const binding={
  systemIdentifier:"18446744073709551615", databaseOid:"12800", databaseName:"boardroom", schemaOid:"20000", schemaName:"owned",
  serverAddress:"127.0.0.1",serverPort:55432,descriptorDigest:h("a"), markerDigest:h("b"), rootDigest:h("c"), serverVersion:"160015", postmasterEpochDigest:h("d"),
  backendPid:321, backendStartDigest:h("e"), sessionUserOid:"11", currentUserOid:"11", roleOid:"11", transactionId:"412",
  guardDigest:h("f"), admission:"sealed", phase:"s2_profile_committed", protocol:2, terminal:null, planDigest:h("1"), predecessorDigest:h("2"),
  headDigest:h("3"), ownerGeneration:"4", fenceEpoch:"5", leaseDigest:h("6"), ledgerOriginDigest:h("7"),
  originalStartedAtMs:100, originalDeadlineMs:200, originalSqlBudget:40, originalRowsBudget:200, originalBytesBudget:1000,
  beforeSqlCharged:2,beforeRowsCharged:3,beforeBytesCharged:5,
};
const h04={purpose:"source-control",serverVersion:"160015",moduleSha256:"39e2c146e65016d037ff83223b982513f0e327ea0efc15b752c3aa82049eba57",
  directDependenciesSha256:"f33dcfd51e268b7228a85a430650e755a459f67c626180f5f455bd4db5bf0935",
  helper:"boardroom_catalog_guard_v1.acquire_sre()",helperReturnedVoid:true,firstQueryIndex:1,isolation:"read committed",transactionReadOnly:false,
  sessionReplicationRole:"origin",searchPath:"pg_catalog, pg_temp",inRecovery:false,fsync:"on",databaseOid:binding.databaseOid,backendPid:binding.backendPid,
  backendStartDigest:binding.backendStartDigest,transactionId:binding.transactionId,postmasterEpochDigest:binding.postmasterEpochDigest,
  locks:manifest.catalogRelations.map(row=>({databaseOid:row.relisshared?"0":binding.databaseOid,relationOid:row.oid,granted:true,mode:"ShareRowExclusiveLock"}))};
const ledger={originDigest:binding.ledgerOriginDigest,startedAtMs:100,deadlineMs:200,
  wireCalls:1,fixedModePredicates:3,utilityStatements:1,relationLockRequests:64,fixedSqlPrecharge:5,fixedWireRowsPrecharge:1,fixedGuardRowBytesPrecharge:12,
  beforeSqlCharged:2,beforeRowsCharged:3,beforeBytesCharged:5,
  readbackSql:9,monitoringSql:2,cleanupSql:1,totalSqlCharged:19,sqlBudget:40,
  returnedRows:100,returnedBytes:900,rowsBudget:200,bytesBudget:1000};
const refs={currentStrictSourceReceipt:h("a"),roleClosure:h("b"),externalActorBarrier:h("c"),sourceWriterClosure:h("d"),nativeDependencyObservation:h("e"),continuousFenceObservation:h("f")};
const lifecycle={progress:"before-j-a",fence:"none-observed",transport:"not-attempted",effectReadback:"not-observed"};
const report=()=>({contract:"boardroom-pg-authority-detached-diagnostic/r1",providerMethod:"external-provider-report",expected:{...binding},observed:{...binding},h04:structuredClone(h04),ledger:{...ledger},evidenceRefs:{...refs},lifecycle:{...lifecycle}});
const diagnose=(value:unknown)=>diagnosePgAuthority(JSON.stringify(value));
const has=(value:ReturnType<typeof diagnosePgAuthority>,reason:string)=>assert.ok(value.blockers.includes(reason as never),JSON.stringify(value));

test("无 live provider 或 native owner；完整匹配 detached report 仍明确拒绝",()=>{
  assert.equal(h04.locks.length,64);assert.equal(h04.locks.filter(x=>x.databaseOid==="0").length,11);
  for(const method of ["absent","serialized-caller-claim","ordinary-advisory-lock","existing-table-locks","repeat-snapshots","external-provider-report"]){
    const result=diagnose({...report(),providerMethod:method});
    assert.equal(result.status,"BLOCKED_AUTHORITY");assert.equal(result.executable,false);
    has(result,"LIVE_PROVIDER_UNAVAILABLE");has(result,"NATIVE_OWNER_UNAVAILABLE");has(result,"CONTINUOUS_COMMIT_FENCE_UNPROVEN");
    has(result,"CURRENT_STRICT_SOURCE_UNPROVEN");has(result,"ROLE_DDL_CLOSURE_UNPROVEN");
    assert.ok(!result.blockers.includes("H04_LOCK_SET_MISMATCH"));
    assert.ok(!result.blockers.includes("H04_LEDGER_MISMATCH"));
    assert.ok(Object.isFrozen(result.blockers));
  }
  assert.equal(diagnosePgAuthority(undefined).status,"BLOCKED_AUTHORITY");
  assert.equal(diagnosePgAuthority({closed:true,accepted:true}).status,"BLOCKED_AUTHORITY");
  has(diagnose({...report(),accepted:true}),"DETACHED_REPORT_INVALID");
  has(diagnosePgAuthority('{"contract":"a","contract":"b"}'),"DETACHED_REPORT_INVALID");
  has(diagnosePgAuthority("x".repeat(1024*1024+1)),"DETACHED_REPORT_INVALID");
  const hostile={get provider(){throw Error("getter executed");}};
  has(diagnosePgAuthority(hostile),"DETACHED_REPORT_INVALID");
  for(const patch of [{rootDigest:"a".repeat(63)+"\n"},{databaseOid:"12800\n"},{serverVersion:"160015\n"},{serverAddress:"not-an-ip"}])
    has(diagnose({...report(),observed:{...binding,...patch}}),"DETACHED_REPORT_INVALID");
});

test("source、transaction、role、epoch、head、lease、H04 version 与上下文精确对照；不发 authority",()=>{
  for(const [key,value,reason] of [
    ["databaseOid","12801","SOURCE_IDENTITY_MISMATCH"],["serverPort",55433,"SOURCE_IDENTITY_MISMATCH"],["schemaOid","20001","SOURCE_IDENTITY_MISMATCH"],
    ["serverVersion","160016","H04_CONTEXT_MISMATCH"],["transactionId","413","SESSION_TRANSACTION_MISMATCH"],
    ["backendPid",333,"SESSION_TRANSACTION_MISMATCH"],["currentUserOid","12","SESSION_TRANSACTION_MISMATCH"],
    ["postmasterEpochDigest",h("0"),"SESSION_TRANSACTION_MISMATCH"],["fenceEpoch","6","FENCE_HEAD_MISMATCH"],
    ["headDigest",h("0"),"FENCE_HEAD_MISMATCH"],["admission","open","FENCE_HEAD_MISMATCH"],["leaseDigest",h("0"),"FENCE_HEAD_MISMATCH"],
    ["ledgerOriginDigest",h("0"),"H04_LEDGER_MISMATCH"],["originalDeadlineMs",201,"H04_LEDGER_MISMATCH"],
  ] as const){
    const candidate=report();const result=diagnose({...candidate,observed:{...candidate.observed,[key]:value}});
    assert.equal(result.status,"BLOCKED_AUTHORITY");has(result,reason);
  }
  const wrongBoth=report();wrongBoth.expected.serverVersion="160016";wrongBoth.observed.serverVersion="160016";wrongBoth.h04.serverVersion="160016";
  has(diagnose(wrongBoth),"H04_CONTEXT_MISMATCH");
  const badPurpose=report();badPurpose.h04.purpose="verification-only";has(diagnose(badPurpose),"H04_CONTEXT_MISMATCH");
  const wrongShared=report();const i=wrongShared.h04.locks.findIndex(v=>v.databaseOid==="0");
  wrongShared.h04.locks[i]!.databaseOid=binding.databaseOid;has(diagnose(wrongShared),"H04_LOCK_SET_MISMATCH");
  const duplicate=report();duplicate.h04.locks[0]={...duplicate.h04.locks[1]!};has(diagnose(duplicate),"H04_LOCK_SET_MISMATCH");
  const missing=report();missing.h04.locks.pop();has(diagnose(missing),"H04_LOCK_SET_MISMATCH");
  for(const patch of [{firstQueryIndex:2},{transactionReadOnly:true},{isolation:"repeatable read"},{helperReturnedVoid:false},{transactionId:"414"},
    {sessionReplicationRole:"replica"},{inRecovery:true},{fsync:"off"},{searchPath:"public, pg_catalog"},{moduleSha256:h("0")},{directDependenciesSha256:h("0")}])
    has(diagnose({...report(),h04:{...h04,...patch}}),"H04_CONTEXT_MISMATCH");
});

test("计费和证据均为 detached；固定 1+3+1 SQL 不等于 64 relation requests，原预算不重开",()=>{
  for(const patch of [{wireCalls:2},{fixedModePredicates:2},{utilityStatements:0},{relationLockRequests:63},{fixedSqlPrecharge:64},
    {totalSqlCharged:18},{totalSqlCharged:41},{deadlineMs:201},{startedAtMs:101},{returnedRows:201},{returnedBytes:1001},
    {sqlBudget:41},{rowsBudget:201},{bytesBudget:1001},{beforeSqlCharged:0},{beforeRowsCharged:0},{beforeBytesCharged:0},
    {fixedWireRowsPrecharge:0},{fixedGuardRowBytesPrecharge:0},{returnedRows:3},{returnedBytes:16}])
    has(diagnose({...report(),ledger:{...ledger,...patch}}),"H04_LEDGER_MISMATCH");
  has(diagnose({...report(),ledger:null}),"H04_LEDGER_MISSING");
  has(diagnose({...report(),ledger:{...ledger,cleanupSql:undefined}}),"DETACHED_REPORT_INVALID");
  has(diagnose({...report(),h04:null}),"H04_EVIDENCE_MISSING");
  has(diagnose({...report(),evidenceRefs:{...refs,externalActorBarrier:null}}),"DETACHED_EVIDENCE_INCOMPLETE");
  // Even exact serialized evidence refs are NOT authority.
  has(diagnose(report()),"LIVE_PROVIDER_UNAVAILABLE");
});

test("已知 fence loss 或启动后未知 effect 必须独立阻止/abort/readback，不能由 caller 声称成功/rollback/UNKNOWN",()=>{
  const before=diagnose({...report(),lifecycle:{...lifecycle,fence:"loss-observed"}});
  assert.equal(before.status,"BLOCKED_AUTHORITY");has(before,"FENCE_LOSS_REPORTED");
  for(const transport of ["not-attempted","commit-reported","abort-reported","uncertain"]){
    for(const effectReadback of ["not-observed","unchanged-reported","changed-reported"]){
      const r=diagnose({...report(),lifecycle:{progress:"mutation-started",fence:"loss-observed",transport,effectReadback}});
      assert.equal(r.status,"INCONCLUSIVE");assert.equal(r.effect,"UNVERIFIED");assert.equal(r.requiredAction,"PREVENT_OR_ABORT_AND_INDEPENDENT_READBACK");
      assert.equal(r.executable,false);has(r,"FENCE_LOSS_REPORTED");
    }
  }
  for(const progress of ["mutation-started","commit-boundary-unresolved","unknown"]){
    const r=diagnose({...report(),lifecycle:{progress,fence:"none-observed",transport:"uncertain",effectReadback:"not-observed"}});
    assert.equal(r.status,"INCONCLUSIVE");has(r,"EFFECT_UNVERIFIED");
  }
  // A contradictory before-J_A claim cannot hide possible effect.
  const inconsistent=diagnose({...report(),lifecycle:{...lifecycle,transport:"commit-reported"}});
  assert.equal(inconsistent.status,"INCONCLUSIVE");
});
