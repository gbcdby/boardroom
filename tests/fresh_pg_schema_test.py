"""Pure source/transport regression; no PostgreSQL process/DB or old engine."""
import copy
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_schema as s
import fresh_pg_foundation_catalog as c
import fresh_pg_allocator as f

def sample():
    # Synthetic physical OIDs, exact canonical reviewed native semantic body.
    value=json.loads((s.HERE/"fresh_pg_foundation_catalog_expected.json").read_bytes())
    value["ownerOid"]=[{"oid":"1001"}]
    i=2000
    for kind in ("schema","relations","constraints","functions"):
        for row in value[kind]:
            i+=1;row["oid"]=str(i)
    fk=next(x["oid"] for x in value["constraints"] if x["conname"]=="fresh_installation_gate_database_fk")
    for row in value["triggers"]:
        if row["tgisinternal"]:
            i+=1
            generic=row["tgname"]; new=generic.replace("_OID","_"+str(i))
            row["tgname"]=new;row["definition"]=row["definition"].replace('TRIGGER "'+generic+'"','TRIGGER "'+new+'"')
            row["tgconstraint"]=fk
    for row in value["acl"]:row["grantee"]=row["grantor"]="1001"
    return value

class SyntheticTransport:
    # Internal parser-only fixture, never an accepted provider or allocator.
    def __init__(self,mode):self.mode=mode
    def private_psql_invocation(self,*unused):
        code="""import sys
mode=sys.argv[1]
for raw in sys.stdin:
 if raw=='\\\\q\\n':break
 if raw.startswith('\\\\echo '):
  nonce=raw.split()[1]
  if mode=='stderr':sys.stderr.write('unexpected\\n');sys.stderr.flush()
  if mode=='eof':sys.exit(1)
  print('ROLLBACK' if mode=='rollback' else 'COMMIT',flush=True)
  print(nonce,flush=True)
  if mode=='trailing':print('extra',flush=True)
"""
        return [sys.executable,"-u","-c",code,self.mode],{"PATH":"/usr/bin:/bin"}

class PureTests(unittest.TestCase):
    def test_catalog_exact_semantics_and_physical_projection(self):
        val=sample()
        self.assertEqual(c.compare(val),c.EXPECTED_SHA256)
        self.assertEqual(c.compare({k:list(reversed(v)) for k,v in val.items()}),c.EXPECTED_SHA256)
    def test_catalog_rejects_wrong_definitions_and_scope(self):
        def mutate(fn):
            raw=sample();fn(raw)
            with self.assertRaises((ValueError,KeyError,TypeError)): c.compare(raw)
        mutate(lambda r:r["constraints"][0].update(definition="CHECK (true)"))
        mutate(lambda r:r["functions"][0].update(prosrc="BEGIN RETURN NULL; END;"))
        mutate(lambda r:r["indexes"][0].update(indisunique=False))
        mutate(lambda r:r["columns"][0].update(attnotnull=False))
        mutate(lambda r:r["acl"][0].update(grantee="0"))
        mutate(lambda r:r["acl"][0].update(grantor="2000"))
        mutate(lambda r:r["acl"].pop())
        mutate(lambda r:r["acl"].append(copy.deepcopy(r["acl"][0])))
        mutate(lambda r:r["defaultACL"].clear())
        mutate(lambda r:r["memberships"].append({"roleid":"unexpected"}))
        mutate(lambda r:r["role"][0].update(rolcanlogin=True))
        mutate(lambda r:next(t for t in r["triggers"] if t["tgisinternal"]).update(tgconstraint="999999"))
        mutate(lambda r:next(t for t in r["triggers"] if not t["tgisinternal"]).update(tgenabled="D"))
        mutate(lambda r:r["schema"][0].update(nspowner="other"))
    def test_actual_pure_source_export_and_roster(self):
        # Use exact runtime already provisioned by task environment; optional
        # test locator is not part of production admission.
        node=os.environ.get("F2_PURE_TEST_NODE")
        self.assertIsNotNone(node)
        source, guards, foundation=s._source(s._VerifiedNodeTool(node))
        self.assertEqual(len(source["migrations"]),25)
        self.assertEqual(len(guards),8)
        self.assertEqual(foundation.ordinal,1)
        self.assertEqual(source["migrations"][17]["checksum"],"9a9f8488740cc632")
    def test_transport_strict_tags_and_terminal_eof(self):
        with tempfile.TemporaryDirectory() as tmp, f.Ledger(tmp) as ledger:
            session=s._Session(SyntheticTransport("positive"),ledger,None)
            try:session.tag("COMMIT","COMMIT");session.close()
            finally:
                if not session.closed:session.abandon()
            for mode in ("rollback","stderr","eof","trailing"):
                session=s._Session(SyntheticTransport(mode),ledger,None)
                try:
                    with self.assertRaises(f.Blocked,msg=mode):
                        session.tag("COMMIT","COMMIT");session.close()
                finally:
                    if not session.closed:session.abandon()
    def test_exact_node_binary_and_source_pin_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/"node-v24.22.3-linux-x64"/"bin"/"node"
            path.parent.mkdir(parents=True)
            path.write_text("#!/bin/sh\necho wrong\n")
            path.chmod(0o755)
            with self.assertRaises(f.Blocked):s._VerifiedNodeTool(path)
        with self.assertRaises(f.Blocked):s._node("/bin/false","fresh_pg_common_source.ts")
    def test_guard_plan_and_trigger_output_tampering_never_executes(self):
        guards=json.loads((s.HERE/"fresh_pg_common_guard_expected.json").read_bytes())
        expected=guards["18"]
        class Catalog:
            def rows(self,query):return {"tables":expected["tableRows"],"functions":[{}],"triggers":[]}[query]
            def tag(self,*args):raise AssertionError("tampered SQL dispatched")
        source={"guardQueries":["tables","functions","triggers"],"guardFunction":"unused"}
        names=[r["name"] for r in expected["tableRows"] if r["name"] not in ("storage_maintenance","storage_source_clients")]
        plan={"contract":"FreshPgGuardPlan/r1","createFunction":False,"missingTables":names,
              "manifestDigest":expected["manifestDigest"]}
        with patch.object(s,"_node",return_value=json.dumps(dict(plan,missingTables=[])).encode()):
            with self.assertRaises(f.Blocked):s._guard(Catalog(),source,guards,None,18,True)
        with patch.object(s,"_node",side_effect=[json.dumps(plan).encode(),b"DROP TABLE agents;\n"]):
            with self.assertRaises(f.Blocked):s._guard(Catalog(),source,guards,None,18,True)
    def test_ordinary_ledger_shape_wrong_type_rejects(self):
        class Catalog:
            def rows(self,query):return [{"attnum":1,"attname":"version","type":"integer",
                "attnotnull":True,"attidentity":"","attgenerated":"","atthasdef":False}]
        with self.assertRaises(f.Blocked):s._ledger_shape(Catalog())
    def test_live_proof_same_ledger_object_reacquired_is_invalid(self):
        # Internal constructor harness only, not affirmative native proof.
        with tempfile.TemporaryDirectory() as tmp:
            ledger=f.Ledger(tmp)
            with ledger:
                proof=s.LiveNativeTargetProof(s._PRIVATE,ledger,None,None,{"synthetic":True})
                token=ledger.acquisition_token
            with ledger:
                self.assertIsNot(ledger.acquisition_token,token)
                with self.assertRaises(f.Blocked):proof.assert_live(ledger,{},None)
    def test_native_witness_cannot_construct_from_serialized_claim(self):
        with self.assertRaises(f.Blocked):
            s.LiveNativeTargetProof(None,None,None,None,{"contract":"FreshInstallTargetRef/r1"})
    def test_ledger_unproved_no_further_local_rewrite(self):
        class Failing:
            count=0
            acquisition_token=object()
            def assert_acquisition(self,token):assert token is self.acquisition_token
            def write(self,*args):self.count+=1;raise OSError()
        ledger=Failing()
        with self.assertRaises(s._LedgerUnproved):s._persist(ledger,{"intent":{"requestId":"test"}},ledger.acquisition_token)
        self.assertEqual(ledger.count,1)

if __name__=="__main__":unittest.main()
