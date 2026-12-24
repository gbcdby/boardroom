"""Frozen dual-fixture semantic catalog expectation, detached verification only.

Exact native e/f evidence anchors the independently observed PG16.16 semantic
catalog and additive ordinal2 delta. Static SQL/source manifest is unchanged.
This module cannot open a DB, issue a live witness, or select authority.
Per-allocation raw attribute-version refs are NEVER taken from the fixture
archive; they must be obtained from the actual held native observation.
"""
from dataclasses import dataclass
import collections
import hashlib
import json
from pathlib import Path
import re

import fresh_pg_config_extension_catalog as catalog
import fresh_pg_config_extension_source as source

CONTRACT = "FreshConfigCatalogQualification/r1"
MANIFEST_SHA256 = "ebdd3653b3c748468f8a1fc0deade1b2dd2b3319ad62b8043e84fed9d8e1f37a"
ATTRIBUTE_REF = "FreshConfigAttributeVersionsRef/r1"

def require(ok):
    if not ok:
        raise ValueError("fresh_config_catalog_qualification_mismatch")

def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def digest_ok(value):
    return type(value) is str and re.fullmatch(r"[0-9a-f]{64}",value) is not None

def positive(value,limit):
    return type(value) is int and 1<=value<=limit

@dataclass(frozen=True)
class ReviewedExpectation:
    manifest_bytes: bytes
    sha256: str

@dataclass(frozen=True)
class DetachedCatalogMatch:
    qualification_manifest_sha256: str
    phase: str
    semantic_sha256: str
    semantic_bytes: int
    initial_projection_sha256: str
    native_qualified: bool = False

def _verify_manifest(raw, exact_catalog_source_bytes, exact_queries, static_source):
    require(type(raw) is bytes and sha(raw)==MANIFEST_SHA256)
    value=json.loads(raw)
    require(catalog.canonical(value)==raw and type(value) is dict and set(value)=={
        "contract","profile","serverVersionNum","actualCompositeTypeMismatch","sourceBase","observationSourceTree",
        "catalogSourceSha256","queriesSha256","staticSourceManifestSha256","extensionSqlSha256",
        "actualEvidence","expected","addedMultiset","addedMultisetSha256","actualDeltaSha256","removedCounts","liveProofIssued"})
    require(value["contract"]==CONTRACT and value["profile"]=="native-linux-amd64-pg16.16-test-r1" and
            type(value["serverVersionNum"]) is int and value["serverVersionNum"]==160016 and
            value["actualCompositeTypeMismatch"]=="error" and value["liveProofIssued"] is False)
    require(type(exact_catalog_source_bytes) is bytes and sha(exact_catalog_source_bytes)==value["catalogSourceSha256"] and
            sha(catalog.canonical(exact_queries))==value["queriesSha256"] and
            type(static_source) is source.ExtensionSource and static_source.manifest_sha256==value["staticSourceManifestSha256"]==source.MANIFEST_SHA256 and
            static_source.sql_sha256==value["extensionSqlSha256"]==source.SQL_SHA256)
    groups=set(catalog.QUERIES)
    evidence=value["actualEvidence"]
    require(type(evidence) is list and len(evidence)==2 and [x["fixture"] for x in evidence]==["e","f"] and
            len({x["archiveSha256"] for x in evidence})==2)
    expected=value["expected"]
    require(type(expected) is dict and set(expected)=={"prior","evolved"})
    for phase,e in expected.items():
        require(type(e) is dict and set(e)=={"sha256","bytes","counts","attributeColumns"} and
                digest_ok(e["sha256"]) and positive(e["bytes"],catalog.MAX_BYTES) and
                type(e["counts"]) is dict and set(e["counts"])==groups and
                all(type(v) is int and 0<=v<=catalog.MAX_ROWS for v in e["counts"].values()) and
                sum(e["counts"].values())<=catalog.MAX_ROWS and
                type(e["attributeColumns"]) is int and e["attributeColumns"]==e["counts"]["columns"])
    require(expected["prior"]["sha256"]!=expected["evolved"]["sha256"] and
            expected["prior"]["attributeColumns"]==1247 and expected["evolved"]["attributeColumns"]==1274)
    for fixture in evidence:
        require(type(fixture) is dict and set(fixture)=={"fixture","archiveSha256","actualCompositeTypeMismatch","cleanup","phases"} and
                digest_ok(fixture["archiveSha256"]) and fixture["actualCompositeTypeMismatch"]=="error" and
                fixture["cleanup"]=="verified-shutdown" and type(fixture["phases"]) is dict and
                set(fixture["phases"])=={"prior","evolved-in-tx","evolved-readback"})
        for phase,p in fixture["phases"].items():
            require(type(p) is dict and set(p)=={"rawSha256","normalizedSha256","attributeVersionsSha256","contextSha256"} and
                    all(digest_ok(v) for v in p.values()) and
                    p["normalizedSha256"]==expected["prior" if phase=="prior" else "evolved"]["sha256"])
        require(fixture["phases"]["evolved-in-tx"]["attributeVersionsSha256"]==fixture["phases"]["evolved-readback"]["attributeVersionsSha256"])
    # The fixture raw sidecar hashes are provenance only, and must differ
    # between independent allocations. Never compare them to a live install.
    for phase in evidence[0]["phases"]:
        require(evidence[0]["phases"][phase]["attributeVersionsSha256"]!=evidence[1]["phases"][phase]["attributeVersionsSha256"])
    added=value["addedMultiset"]
    require(type(added) is dict and set(added)==groups and sha(catalog.canonical(added))==value["addedMultisetSha256"] and
            digest_ok(value["actualDeltaSha256"]) and type(value["removedCounts"]) is dict and
            set(value["removedCounts"])==groups and all(type(n) is int and n==0 for n in value["removedCounts"].values()))
    for group,rows in added.items():
        require(type(rows) is list and len(rows)<=catalog.MAX_ROWS)
        seen=set();count=0
        for item in rows:
            require(type(item) is dict and set(item)=={"row","count"} and type(item["row"]) is dict and positive(item["count"],catalog.MAX_ROWS))
            canonical=catalog.canonical(item["row"])
            require(canonical not in seen)
            seen.add(canonical);count+=item["count"]
        require(count==expected["evolved"]["counts"][group]-expected["prior"]["counts"][group])
    require(sum(x["count"] for rows in added.values() for x in rows)==327)
    return ReviewedExpectation(raw,MANIFEST_SHA256)

def load_reviewed_expectation():
    here=Path(__file__).resolve().parent
    raw=(here/"fresh_pg_config_catalog_qualification_manifest.json").read_bytes()
    return _verify_manifest(raw,(here/"fresh_pg_config_extension_catalog.py").read_bytes(),
        catalog.QUERIES,source.load_extension_source())

def _checked_observation(observation):
    require(type(observation) is catalog.DetachedCatalogObservation and observation.native_qualified is False and
            type(observation.raw_bytes) is bytes and len(observation.raw_bytes)<=catalog.MAX_BYTES)
    # Detached row/sidecar may be caller-constructed. Verify exact raw
    # source projection again before allowing semantic comparison.
    checked=catalog.observe_detached(json.loads(observation.raw_bytes))
    require(checked==observation)
    return checked

def _check_phase(raw,phase,manifest):
    require(type(phase) is str and phase in {"prior","evolved"} and type(raw) is bytes)
    expected=manifest["expected"][phase]
    require(len(raw)==expected["bytes"] and sha(raw)==expected["sha256"])
    value=json.loads(raw)
    require(catalog.canonical(value)==raw and set(value)==set(catalog.QUERIES) and
            {k:len(v) for k,v in value.items()}==expected["counts"])
    return value

def _reconstruct_prior(evolved, manifest):
    out={}
    for group,rows in evolved.items():
        bag=collections.Counter(map(catalog.canonical,rows))
        for item in manifest["addedMultiset"][group]:
            row=catalog.canonical(item["row"]);n=item["count"]
            require(bag[row]>=n)
            bag[row]-=n
        out[group]=[json.loads(row) for row,n in sorted(bag.items()) for _ in range(n)]
    raw=catalog.canonical(out)
    _check_phase(raw,"prior",manifest)
    return raw

def compare_catalog(observation,phase):
    """Exact detached semantic match; expressly NOT a live proof/issuer."""
    manifest=json.loads(load_reviewed_expectation().manifest_bytes)
    obs=_checked_observation(observation)
    value=_check_phase(obs.normalized_bytes,phase,manifest)
    projected=(obs.normalized_bytes if phase=="prior" else _reconstruct_prior(value,manifest))
    return DetachedCatalogMatch(MANIFEST_SHA256,phase,obs.sha256,len(obs.normalized_bytes),sha(projected))

def validate_attribute_ref(ref,phase):
    """Strict value shape for a per-allocation ref; does not prove origin."""
    manifest=json.loads(load_reviewed_expectation().manifest_bytes)
    require(type(phase) is str and phase in {"prior","evolved"} and type(ref) is dict and set(ref)=={
        "contract","qualificationManifestSha256","phase","sha256","bytes","columns"} and
        ref["contract"]==ATTRIBUTE_REF and ref["qualificationManifestSha256"]==MANIFEST_SHA256 and ref["phase"]==phase and
        digest_ok(ref["sha256"]) and positive(ref["bytes"],catalog.MAX_BYTES) and
        type(ref["columns"]) is int and ref["columns"]==manifest["expected"][phase]["attributeColumns"])
    return json.loads(catalog.canonical(ref))

def _ref_from_bytes(raw,phase,manifest):
    value=json.loads(raw)
    require(type(value) is list and len(value)==manifest["expected"][phase]["attributeColumns"] and
            catalog.canonical(value)==raw and len(raw)<=catalog.MAX_BYTES)
    return {"contract":ATTRIBUTE_REF,"qualificationManifestSha256":MANIFEST_SHA256,"phase":phase,
            "sha256":sha(raw),"bytes":len(raw),"columns":len(value)}

def attribute_versions_ref(observation,phase):
    """Return a detached candidate ref from exact checked full observation."""
    compare_catalog(observation,phase)
    manifest=json.loads(load_reviewed_expectation().manifest_bytes)
    return _ref_from_bytes(observation.attribute_versions_bytes,phase,manifest)

def verify_evolved_raw_lineage(observation,prior_ref,evolved_ref):
    """Recompute exact old physical sidecar projection from observed evolved.

    Compare both immutable per-allocation refs, not fixture raw refs or a
    caller-supplied expected map. Native origin/held target proof remains
    exclusively the future evolved controller's obligation.
    """
    prior_ref=validate_attribute_ref(prior_ref,"prior")
    evolved_ref=validate_attribute_ref(evolved_ref,"evolved")
    compare_catalog(observation,"evolved")
    manifest=json.loads(load_reviewed_expectation().manifest_bytes)
    raw=observation.attribute_versions_bytes
    require(_ref_from_bytes(raw,"evolved",manifest)==evolved_ref)
    side=json.loads(raw)
    added={}
    for item in manifest["addedMultiset"]["columns"]:
        row=item["row"]
        require(item["count"]==1)
        key=(row["schema"],row["relation"],row["attnum"])
        require(key not in added)
        added[key]=row["attname"]
    seen=set();old=[];new={}
    for row in side:
        key=(row["schema"],row["relation"],row["attnum"])
        require(key not in seen)
        seen.add(key)
        if key in added:
            require(row["attname"]==added[key])
            new[key]=row
        else:
            old.append(row)
    require(set(new)==set(added) and len(new)==27)
    old_bytes=catalog.canonical(sorted(old,key=catalog.canonical))
    require(_ref_from_bytes(old_bytes,"prior",manifest)==prior_ref)
    receipt=("boardroom_fresh","config_mutation_receipts")
    old_receipt=[row for row in old if (row["schema"],row["relation"])==receipt]
    require(len(old_receipt)==14 and {r["attnum"] for r in old_receipt}==set(range(1,15)))
    last=max(old_receipt,key=lambda row:row["attnum"])
    require(last["pgAttver"] is not None)
    prev=int(last["pgAttver"].split("=",1)[1]);physical=last["relationOid"]
    for key,row in sorted(new.items()):
        if key[:2]==receipt:
            require(row["relkind"]=="r" and row["relationOid"]==physical and row["pgAttver"] is not None)
            current=int(row["pgAttver"].split("=",1)[1]);require(current>prev);prev=current
        else:
            require(row["relkind"]=="i" and row["pgAttver"] is None)
    return {"qualificationManifestSha256":MANIFEST_SHA256,"oldAttributeProjectionRef":prior_ref,
            "evolvedAttributeVersionsRef":evolved_ref,"nativeQualified":False}
