"""Pure cancellation protocol/value controls; no DB, privilege or deletion."""
import copy
import os
import tempfile
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_allocator as f
import fresh_pg_cancellation as c

def values():
    native={"systemIdentifier":"1234","database":"boardroom_fresh","databaseOid":"123",
            "databaseOwner":"br_test_owner","currentUser":"br_test_owner","sessionUser":"br_test_owner",
            "serverVersionNum":160016,"dataDirectory":"/synthetic/data","listenAddresses":"127.0.0.1",
            "socket":"","fsync":"on","address":"127.0.0.1","port":40000}
    identity={**native,"pid":123,"backendStart":"2026-12-24 01:02:03.123456-08","encoding":"UTF8","replicationRole":"origin"}
    reservation={"installationId":"a"*32,"requestId":"request","requestDigest":"b"*64,
                 "allocationGeneration":1,"allocationProofDigest":"c"*64,"facts":{"pg":{"native":native}}}
    target={"contract":"synthetic-target-only"}; receipt={"contract":"synthetic-root-only"}
    prepared={"state":"prepared","installation_id":"a"*32,"request_id":"request","prepared_at":"timestamp",
              "owner":None,"provenance_contract":None,"provenance_payload":None,
              "provenance_bytes":None,"provenance_digest":None,"committed_at":None,
              "cancel_fence_digest":None,"cancelled_at":None}
    binding={"synthetic":True}
    state={"reservation":reservation,"f2":{"nativeTarget":target,"nativeTargetDigest":f.digest(target),
             "rootReceipt":receipt,"rootReceiptRef":{"sha256":f.digest(receipt)}},
             "f3":{"contract":"FreshPgActivation/r1","binding":binding,"bindingDigest":f.digest(binding),
                   "state":"prepared","pending":None,"prepared":prepared}}
    return state,identity

def fenced():
    state,identity=values(); stage=state["f3"]; fence=c._fence_value(state,identity,"d"*32)
    stage.update(state="cancel-fenced",cancelFence=fence,cancelFenceDigest=f.digest(fence))
    c._append_attempt(state,identity)
    stage["pending"]={"kind":"cancel","phase":"started","identity":identity}
    return state,identity

class MockContext:
    def __init__(self):self.writes=0
    def persist(self):self.writes+=1

class Pure(unittest.TestCase):
    def test_exact_fence_and_rehashed_wrong_source(self):
        state,identity=fenced()
        self.assertEqual(c._existing_fence(state),state["f3"]["cancelFenceDigest"])
        for key,changed in (("databaseOid","999"),("port",40001),("systemIdentifier","other"),
                            ("replicationRole","replica"),("pid",True)):
            with self.subTest(key=key):
                bad=copy.deepcopy(state)
                bad["f3"]["cancelFence"]["admissionBackend"][key]=changed
                bad["f3"]["cancelFenceDigest"]=f.digest(bad["f3"]["cancelFence"])
                with self.assertRaises(f.Blocked):c._existing_fence(bad)

    def test_generation_binding_tamper_unknown_fields(self):
        state,_=fenced()
        for key,changed in (("allocationGeneration",2),("requestId","other"),("rootReceiptDigest","0"*64),
                            ("preparedRowDigest","0"*64),("fenceId","wrong"),("extra",True)):
            with self.subTest(key=key):
                bad=copy.deepcopy(state)
                bad["f3"]["cancelFence"][key]=changed
                bad["f3"]["cancelFenceDigest"]=f.digest(bad["f3"]["cancelFence"])
                with self.assertRaises(f.Blocked):c._existing_fence(bad)

    def test_no_admission_pending_unknown_committed_or_existing_fence(self):
        for phase,pending in (("committed",None),("activation-unknown",{}),("prepared",{"kind":"activate"}),
                              ("cancel-fenced",None),("cancelled",None)):
            state,_=values(); state["f3"].update(state=phase,pending=pending)
            with patch.object(c,"_open") as opened:
                with self.assertRaisesRegex(f.Blocked,"cancel_not_admissible"):
                    c.cancel_installation(None,state,None,None)
                opened.assert_not_called()
        state,_=values(); state["f3"]["cancelFence"]=None
        with patch.object(c,"_open") as opened:
            with self.assertRaisesRegex(f.Blocked,"cancel_not_admissible"):
                c.cancel_installation(None,state,None,None)
            opened.assert_not_called()

    def test_native_terminal_only_exact_commit_pending_row(self):
        state,identity=fenced(); stage=state["f3"]
        row={**stage["prepared"],"state":"cancelled","cancel_fence_digest":stage["cancelFenceDigest"],
             "cancelled_at":"2026-12-24T09:02:03.123456Z"}
        ctx=MockContext()
        with self.assertRaises(f.Blocked):c._terminal(ctx,state,row)
        self.assertEqual(ctx.writes,0)
        stage["pending"].update(phase="commit-pending",expectedRow=row)
        with self.assertRaises(f.Blocked):c._terminal(ctx,state,{**row,"cancelled_at":"different"})
        self.assertEqual(ctx.writes,0)
        self.assertEqual(c._terminal(ctx,state,row),row)
        self.assertEqual(ctx.writes,1)
        self.assertEqual(stage["state"],"cancelled")
        self.assertIsNone(stage["pending"])
        self.assertEqual(c._terminal_shape(state),stage)

    def test_pending_backend_full_source_and_attempt_binding(self):
        state,identity=fenced()
        self.assertEqual(c._pending_cancel(state),identity)
        for malformed in ({"pid":999,"backendStart":"absent"},
                          {**identity,"databaseOid":"unrelated","pid":999},
                          {**identity,"pid":999}, {**identity,"backendStart":"unrelated"}):
            bad=copy.deepcopy(state);bad["f3"]["pending"]["identity"]=malformed
            with patch.object(c,"_open") as opened:
                with self.assertRaises(f.Blocked):c.reconcile_cancel(None,bad,None,None)
                opened.assert_not_called()
        bad=copy.deepcopy(state); last=bad["f3"]["cancelAttempts"][-1]
        last["body"]["identity"]={**identity,"pid":999}
        last["sha256"]=f.digest(last["body"])
        bad["f3"]["pending"]["identity"]=last["body"]["identity"]
        with self.assertRaises(f.Blocked):c._pending_cancel(bad)
        # Exact prior backend readback lineage can bind a later actual attempt;
        # this is only a pure structural example, never native evidence.
        readback={**identity,"pid":124,"backendStart":"2026-12-24 01:02:04.123456-08"}
        retry={**identity,"pid":125,"backendStart":"2026-12-24 01:02:05.123456-08"}
        c._append_attempt(state,retry,{"oldIdentity":identity,"readbackIdentity":readback,
                          "preparedRowDigest":f.digest(state["f3"]["prepared"])})
        state["f3"]["pending"]={"kind":"cancel","phase":"started","identity":retry}
        self.assertEqual(c._pending_cancel(state),retry)
        wrong=copy.deepcopy(state);wrong["f3"]["pending"].update(phase="commit-pending",expectedRow={"state":"cancelled"})
        with self.assertRaises(f.Blocked):c._pending_cancel(wrong)

    def test_same_device_mount_id_refusal_preflight_zero_deletes(self):
        # Actual owned directories/files, synthetic alternate fdinfo mount id;
        # no mount creation and no database.
        with tempfile.TemporaryDirectory(prefix="fresh-cancel-mount-test-") as tmp:
            parent=Path(tmp);child=parent/"child";child.mkdir(mode=0o700)
            safe=child/"a-safe";safe.write_text("safe");safe.chmod(0o600)
            foreign=child/"z-same-device";foreign.mkdir(mode=0o700)
            nested=foreign/"preserved";nested.write_text("foreign");nested.chmod(0o600)
            fd=os.open(parent,c.root.DIR_FLAGS)
            try:
                mount=c._mount_id(fd);actual=c._mount_id
                for mounted in (foreign,nested):
                    with self.subTest(mounted=mounted):
                        def spoof(handle):
                            return mount+1 if os.readlink("/proc/self/fd/"+str(handle))==str(mounted) else actual(handle)
                        with patch.object(c,"_mount_id",side_effect=spoof),patch.object(c.os,"unlink",wraps=os.unlink) as unlink:
                            with self.assertRaisesRegex(f.Blocked,"cleanup_mount_changed"):
                                c._remove_directory(fd,"child",c.fact(child),lambda:None,mount)
                            unlink.assert_not_called()
                        self.assertEqual(safe.read_text(),"safe")
                        self.assertEqual(nested.read_text(),"foreign")
            finally:os.close(fd)

    def test_fence_not_authority_or_cleanup(self):
        state,_=fenced()
        with self.assertRaises(f.Blocked):c._terminal_shape(state)
        state["f3"]["state"]="cancel-unknown"
        with self.assertRaises(f.Blocked):c._terminal_shape(state)
        with patch.object(c,"_open") as opened:
            with self.assertRaises(f.Blocked):c.cleanup_cancelled(None,state,None,None)
            opened.assert_not_called()

if __name__=="__main__":unittest.main()
