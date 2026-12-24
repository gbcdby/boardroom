"""Pure R1 ordinal / R2 native-proof-identity transition controls."""
import copy
import json
from pathlib import Path
import sys
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_config_extension_plan as p
import fresh_pg_config_extension_source as s
import fresh_pg_config_catalog_qualification as qual


EXPECTED=json.loads(qual.load_reviewed_expectation().manifest_bytes)["expected"]

def attribute_ref(phase):
    return {"contract":qual.ATTRIBUTE_REF,"qualificationManifestSha256":qual.MANIFEST_SHA256,"phase":phase,
            "sha256":("a" if phase=="prior" else "b")*64,
            "bytes":206347 if phase=="prior" else 210528,"columns":EXPECTED[phase]["attributeColumns"]}

def binding():
    return {"contract":p.BINDING,"installationId":"a"*32,"requestId":"pure","allocationGeneration":1,
        "f3Digest":"1"*64,"provenanceRef":{"contract":"FreshInstallProvenanceRef/r1","sha256":"2"*64,"bytes":123},
        "targetRefDigest":"3"*64,"rootReceiptRef":{"contract":"FreshRootReceiptRef/r1","sha256":"4"*64,"bytes":234},
        "locatorDigest":"5"*64,"predecessorCommonManifestDigest":"6"*64,"predecessorFreshManifestDigest":"7"*64,
        "ordinal1Row":{"version":1,"name":"fresh_installation_foundation","sql_sha256":"d802d55617881c29670bea865f5db8980ba4a6824b613031fda395671faf9897","applied_at":"2026-12-24 06:00:00+00"},
        "predecessorCatalogSha256":EXPECTED["prior"]["sha256"],"extensionManifestSha256":s.MANIFEST_SHA256,
        "qualificationManifestSha256":qual.MANIFEST_SHA256,"priorAttributeVersionsRef":attribute_ref("prior"),
        "oldAttributeProjectionRef":attribute_ref("prior"),"extensionSqlSha256":s.SQL_SHA256,
        "nativeTargetDigest":"3"*64,"nativeExpected":{"systemIdentifier":"12345","database":"boardroom_fresh","databaseOid":16384,
          "databaseOwner":"br_test_owner","currentUser":"br_test_owner","sessionUser":"br_test_owner","serverVersionNum":160016,
          "dataDirectory":"/tmp/owned-synthetic","listenAddresses":"127.0.0.1","socket":"","fsync":"on","address":"127.0.0.1",
          "port":55432,"encoding":"UTF8","replicationRole":"origin"}}

def val(plan):return json.loads(plan.raw)

def backend(n,b):
    return {**b["nativeExpected"],"pid":100+n,"backendStart":"2026-12-24 06:00:0"+str(n)+"+00"}

def expected(b):
    return {"ordinal2Row":{"version":2,"name":s.NAME,"sql_sha256":s.SQL_SHA256,"applied_at":"2026-12-24 06:00:02+00"},
            "catalogSha256":EXPECTED["evolved"]["sha256"],"initialProjectionSha256":b["predecessorCatalogSha256"],
            "qualificationManifestSha256":qual.MANIFEST_SHA256,
            "evolvedAttributeVersionsRef":attribute_ref("evolved"),"oldAttributeProjectionRef":b["priorAttributeVersionsRef"]}

def readback(plan, committed):
    q=val(plan);b=q["binding"];e=q["expected"]
    return {"attempt":q["attempt"],"bindingDigest":q["bindingDigest"],"oldBackend":q["backend"],
            "observer":backend(7+q["attempt"],b),"oldActivity":[],"f3Digest":b["f3Digest"],"nativeTargetDigest":b["nativeTargetDigest"],
            "ordinalRows":[b["ordinal1Row"]]+([e["ordinal2Row"]] if committed else []),
            "catalogSha256":e["catalogSha256"] if committed else b["predecessorCatalogSha256"],
            "initialProjectionSha256":b["predecessorCatalogSha256"],
            "qualificationManifestSha256":b["qualificationManifestSha256"],
            "attributeVersionsRef":e["evolvedAttributeVersionsRef"] if committed else b["priorAttributeVersionsRef"],
            "oldAttributeProjectionRef":b["priorAttributeVersionsRef"]}

def pending():
    b=binding();plan=p.reserve(p.initial(b));plan=p.record_started(plan,1,backend(1,b))
    return p.expect_commit(plan,1,expected(b))


class PlanTests(unittest.TestCase):
    def test_atomic_expected_then_unknown_then_candidate_only(self):
        plan=pending()
        with self.assertRaises(ValueError):p.candidate_receipt(plan)
        q=p.mark_unknown(plan,1)
        with self.assertRaises(ValueError):p.reserve(q)
        proof=readback(q,True)
        resolved=p.classify_readback(q,1,proof)
        self.assertEqual(val(resolved)["status"],"verified-candidate")
        receipt=p.candidate_receipt(resolved)
        self.assertEqual(receipt["ordinal1Row"],binding()["ordinal1Row"])
        self.assertEqual(receipt["ordinal2Row"],expected(binding())["ordinal2Row"])
        self.assertEqual(receipt["contract"],p.RECEIPT)
        self.assertEqual(receipt["predecessorCatalogSha256"],binding()["predecessorCatalogSha256"])
        self.assertEqual(receipt["initialProjectionSha256"],expected(binding())["initialProjectionSha256"])
        self.assertEqual(receipt["readbackRef"]["sha256"],p.digest(proof))
        self.assertEqual(receipt["qualificationManifestSha256"],qual.MANIFEST_SHA256)
        self.assertEqual(receipt["priorAttributeVersionsRef"],attribute_ref("prior"))
        self.assertEqual(receipt["oldAttributeProjectionRef"],attribute_ref("prior"))
        self.assertEqual(receipt["evolvedAttributeVersionsRef"],attribute_ref("evolved"))
        self.assertTrue(val(resolved)["detachedOnly"])
        with self.assertRaisesRegex(ValueError,"fresh_config_native_extension_unqualified"):
            p.require_live_native_extension_proof(resolved)
        with self.assertRaises(ValueError):p.reserve(resolved)

    def test_prior_only_explicit_second_attempt_and_history(self):
        q=p.mark_unknown(pending(),1)
        prior=p.classify_readback(q,1,readback(q,False))
        self.assertEqual(val(prior)["status"],"prior-candidate")
        r=p.reserve(prior)
        self.assertEqual(val(r)["attempt"],2)
        self.assertEqual(val(r)["history"][:-1],val(prior)["history"])
        self.assertIsNone(val(r)["backend"])
        r=p.record_started(r,2,backend(2,binding()))
        r=p.expect_commit(r,2,expected(binding()))
        r=p.mark_unknown(r,2)
        with self.assertRaises(ValueError):p.classify_readback(r,2,readback(q,False))
        r=p.classify_readback(r,2,readback(r,True))
        self.assertEqual(val(r)["status"],"verified-candidate")

    def test_stale_prior_native_backend_and_observer_deny(self):
        q=p.mark_unknown(pending(),1)
        prior=p.classify_readback(q,1,readback(q,False))
        next_attempt=p.reserve(prior)
        for identity in (val(q)["backend"],readback(q,False)["observer"]):
            with self.assertRaises(ValueError):p.record_started(next_attempt,2,identity)
        # A reused numeric PID is not the same backend if start differs.
        recycled=backend(1,binding());recycled["backendStart"]="new-backend-start"
        started=p.record_started(next_attempt,2,recycled)
        q2=p.mark_unknown(p.expect_commit(started,2,expected(binding())),2)
        proof=readback(q2,True);proof["observer"]=readback(q,False)["observer"]
        with self.assertRaises(ValueError):p.classify_readback(q2,2,proof)
        # Prior observation cannot be relabeled as a new attempt.
        proof=readback(q,False);proof["attempt"]=2
        with self.assertRaises(ValueError):p.classify_readback(q2,2,proof)

    def test_wrong_proof_identity_partial_ref_or_live_old_reject(self):
        q=p.mark_unknown(pending(),1);old=q.raw
        for label,mutate in [
            ("attempt",lambda r:r.update(attempt=0)),
            ("oldPid",lambda r:r["oldBackend"].update(pid=177)),
            ("oldStart",lambda r:r["oldBackend"].update(backendStart="other")),
            ("system",lambda r:r["oldBackend"].update(systemIdentifier="999")),
            ("target",lambda r:r["observer"].update(databaseOid=999)),
            ("sameBackend",lambda r:r.update(observer=copy.deepcopy(r["oldBackend"]))),
            ("live",lambda r:r.update(oldActivity=[{"pid":r["oldBackend"]["pid"],"backend_start":r["oldBackend"]["backendStart"]}])),
            ("wrongCatalog",lambda r:r.update(catalogSha256="0"*64)),
            ("wrongOrdinal2",lambda r:r["ordinalRows"][1].update(applied_at="other")),
            ("partial",lambda r:r["ordinalRows"].pop()),
            ("initial",lambda r:r.update(initialProjectionSha256="0"*64)),
            ("f3",lambda r:r.update(f3Digest="0"*64)),
            ("targetRef",lambda r:r.update(nativeTargetDigest="0"*64)),
        ]:
            proof=readback(q,True);mutate(proof)
            with self.subTest(label=label),self.assertRaises(ValueError):p.classify_readback(q,1,proof)
            self.assertEqual(q.raw,old)

    def test_ordinal_numeric_types_exact(self):
        q=p.mark_unknown(pending(),1)
        for observed_committed,index,wrong in ((False,0,True),(False,0,1.0),(True,0,True),(True,1,2.0)):
            proof=readback(q,observed_committed);proof["ordinalRows"][index]["version"]=wrong
            with self.subTest(wrong=wrong,index=index),self.assertRaises(ValueError):
                p.classify_readback(q,1,proof)
        for wrong in (True,160016.0):
            b=binding();b["nativeExpected"]["serverVersionNum"]=wrong
            with self.assertRaises(ValueError):p.initial(b)

    def test_fixed_profile_port_and_role(self):
        for port in (5432,32767,61000):
            b=binding();b["nativeExpected"]["port"]=port
            with self.assertRaises(ValueError):p.initial(b)
        b=binding()
        for k in ("currentUser","sessionUser","databaseOwner"):b["nativeExpected"][k]="external_owner"
        with self.assertRaises(ValueError):p.initial(b)

    def test_reserved_unknown_never_retries_or_claims_prior(self):
        r=p.reserve(p.initial(binding()));q=p.mark_unknown(r,1)
        self.assertIsNone(val(q)["backend"])
        with self.assertRaises(ValueError):p.reserve(q)
        with self.assertRaises(ValueError):p.classify_readback(q,1,{"attempt":1})

    def test_started_abort_cannot_claim_unattributed_commit(self):
        b=binding();r=p.record_started(p.reserve(p.initial(b)),1,backend(1,b))
        q=p.mark_unknown(r,1)
        proof=readback(q,False);proof["ordinalRows"].append(expected(b)["ordinal2Row"])
        proof["catalogSha256"]=expected(b)["catalogSha256"]
        with self.assertRaises(ValueError):p.classify_readback(q,1,proof)
        prior=p.classify_readback(q,1,readback(q,False))
        self.assertEqual(val(prior)["status"],"prior-candidate")

    def test_qualified_catalog_and_exact_per_allocation_ref_binding(self):
        for field,wrong in (("qualificationManifestSha256","0"*64),("predecessorCatalogSha256","0"*64),
            ("oldAttributeProjectionRef",{**attribute_ref("prior"),"sha256":"0"*64}),
            ("priorAttributeVersionsRef",{**attribute_ref("prior"),"bytes":True})):
            b=binding();b[field]=wrong
            with self.subTest(field=field),self.assertRaises(ValueError):p.initial(b)
        b=binding();started=p.record_started(p.reserve(p.initial(b)),1,backend(1,b))
        for field,wrong in (("catalogSha256","0"*64),("qualificationManifestSha256","0"*64),
            ("oldAttributeProjectionRef",{**attribute_ref("prior"),"bytes":206348}),
            ("evolvedAttributeVersionsRef",{**attribute_ref("evolved"),"phase":"prior"})):
            e=expected(b);e[field]=wrong
            with self.subTest(field=field),self.assertRaises(ValueError):p.expect_commit(started,1,e)
        current=p.mark_unknown(pending(),1)
        for committed in (False,True):
            proof=readback(current,committed)
            for mode in ("missing","wrong hash","wrong length","old projection","qualification"):
                changed=copy.deepcopy(proof)
                if mode=="missing":changed.pop("attributeVersionsRef")
                elif mode=="wrong hash":changed["attributeVersionsRef"]["sha256"]="0"*64
                elif mode=="wrong length":changed["attributeVersionsRef"]["bytes"]+=1
                elif mode=="old projection":changed["oldAttributeProjectionRef"]["sha256"]="0"*64
                else:changed["qualificationManifestSha256"]="0"*64
                with self.subTest(committed=committed,mode=mode),self.assertRaises(ValueError):
                    p.classify_readback(current,1,changed)
        # Matching synthetic refs remain a detached candidate, never a live issuer.
        resolved=p.classify_readback(current,1,readback(current,True))
        with self.assertRaisesRegex(ValueError,"fresh_config_native_extension_unqualified"):
            p.require_live_native_extension_proof(resolved)

    def test_bound_manifest_history_and_stale_stage(self):
        b=binding();b["extensionManifestSha256"]="0"*64
        with self.assertRaises(ValueError):p.initial(b)
        q=pending();raw=val(q);raw["status"]="verified-candidate"
        with self.assertRaises(ValueError):p.candidate_receipt(p.DetachedPlan(p.canonical(raw)))
        raw=val(q);raw["history"][1]["payload"]["pid"]=44
        with self.assertRaises(ValueError):p.mark_unknown(p.DetachedPlan(p.canonical(raw)),1)
        with self.assertRaises(ValueError):p.mark_unknown(q,0)
        with self.assertRaises(ValueError):p.expect_commit(q,1,expected(binding()))


if __name__=="__main__":unittest.main()
