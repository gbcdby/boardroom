"""Detached ordinal-2 transition contract (R1 ordinal + R2 proof identity).

This module has no ledger write, database call, executable SQL, or positive
live-proof issuer. A Plan is a proposed transition in pure checks, never an
installed receipt, verified native capability or a durable f4Extension cursor.
Actual admission requires a separate independently qualified held native
controller; serialized evidence here can never supply that authority.
"""
from dataclasses import dataclass
import hashlib
import json
import re

import fresh_pg_config_extension_source as source
import fresh_pg_config_catalog_qualification as qualification

CONTRACT = "FreshPgConfigExtensionPlan/r1"
BINDING = "FreshPgConfigExtensionBinding/r1"
RECEIPT = "FreshConfigSchemaExtensionReceipt/r1"
MAX_ATTEMPTS = 2
MAX_PLAN_BYTES = 128 * 1024
NATIVE_FIELDS = frozenset(("systemIdentifier","database","databaseOid","databaseOwner",
    "currentUser","sessionUser","serverVersionNum","dataDirectory","listenAddresses",
    "socket","fsync","address","port","encoding","replicationRole"))
BIND_FIELDS = frozenset(("contract","installationId","requestId","allocationGeneration",
    "f3Digest","provenanceRef","targetRefDigest","rootReceiptRef","locatorDigest",
    "predecessorCommonManifestDigest","predecessorFreshManifestDigest","ordinal1Row",
    "predecessorCatalogSha256","extensionManifestSha256","extensionSqlSha256",
    "nativeTargetDigest","nativeExpected","qualificationManifestSha256","priorAttributeVersionsRef","oldAttributeProjectionRef"))

def require(ok):
    if not ok: raise ValueError("fresh_config_extension_plan_blocked")

def canonical(value):
    return json.dumps(value,sort_keys=True,separators=(",",":"),ensure_ascii=False,allow_nan=False).encode()

def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()

def copy(value):
    return json.loads(canonical(value))

def is_digest(value):
    return type(value) is str and re.fullmatch(r"[0-9a-f]{64}",value) is not None

def ref(value, contract):
    require(type(value) is dict and set(value) == {"contract","sha256","bytes"} and
            value["contract"] == contract and is_digest(value["sha256"]) and
            type(value["bytes"]) is int and 1<=value["bytes"]<=262144)

def ordinal_row(value, n):
    require(type(value) is dict and set(value)=={"version","name","sql_sha256","applied_at"} and
            type(value["version"]) is int and value["version"]==n and
            type(value["applied_at"]) is str and 0<len(value["applied_at"])<128)
    if n==1:
        require(value["name"]=="fresh_installation_foundation" and
                value["sql_sha256"]=="d802d55617881c29670bea865f5db8980ba4a6824b613031fda395671faf9897")
    else:
        require(n==2 and value["name"]==source.NAME and value["sql_sha256"]==source.SQL_SHA256)

def validate_binding(binding):
    require(type(binding) is dict and set(binding)==BIND_FIELDS and binding["contract"]==BINDING)
    require(type(binding["installationId"]) is str and re.fullmatch(r"[0-9a-f]{32}",binding["installationId"]) is not None
            and type(binding["requestId"]) is str and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}",binding["requestId"]) is not None
            and type(binding["allocationGeneration"]) is int and binding["allocationGeneration"]>0)
    for field in ("f3Digest","targetRefDigest","locatorDigest","predecessorCommonManifestDigest",
                  "predecessorFreshManifestDigest","predecessorCatalogSha256","nativeTargetDigest"):
        require(is_digest(binding[field]))
    require(binding["targetRefDigest"]==binding["nativeTargetDigest"])
    manifest=json.loads(qualification.load_reviewed_expectation().manifest_bytes)
    require(binding["extensionManifestSha256"]==source.MANIFEST_SHA256 and
            binding["extensionSqlSha256"]==source.SQL_SHA256 and
            binding["qualificationManifestSha256"]==qualification.MANIFEST_SHA256 and
            binding["predecessorCatalogSha256"]==manifest["expected"]["prior"]["sha256"])
    prior=qualification.validate_attribute_ref(binding["priorAttributeVersionsRef"],"prior")
    require(qualification.validate_attribute_ref(binding["oldAttributeProjectionRef"],"prior")==prior)
    ref(binding["provenanceRef"],"FreshInstallProvenanceRef/r1")
    ref(binding["rootReceiptRef"],"FreshRootReceiptRef/r1")
    ordinal_row(binding["ordinal1Row"],1)
    expected=binding["nativeExpected"]
    require(type(expected) is dict and set(expected)==NATIVE_FIELDS and
            type(expected["serverVersionNum"]) is int and expected["serverVersionNum"]==160016 and expected["encoding"]=="UTF8" and
            expected["replicationRole"]=="origin" and expected["database"]=="boardroom_fresh" and
            expected["currentUser"]==expected["sessionUser"]==expected["databaseOwner"]=="br_test_owner" and
            expected["address"]=="127.0.0.1" and type(expected["port"]) is int and 32768<=expected["port"]<=60999 and
            expected["socket"]=="" and expected["listenAddresses"]=="127.0.0.1" and expected["fsync"]=="on")
    require(type(expected["systemIdentifier"]) is str and re.fullmatch(r"[1-9][0-9]{0,19}",expected["systemIdentifier"]) is not None)
    require(type(expected["dataDirectory"]) is str and expected["dataDirectory"].startswith("/") and len(expected["dataDirectory"])<4096)
    require(type(expected["databaseOid"]) is int or (type(expected["databaseOid"]) is str and expected["databaseOid"].isdigit()))
    require(0<int(expected["databaseOid"])<2**32)
    return copy(binding)

def binding_from_f3_values(state, ordinal1, prior_observation):
    """Detached exact serialized F3 binding check, not native live admission."""
    import fresh_pg_activation as a
    import fresh_pg_allocator as f
    require(type(state) is dict and state["state"]=="complete" and state["pending"] is None
            and "f4Extension" not in state)
    c=state["f3"]; base=a._binding(state)
    require(type(c) is dict and c["contract"]==a.CONTRACT and
            c["binding"]==base and c["bindingDigest"]==f.digest(base) and
            c["state"]=="committed" and c["pending"] is None and
            not any(k in c for k in ("cancelFence","cancelFenceDigest","cleanup","locatorPending")))
    committed=a._validate_gate(state,c["committed"])
    require(committed==c["committed"] and committed["state"]=="committed")
    loc=a._locator(state,committed)
    saved=c["locator"]
    require(type(saved) is dict and set(saved)=={"body","sha256","bytes","marker"} and
            saved["body"]==loc and saved["sha256"]==digest(loc) and saved["bytes"]==len(canonical(loc)))
    # Exact detached prior semantic match + per-allocation raw sidecar ref.
    # A live caller must independently prove this observation on its held
    # native target; this helper alone does not issue that proof.
    checked=qualification.compare_catalog(prior_observation,"prior")
    prior_ref=qualification.attribute_versions_ref(prior_observation,"prior")
    native=state["reservation"]["facts"]["pg"]["native"]
    expected={key:native[key] for key in NATIVE_FIELDS if key not in ("encoding","replicationRole")}
    expected.update(encoding="UTF8",replicationRole="origin")
    return validate_binding({"contract":BINDING,"installationId":base["installationId"],
        "requestId":base["requestId"],"allocationGeneration":base["allocationGeneration"],
        "f3Digest":digest(c),"provenanceRef":loc["provenanceRef"],"targetRefDigest":base["targetRefDigest"],
        "rootReceiptRef":loc["rootReceiptRef"],"locatorDigest":saved["sha256"],
        "predecessorCommonManifestDigest":base["commonManifestDigest"],
        "predecessorFreshManifestDigest":base["freshManifestDigest"],"ordinal1Row":ordinal1,
        "predecessorCatalogSha256":checked.semantic_sha256,"extensionManifestSha256":source.MANIFEST_SHA256,
        "qualificationManifestSha256":qualification.MANIFEST_SHA256,
        "priorAttributeVersionsRef":prior_ref,"oldAttributeProjectionRef":prior_ref,
        "extensionSqlSha256":source.SQL_SHA256,"nativeTargetDigest":state["f2"]["nativeTargetDigest"],
        "nativeExpected":expected})

def backend(identity,binding):
    require(type(identity) is dict and set(identity)==NATIVE_FIELDS|{"pid","backendStart"})
    require(type(identity["pid"]) is int and 0<identity["pid"]<2**31 and
            type(identity["backendStart"]) is str and 0<len(identity["backendStart"])<128)
    require(canonical({k:identity[k] for k in NATIVE_FIELDS})==canonical(binding["nativeExpected"]))
    return copy(identity)

@dataclass(frozen=True)
class DetachedPlan:
    raw: bytes

def _plan(value):
    raw=canonical(value)
    require(len(raw)<=MAX_PLAN_BYTES)
    return DetachedPlan(raw)

def initial(binding):
    b=validate_binding(binding)
    return _plan({"contract":CONTRACT,"detachedOnly":True,"binding":b,"bindingDigest":digest(b),
                  "status":"initial","attempt":0,"history":[],"backend":None,"expected":None,"readback":None})

def _load(plan):
    require(type(plan) is DetachedPlan and type(plan.raw) is bytes and len(plan.raw)<=MAX_PLAN_BYTES)
    p=json.loads(plan.raw)
    require(canonical(p)==plan.raw and type(p) is dict and set(p)=={
        "contract","detachedOnly","binding","bindingDigest","status","attempt","history","backend","expected","readback"})
    validate_binding(p["binding"])
    require(p["contract"]==CONTRACT and p["detachedOnly"] is True and p["bindingDigest"]==digest(p["binding"]) and
            type(p["attempt"]) is int and 0<=p["attempt"]<=MAX_ATTEMPTS and type(p["history"]) is list and len(p["history"])<=12)
    # Reconstruct transitions from the complete immutable history, not cached
    # stage fields. Stage-specific payloads are revalidated when replaying.
    result=initial(p["binding"])
    for event in p["history"]:
        event_plan=json.loads(result.raw)
        require(type(event) is dict and set(event)=={"attempt","stage","payload","previousDigest","digest"})
        body={key:event[key] for key in event if key!="digest"}
        require(event["digest"]==digest(body) and event["previousDigest"]==
                (event_plan["history"][-1]["digest"] if event_plan["history"] else None))
        result=_apply(event_plan,event["stage"],event["attempt"],event["payload"])
        require(json.loads(result.raw)["history"][-1]==event)
    require(result.raw==plan.raw)
    return p

def _event(p,stage,payload,attempt):
    body={"attempt":attempt,"stage":stage,"payload":copy(payload),
          "previousDigest":p["history"][-1]["digest"] if p["history"] else None}
    p["history"].append({**body,"digest":digest(body)})
    return _plan(p)

def _expected(value,p):
    b=p["binding"]
    require(type(value) is dict and set(value)=={"ordinal2Row","catalogSha256","initialProjectionSha256",
        "qualificationManifestSha256","evolvedAttributeVersionsRef","oldAttributeProjectionRef"})
    ordinal_row(value["ordinal2Row"],2)
    manifest=json.loads(qualification.load_reviewed_expectation().manifest_bytes)
    require(value["catalogSha256"]==manifest["expected"]["evolved"]["sha256"] and
            value["initialProjectionSha256"]==b["predecessorCatalogSha256"] and
            value["qualificationManifestSha256"]==b["qualificationManifestSha256"])
    qualification.validate_attribute_ref(value["evolvedAttributeVersionsRef"],"evolved")
    require(qualification.validate_attribute_ref(value["oldAttributeProjectionRef"],"prior")==b["priorAttributeVersionsRef"])
    return copy(value)

def _used_backends(p):
    used=[]
    for event in p["history"]:
        if event["stage"]=="started":
            used.append(event["payload"])
        elif event["stage"]=="readback":
            used.append(event["payload"]["observer"])
    return {(identity["pid"],identity["backendStart"]) for identity in used}

def _readback(p,readback):
    b=p["binding"]; old=p["backend"]
    require(type(old) is dict and type(readback) is dict and set(readback)=={
        "attempt","bindingDigest","oldBackend","observer","oldActivity","f3Digest","nativeTargetDigest",
        "ordinalRows","catalogSha256","initialProjectionSha256","qualificationManifestSha256",
        "attributeVersionsRef","oldAttributeProjectionRef"})
    require(type(readback["attempt"]) is int and readback["attempt"]==p["attempt"] and
            readback["bindingDigest"]==p["bindingDigest"] and
            canonical(backend(readback["oldBackend"],b))==canonical(old) and
            readback["f3Digest"]==b["f3Digest"] and readback["nativeTargetDigest"]==b["nativeTargetDigest"])
    observer=backend(readback["observer"],b)
    require(observer["pid"]!=old["pid"] and observer["backendStart"]!=old["backendStart"] and
            (observer["pid"],observer["backendStart"]) not in _used_backends(p))
    rows=readback["oldActivity"]
    require(type(rows) is list and len(rows)<=1 and all(type(x) is dict and set(x)=={"pid","backend_start"} and
            type(x["pid"]) is int and x["pid"]==old["pid"] and type(x["backend_start"]) is str and
            0<len(x["backend_start"])<128 and x["backend_start"]!=old["backendStart"] for x in rows))
    require(readback["initialProjectionSha256"]==b["predecessorCatalogSha256"] and
            readback["qualificationManifestSha256"]==b["qualificationManifestSha256"] and
            qualification.validate_attribute_ref(readback["oldAttributeProjectionRef"],"prior")==b["priorAttributeVersionsRef"])
    observed=readback["ordinalRows"]
    require(type(observed) is list and len(observed) in (1,2))
    for n,row in enumerate(observed,1):ordinal_row(row,n)
    if canonical(observed)==canonical([b["ordinal1Row"]]) and readback["catalogSha256"]==b["predecessorCatalogSha256"]:
        require(qualification.validate_attribute_ref(readback["attributeVersionsRef"],"prior")==b["priorAttributeVersionsRef"])
        return "prior-candidate"
    expected=p["expected"]
    require(type(expected) is dict and canonical(observed)==canonical([b["ordinal1Row"],expected["ordinal2Row"]]) and
            readback["catalogSha256"]==expected["catalogSha256"] and
            qualification.validate_attribute_ref(readback["attributeVersionsRef"],"evolved")==expected["evolvedAttributeVersionsRef"])
    return "verified-candidate"

def _apply(p,stage,attempt,payload):
    status=p["status"]
    require(type(attempt) is int)
    if stage=="reserved":
        require(status in {"initial","prior-candidate"} and attempt==p["attempt"]+1 and attempt<=MAX_ATTEMPTS and payload is None)
        p.update(status="reserved",attempt=attempt,backend=None,expected=None,readback=None)
    elif stage=="started":
        require(status=="reserved" and attempt==p["attempt"])
        identity=backend(payload,p["binding"])
        require((identity["pid"],identity["backendStart"]) not in _used_backends(p))
        p.update(status="started",backend=identity)
    elif stage=="commit-pending":
        require(status=="started" and attempt==p["attempt"])
        p.update(status="commit-pending",expected=_expected(payload,p))
    elif stage=="unknown":
        require(status in {"reserved","started","commit-pending"} and attempt==p["attempt"] and payload is None)
        p["status"]="unknown"
    elif stage=="readback":
        require(status=="unknown" and attempt==p["attempt"])
        p.update(status=_readback(p,payload),readback=copy(payload))
    else:
        require(False)
    return _event(p,stage,payload,attempt)

def reserve(plan):
    p=_load(plan)
    return _apply(p,"reserved",p["attempt"]+1,None)

def record_started(plan,attempt,identity):
    return _apply(_load(plan),"started",attempt,identity)

def expect_commit(plan,attempt,expected):
    return _apply(_load(plan),"commit-pending",attempt,expected)

def mark_unknown(plan,attempt):
    return _apply(_load(plan),"unknown",attempt,None)

def classify_readback(plan,attempt,detached):
    """Exact detached classification only. Cannot prove old backend ended."""
    return _apply(_load(plan),"readback",attempt,detached)

def candidate_receipt(plan):
    """Candidate value for later native review; no verified live receipt issued."""
    p=_load(plan); require(p["status"]=="verified-candidate")
    b=p["binding"]; expected=p["expected"]
    return {"contract":RECEIPT,"installationId":b["installationId"],"requestId":b["requestId"],
        "allocationGeneration":b["allocationGeneration"],"provenanceRef":copy(b["provenanceRef"]),
        "targetRefDigest":b["targetRefDigest"],"rootReceiptRef":copy(b["rootReceiptRef"]),
        "locatorDigest":b["locatorDigest"],"predecessorCommonManifestDigest":b["predecessorCommonManifestDigest"],
        "predecessorFreshManifestDigest":b["predecessorFreshManifestDigest"],"ordinal1Row":copy(b["ordinal1Row"]),
        "extensionManifestSha256":source.MANIFEST_SHA256,"extensionSqlSha256":source.SQL_SHA256,
        "ordinal2Row":copy(expected["ordinal2Row"]),"evolvedCatalogSha256":expected["catalogSha256"],
        "nativeTargetDigest":b["nativeTargetDigest"],
        "bindingDigest":p["bindingDigest"],"attempt":p["attempt"],
        "predecessorCatalogSha256":b["predecessorCatalogSha256"],
        "initialProjectionSha256":expected["initialProjectionSha256"],
        "qualificationManifestSha256":b["qualificationManifestSha256"],
        "priorAttributeVersionsRef":copy(b["priorAttributeVersionsRef"]),
        "oldAttributeProjectionRef":copy(expected["oldAttributeProjectionRef"]),
        "evolvedAttributeVersionsRef":copy(expected["evolvedAttributeVersionsRef"]),
        "readbackRef":{"contract":"FreshConfigSchemaExtensionReadbackRef/r1",
            "sha256":digest(p["readback"]),"bytes":len(canonical(p["readback"]))}}

def require_live_native_extension_proof(_plan):
    """Explicitly blocked: reviewed semantic expectation is not a live native issuer."""
    raise ValueError("fresh_config_native_extension_unqualified")
