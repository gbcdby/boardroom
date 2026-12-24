"""Pure F3 value and fail-closed stage controls; no native DB or authority."""
import copy
from pathlib import Path
import sys
import unittest
import tempfile
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_activation as a
import fresh_pg_allocator as f
import fresh_pg_schema as s
from fresh_pg_native_root_test import pure_values
import fresh_pg_native_root as r

T1="2026-12-24T06:00:00.123456Z"
T2="2026-12-24T06:00:01.234567Z"
def fixture():
    state,target,prep,storage=pure_values()
    body,ref=r.root_receipt_value(state,target,prep,storage)
    state["f2"]={"contract":"FreshPgSchemaPreparation/r1","state":"schema-verified","lastCommitted":"fresh-1","pending":None,
        "source":{"roster":s.COMMON_ROSTER_SHA,"export":s.COMMON_EXPORT_SHA,"guards":s.GUARDS_SHA,
                  "foundation":s.load_foundation_source().sql_sha256},"nativeTarget":target,"nativeTargetDigest":f.digest(target),
        "rootPreparation":prep,"storageId":storage,"rootReceipt":body,"rootReceiptRef":ref,
        "rootMarker":{"dev":10,"ino":99,"uid":1000,"gid":1000,"mode":0o600}}
    binding=a._binding(state)
    prepared={**a._sql_binding(binding),"prepared_at":T1,"state":"prepared",**{k:None for k in a.TERMINAL}}
    state["f3"]={"contract":a.CONTRACT,"binding":binding,"bindingDigest":f.digest(binding),"state":"prepared","pending":None,"prepared":prepared}
    return state,prepared

def committed(state,prepared):
    body=a._provenance(state,prepared);ref=a._provenance_ref(body)
    row={**prepared,"state":"committed","owner":"fresh-profile","provenance_contract":"FreshInstallProvenance/r1",
         "provenance_payload":f.canonical(body).decode(),"provenance_bytes":ref["bytes"],"provenance_digest":ref["sha256"],"committed_at":T2}
    return row

class Pure(unittest.TestCase):
    def test_exact_native_gate_values_and_canonical_provenance(self):
        state,prior=fixture()
        self.assertEqual(a._validate_gate(state,prior),prior)
        final=committed(state,prior)
        state["f3"].update(state="committed",committed=final)
        self.assertEqual(a._validate_gate(state,final),final)
        loc=a._locator(state,final)
        self.assertEqual(loc["provenanceRef"]["sha256"],final["provenance_digest"])
        self.assertFalse(any(loc["capabilities"].values()))
        self.assertEqual(loc,a._locator(state,final))
    def test_wrong_binding_and_source_reject(self):
        for key,value in (("rootReceiptDigest","f"*64),("databaseInstanceId","9"*32)):
            st,row=fixture(); row=copy.deepcopy(row)
            row["root_receipt_digest" if key=="rootReceiptDigest" else "database_instance_id"]=value
            with self.assertRaises(f.Blocked):a._validate_gate(st,row)
        for key,value in (("nativeTargetDigest","0"*64),("lastCommitted",25),("pending","root-finalize")):
            st,_=fixture();st["f2"][key]=value
            with self.assertRaises(f.Blocked):a._binding(st)
    def test_committed_exact_body_and_row_reject(self):
        for field,value in (("owner","other"),("provenance_payload","{}"),("provenance_digest","0"*64),
                            ("provenance_bytes",1),("committed_at",None),("cancel_fence_digest","1"*64)):
            st,prior=fixture();row=committed(st,prior);st["f3"].update(state="committed",committed=copy.deepcopy(row))
            row[field]=value
            with self.subTest(field=field),self.assertRaises(f.Blocked):a._validate_gate(st,row)
        st,prior=fixture();row=committed(st,prior);st["f3"].update(state="committed",committed=copy.deepcopy(row))
        row["committed_at"]="2026-12-24T06:00:02.000000Z"
        with self.assertRaises(f.Blocked):a._validate_gate(st,row)
    def test_unattributed_commit_and_pending_exact(self):
        st,prior=fixture();row=committed(st,prior)
        with self.assertRaises(f.Blocked):a._validate_gate(st,row)
        st["f3"].update(state="activation-unknown",pending={"kind":"activate","phase":"started","identity":{"pid":1}})
        with self.assertRaises(f.Blocked):a._validate_gate(st,row)
        st["f3"]["pending"].update(phase="commit-pending",expectedRow=copy.deepcopy(row))
        self.assertEqual(a._validate_gate(st,row),row)
        row["committed_at"]="2026-12-24T06:00:02.000000Z"
        with self.assertRaises(f.Blocked):a._validate_gate(st,row)
    def test_cancelled_native_fence_and_committed_exclusion(self):
        st,prior=fixture();row=committed(st,prior)
        fence={"contract":"FreshCancelFence/r1","bindingDigest":st["f3"]["bindingDigest"],"fenceId":"synthetic-only"}
        st["f3"].update(state="cancel-fenced",pending={"kind":"cancel","phase":"started","identity":{"pid":1}},
                        cancelFence=fence,cancelFenceDigest=f.digest(fence))
        with self.assertRaises(f.Blocked):a._validate_gate(st,row)
        cancelled={**prior,"state":"cancelled","cancel_fence_digest":f.digest(fence),"cancelled_at":T2}
        self.assertEqual(a._validate_gate(st,cancelled),cancelled)
        st["f3"]["pending"].update(phase="commit-pending",expectedRow=copy.deepcopy(cancelled))
        st["f3"]["state"]="cancel-unknown"
        self.assertEqual(a._validate_gate(st,cancelled),cancelled)
        cancelled["cancel_fence_digest"]="0"*64
        with self.assertRaises(f.Blocked):a._validate_gate(st,cancelled)
    def test_native_resolution_never_auto_replays(self):
        class Context:
            def __init__(self,st):self.state=st;self.writes=0
            def persist(self):self.writes+=1
        st,prior=fixture();target=committed(st,prior)
        old={"pid":11};new={"pid":12}
        st["f3"].update(state="activation-unknown",pending={"kind":"activate","phase":"commit-pending","identity":old,"expectedRow":target})
        ctx=Context(st)
        self.assertEqual(a._resolved(ctx,new,target),"observed-committed")
        self.assertEqual(st["f3"]["committed"],target)
        self.assertIsNone(st["f3"]["pending"])
        self.assertFalse(st["f3"]["recovery"]["resumed"])
        self.assertEqual(ctx.writes,1)
        st,prior=fixture();target=committed(st,prior)
        st["f3"].update(state="activation-unknown",pending={"kind":"activate","phase":"commit-pending","identity":old,"expectedRow":target})
        ctx=Context(st)
        self.assertEqual(a._resolved(ctx,new,prior),"observed-prior-prepared")
        self.assertEqual(st["f3"]["state"],"prepared")
        self.assertFalse(st["f3"]["recovery"]["resumed"])
    def test_locator_requires_committed_and_cancel_flag_deny(self):
        st,prior=fixture()
        with self.assertRaises(f.Blocked):a._locator(st,prior)
        for field in ("cancelFence","cancelFenceDigest"):
            st,prior=fixture();st["f3"][field]=None
            with patch.object(a,"_reject_cancelled_local",return_value=None),patch.object(a,"_open_context",return_value=object()):
                with self.assertRaises(f.Blocked):a.activate(None,st,None,None)
    def test_explicit_prepare_resume_prior_empty_only(self):
        class Context:
            def __init__(self,st,row):self.state=st;self.row=row;self.writes=0
            def readback(self):return {"pid":99},self.row
            def persist(self):self.writes+=1
        st,prior=fixture()
        c=st["f3"];c.pop("prepared");c.update(state="prepare-unknown",pending=None)
        ctx=Context(st,None)
        with patch.object(a,"_reject_cancelled_local",return_value=None),patch.object(a,"_open_context",return_value=ctx),patch.object(a,"_prepare_attempt",return_value="explicit") as attempt:
            self.assertEqual(a.resume_prepare(None,st,None,None),"explicit")
            self.assertEqual(c["prepareRetries"][0]["proof"]["result"],"observed-never-sent-empty")
            self.assertEqual(ctx.writes,1);attempt.assert_called_once_with(ctx)
        st,prior=fixture();c=st["f3"];c.pop("prepared");c.update(state="prepare-unknown",pending=None)
        ctx=Context(st,prior)
        with patch.object(a,"_reject_cancelled_local",return_value=None),patch.object(a,"_open_context",return_value=ctx),patch.object(a,"_prepare_attempt") as attempt:
            with self.assertRaises(f.Blocked):a.resume_prepare(None,st,None,None)
            attempt.assert_not_called()
        st,prior=fixture();c=st["f3"];c.pop("prepared");pending={"kind":"prepare","phase":"commit-pending","identity":{"pid":1}}
        c.update(state="prepare-unknown",pending=pending)
        ctx=Context(st,None)
        def proven(x):
            c["recovery"]={"result":"observed-prior-empty","identity":{"pid":2},"pending":copy.deepcopy(pending),"resumed":False}
            return "observed-prior-empty"
        with patch.object(a,"_reject_cancelled_local",return_value=None),patch.object(a,"_open_context",return_value=ctx),patch.object(a,"_reconcile",side_effect=proven),patch.object(a,"_prepare_attempt",return_value="explicit") as attempt:
            self.assertEqual(a.resume_prepare(None,st,None,None),"explicit")
            self.assertEqual(c["prepareRetries"][0]["proof"]["pending"],pending)
            self.assertIsNone(c["pending"])
            attempt.assert_called_once_with(ctx)
        for marker in ("cancelFence","cancelFenceDigest","prepared","committed","cancelled","locator","locatorPending"):
            st,_=fixture();c=st["f3"];c.pop("prepared");c.update(state="prepare-unknown",pending=None)
            c[marker]=None
            ctx=Context(st,None)
            with patch.object(a,"_reject_cancelled_local",return_value=None),patch.object(a,"_open_context",return_value=ctx),patch.object(a,"_prepare_attempt") as attempt:
                with self.assertRaises(f.Blocked):a.resume_prepare(None,st,None,None)
                attempt.assert_not_called()
    def test_prepare_retry_history_malformed_or_budget_reject(self):
        class Context:
            def __init__(self,st):self.state=st
            def readback(self):return {"pid":99},None
            def persist(self):raise AssertionError("bad recovery persisted")
        for variant in ("binding","result","resumed","budget"):
            st,_=fixture();c=st["f3"];c.pop("prepared");c.update(state="prepare-unknown",pending=None)
            item={"bindingDigest":c["bindingDigest"],"proof":{"result":"observed-prior-empty","resumed":False}}
            if variant=="binding":item["bindingDigest"]="0"*64
            if variant=="result":item["proof"]["result"]="unknown"
            if variant=="resumed":item["proof"]["resumed"]=True
            c["prepareRetries"]=[item]*(8 if variant=="budget" else 1)
            with patch.object(a,"_reject_cancelled_local",return_value=None),patch.object(a,"_open_context",return_value=Context(st)),patch.object(a,"_prepare_attempt") as attempt:
                with self.assertRaises(f.Blocked):a.resume_prepare(None,st,None,None)
                attempt.assert_not_called()
    def test_cancelled_tombstone_blocks_all_entrypoints_before_live_source_open(self):
        # Real owned durable F1 ledger, synthetic receipt values only; no
        # data/root allocation exists and no native operation is attempted.
        with tempfile.TemporaryDirectory(prefix="br-fresh-local-deny-") as tmp:
            base=Path(tmp); ledgerroot=base/"ledger";ledgerroot.mkdir(mode=0o700)
            provider=object.__new__(a.NativeTestProvider)
            provider.base=base;provider.port=40000
            st,_=fixture(); receipt=st["reservation"]
            intent={"requestId":receipt["requestId"],"operation":"synthetic-test"}
            st.update(state="complete",pending=None,intent=intent,requestDigest=f.digest(intent),
                      provider={"profile":s.PROFILE,"testOnly":True,"port":provider.port})
            receipt["requestDigest"]=st["requestDigest"];receipt["provider"]=st["provider"]
            x=st["f2"];target=x["nativeTarget"]
            target["requestDigest"]=receipt["requestDigest"];target["provider"]=receipt["provider"]
            target["reservationDigest"]=f.digest(receipt)
            x["nativeTargetDigest"]=f.digest(target)
            body,ref=r.root_receipt_value(st,target,x["rootPreparation"],x["storageId"])
            x.update(rootReceipt=body,rootReceiptRef=ref)
            binding=a._binding(st)
            st["f3"]={"contract":a.CONTRACT,"binding":binding,"bindingDigest":f.digest(binding),"state":"cancelled",
                      "pending":None,"cancelFence":{"contract":"synthetic-test-fence"},"cancelFenceDigest":"a"*64,
                      "cleanup":{"state":"complete","pending":None}}
            with f.Ledger(ledgerroot) as ledger:
                ledger.write(intent["requestId"],st)
                snapshot=f.canonical(ledger.read(intent["requestId"]))
                with patch.object(a,"_open_context",side_effect=AssertionError("live source reopened")) as live:
                    for op in (a.prepare,a.resume_prepare,a.activate,a.reconcile,a.publish_locator):
                        with self.subTest(operation=op.__name__),self.assertRaisesRegex(f.Blocked,"f3_cancelled_or_fenced"):
                            op(ledger,st,provider,None)
                        self.assertEqual(f.canonical(ledger.read(intent["requestId"])),snapshot)
                    drift=copy.deepcopy(st);drift["f3"]["state"]="prepared"
                    with self.assertRaisesRegex(f.Blocked,"f3_local_state_unproved"):
                        a.activate(ledger,drift,provider,None)
                    # Synthetic malformed durable record: materially present
                    # null is not absent and must not probe a live allocation.
                    malformed=copy.deepcopy(st);malformed["f3"]=None
                    ledger.write(intent["requestId"],malformed)
                    malformed_snapshot=f.canonical(ledger.read(intent["requestId"]))
                    for op in (a.prepare,a.resume_prepare,a.activate,a.reconcile,a.publish_locator):
                        with self.subTest(null_cursor_operation=op.__name__),self.assertRaisesRegex(f.Blocked,"f3_local_state_unproved"):
                            op(ledger,malformed,provider,None)
                        self.assertEqual(f.canonical(ledger.read(intent["requestId"])),malformed_snapshot)
                    live.assert_not_called()
            self.assertFalse((base/"allocation").exists())
    def test_f2_empty_gate_policy_still_enforced(self):
        class Session:
            def value(self,sql):return 1
        with patch.object(s,"_fresh_structure",return_value="digest"):
            with self.assertRaises(f.Blocked):s._fresh(Session(),None)
        class Empty:
            def value(self,sql):return 0
        with patch.object(s,"_fresh_structure",return_value="digest"):
            self.assertEqual(s._fresh(Empty(),None),"digest")

if __name__=="__main__":unittest.main()
