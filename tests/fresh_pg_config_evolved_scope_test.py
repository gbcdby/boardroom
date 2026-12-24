"""Pure local evolved cursor/immutable-base/default-deny controls."""
import copy,json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_config_evolved_scope as scope
import fresh_pg_config_extension_plan as plan
import fresh_pg_allocator as f
from fresh_pg_config_extension_plan_test import pending, readback

def cursor():
    unknown=plan.mark_unknown(pending(),1)
    candidate=plan.classify_readback(unknown,1,readback(unknown,True))
    value=json.loads(candidate.raw)
    receipt=plan.candidate_receipt(candidate)
    return {"contract":scope.EXTENSION_CONTRACT,"state":"verified","pending":None,
            "binding":value["binding"],"bindingDigest":value["bindingDigest"],"plan":value,
            "planDigest":f.digest(value),"receipt":receipt,
            "receiptRef":{"contract":scope.RECEIPT_REF,"sha256":f.digest(receipt),"bytes":len(f.canonical(receipt))}}

class EvolvedScopeTests(unittest.TestCase):
    def test_exact_cursor_value_not_live_authority(self):
        value=cursor()
        b,r,ref,readback=scope._cursor(value)
        self.assertEqual(b,value["binding"])
        self.assertEqual(r,value["receipt"])
        self.assertEqual(ref,value["receiptRef"])
        self.assertEqual(readback["oldAttributeProjectionRef"],b["priorAttributeVersionsRef"])
        with self.assertRaisesRegex(f.Blocked,"fresh_config_live_management_scope_unqualified"):
            scope.require_live_mutation_scope(value)

    def test_malformed_cursor_and_detached_history_denied(self):
        variants=[
            ("pending",lambda x:x.update(pending={"attempt":1})),
            ("status",lambda x:x.update(state="unknown")),
            ("extra",lambda x:x.update(extra=True)),
            ("planDigest",lambda x:x.update(planDigest="0"*64)),
            ("binding",lambda x:x["binding"].update(qualificationManifestSha256="0"*64)),
            ("receiptRef",lambda x:x["receiptRef"].update(bytes=True)),
            ("rawRef",lambda x:x["receipt"]["evolvedAttributeVersionsRef"].update(sha256="0"*64)),
            ("staleStage",lambda x:x["plan"].update(status="unknown")),
        ]
        for label,mutate in variants:
            value=cursor();mutate(value)
            with self.subTest(label=label),self.assertRaises((f.Blocked,ValueError)):
                scope._cursor(value)

    def test_only_explicit_mutation_journal_mutable(self):
        state={key:None for key in scope.BASE_KEYS}
        state["f4Extension"]=cursor()
        digest=scope.immutable_base_digest(state)
        state["f4MutationAttempts"]={"synthetic":"first"}
        self.assertEqual(scope.immutable_base_digest(state),digest)
        state["f4MutationAttempts"]={"synthetic":"second"}
        self.assertEqual(scope.immutable_base_digest(state),digest)
        modified=copy.deepcopy(state);modified["f3"]={"changed":True}
        self.assertNotEqual(scope.immutable_base_digest(modified),digest)
        state["extra"]={}
        with self.assertRaisesRegex(f.Blocked,"f4_immutable_base_shape"):
            scope.immutable_base_digest(state)

    def test_no_caller_session_or_serialized_proof(self):
        with self.assertRaisesRegex(f.Blocked,"f4_exact_held_provider_required"):
            scope._open_evolved_scope(None,None,None,"synthetic")
        with self.assertRaisesRegex(f.Blocked,"f4_exact_held_provider_required"):
            scope.EvolvedLiveScope(object(),None,None,None,"synthetic")
        observation=scope.EvolvedSourceObservation(b"{}")
        self.assertFalse(observation.native_qualified)
        with self.assertRaisesRegex(f.Blocked,"fresh_config_live_management_scope_unqualified"):
            scope.require_live_mutation_scope(observation)

    def test_old_absence_clears_observer_statistics_before_read(self):
        class Session:
            def __init__(self,result):self.result=result;self.queries=[]
            def value(self,query):self.queries.append(query);return self.result
        old={"pid":42,"backendStart":"synthetic"}
        session=Session(1)
        with patch.object(scope.s,"_old_absent") as absence:
            scope.EvolvedLiveScope._old_absent_fresh(session,old)
            self.assertEqual(len(session.queries),1)
            self.assertIn("MATERIALIZED",session.queries[0])
            self.assertIn("pg_stat_clear_snapshot()",session.queries[0])
            absence.assert_called_once_with(session,old)
        with patch.object(scope.s,"_old_absent") as absence:
            with self.assertRaisesRegex(f.Blocked,"f4_stats_refresh_unproved"):
                scope.EvolvedLiveScope._old_absent_fresh(Session(0),old)
            absence.assert_not_called()

if __name__=="__main__":unittest.main()
