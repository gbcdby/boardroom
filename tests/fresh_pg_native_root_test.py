"""Root pure contract and explicit owned filesystem-only qualification.

No database, actual target proof, final root marker, authority or legacy engine.
"""
import copy
import contextlib
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_allocator as f
import fresh_pg_native_root as r

def fact(path,directory=True):
    return r.identity(path.stat(follow_symlinks=False),directory)

def pure_values():
    directory={"dev":10,"ino":20,"uid":1000,"gid":1000,"mode":0o700}
    file={**directory,"ino":21,"mode":0o600}
    path="/tmp/br-fresh-native-owned-pure/allocation-"+"a"*32+"/root"
    root={"directory":directory,"marker":file,"markerDigest":"1"*64}
    native={"systemIdentifier":"123456","database":"boardroom_fresh","databaseOid":"1234",
            "databaseOwner":"br_test_owner","currentUser":"br_test_owner","sessionUser":"br_test_owner",
            "serverVersionNum":160016,"dataDirectory":str(Path(path).parent/"data"),
            "address":"127.0.0.1","port":40000,"socket":""}
    reservation={"contract":"FreshAllocationReservation/r1","installationId":"2"*32,"requestId":"pure",
                 "requestDigest":"3"*64,"allocationGeneration":1,"allocationProofDigest":"4"*64,
                 "provider":{"profile":"synthetic-only"},"facts":{"filesystem":{"root":root},
                     "pg":{"native":native,"namespacePlanned":"boardroom_fresh"}}}
    target={"contract":"FreshInstallTargetRef/r1",**{k:reservation[k] for k in
        ("installationId","requestId","requestDigest","allocationGeneration","allocationProofDigest","provider")},
        "reservationDigest":f.digest(reservation),"native":{**{k:native[k] for k in ("systemIdentifier",
            "database","databaseOid","databaseOwner","currentUser","sessionUser","serverVersionNum")},
            "namespace":"boardroom_fresh","namespaceOid":"1235","namespaceOwner":"br_test_owner",
            "databaseInstanceId":"5"*32},"endpoint":{k:native[k] for k in ("dataDirectory","address","port","socket")},
        "commonManifestDigest":"6"*64,"freshManifestDigest":"7"*64}
    prep={"contract":"FreshRootPreparation/r1","path":path,"identity":directory,
          "allocationMarker":{"identity":file,"sha256":root["markerDigest"]},
          "slots":{name:{"path":path+"/"+name,"identity":{**directory,"ino":30+i}} for i,name in enumerate(r.SLOTS)}}
    return {"reservation":reservation,"allocationNonce":"a"*32},target,prep,"8"*32

class Pure(unittest.TestCase):
    def test_canonical_value_not_authority(self):
        values=pure_values(); body,ref=r.root_receipt_value(*values)
        self.assertEqual(ref["sha256"],f.digest(body))
        self.assertEqual(ref["bytes"],len(f.canonical(body)))
        self.assertEqual(r.root_receipt_value(*values),(body,ref))
        self.assertFalse(any(body["capabilities"].values()))

    def test_wrong_native_and_digest_reject(self):
        for field,value in (("databaseOid","9999"),("databaseInstanceId","invalid"),
                            ("namespaceOwner","other"),("namespaceOid","0")):
            with self.subTest(field=field):
                s,t,p,storage=pure_values(); t["native"][field]=value
                with self.assertRaises(f.Blocked): r.root_receipt_value(s,t,p,storage)
        for field,value in (("reservationDigest","0"*64),("commonManifestDigest","x"),("extra","x")):
            with self.subTest(field=field):
                s,t,p,storage=pure_values(); t[field]=value
                with self.assertRaises(f.Blocked): r.root_receipt_value(s,t,p,storage)
        s,t,p,storage=pure_values(); t["endpoint"]["port"]=1
        with self.assertRaises(f.Blocked): r.root_receipt_value(s,t,p,storage)

    def test_root_alias_wrong_identity_storage_reject(self):
        s,t,p,storage=pure_values()
        p["slots"]["state"]["identity"]=p["identity"]
        with self.assertRaises(f.Blocked): r.root_receipt_value(s,t,p,storage)
        s,t,p,storage=pure_values(); p["slots"]["state"]["path"]="/wrong"
        with self.assertRaises(f.Blocked): r.root_receipt_value(s,t,p,storage)
        s,t,p,storage=pure_values()
        with self.assertRaises(f.Blocked): r.root_receipt_value(s,t,p,s["reservation"]["installationId"])


@contextlib.contextmanager
def fixture():
    base=Path(tempfile.mkdtemp(prefix="br-fresh-native-owned-",dir="/tmp"))
    before=fact(base)
    allocation=base/("allocation-"+"1"*32)
    allocation.mkdir(mode=0o700); root=allocation/"root"; root.mkdir(mode=0o700)
    marker=root/r.ALLOCATION_MARKER
    raw=f.canonical({"contract":"explicit-root-only-test-fixture","neverAdmitted":True})
    fd=os.open(marker,os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_WRONLY,0o600)
    with os.fdopen(fd,"wb") as output:
        output.write(raw); output.flush(); os.fsync(output.fileno())
    for folder in (root,allocation,base):
        fd=os.open(folder,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try: os.fsync(fd)
        finally: os.close(fd)
    args=(base,allocation.name,before,fact(allocation),fact(root),raw,fact(marker,False))
    print("OWNED_ROOT_ONLY",base,flush=True)
    try:
        yield root,args
    finally:
        # Exact root-only fixture, no database/service/authority ever created.
        assert fact(base)==before
        assert not (root/r.FINAL_MARKER).exists()
        shutil.rmtree(base)
        assert not base.exists()
        print("EXACT_ROOT_ONLY_ABSENCE",base,flush=True)

class Actual(unittest.TestCase):
    def rejects(self,call):
        with self.assertRaises((OSError,f.Blocked)): call()

    def test_slots_exact_empty_and_stable(self):
        with fixture() as (root,args):
            with r._RootHandle(*args) as handle:
                prep=handle.prepare()
                self.assertEqual(set(prep["slots"]),set(r.SLOTS))
                self.assertEqual(len({v["identity"]["ino"] for v in prep["slots"].values()}),8)
                handle.verify(prep)
                self.rejects(handle.prepare)
            with r._RootHandle(*args) as handle: handle.verify(prep)

    def test_preexisting_slot_and_wrong_owner_device(self):
        with fixture() as (root,args):
            (root/"state").mkdir(mode=0o700)
            with r._RootHandle(*args) as handle:
                self.rejects(handle.prepare)
                self.assertEqual(handle.entries(),{r.ALLOCATION_MARKER,"state"})
            for key in ("uid","gid","dev","ino"):
                bad=list(args); bad[4]={**bad[4],key:bad[4][key]+1}
                self.rejects(lambda:r._RootHandle(*bad).__enter__())

    def test_root_and_marker_swaps(self):
        with fixture() as (root,args):
            with r._RootHandle(*args) as handle:
                old=root.with_name("root-old"); root.rename(old); root.mkdir(mode=0o700)
                self.rejects(handle.check)
        with fixture() as (root,args):
            with r._RootHandle(*args) as handle:
                marker=root/r.ALLOCATION_MARKER
                replacement=root/"replacement"
                replacement.write_bytes(marker.read_bytes()); replacement.chmod(0o600)
                os.replace(replacement,marker)
                self.rejects(handle.check)

    def test_hardlink_marker_symlink_slot_wrong_mode(self):
        with fixture() as (root,args):
            os.link(root/r.ALLOCATION_MARKER,root.parent/"foreign-link")
            self.rejects(lambda:r._RootHandle(*args).__enter__())
        with fixture() as (root,args):
            with r._RootHandle(*args) as handle:
                prep=handle.prepare()
                slot=root/"state"; moved=root.parent/"moved"
                slot.rename(moved); slot.symlink_to(moved,target_is_directory=True)
                self.rejects(lambda:handle.verify(prep))
                slot.unlink(); moved.rename(slot); slot.chmod(0o755)
                self.rejects(lambda:handle.verify(prep))

    def test_released_guard_blocks_root_mutation(self):
        with fixture() as (root,args):
            held=True
            def guard():
                f.need(held,"fixture_acquisition_changed")
            with r._RootHandle(*args,guard=guard) as handle:
                held=False
                self.rejects(handle.prepare)
                self.assertEqual(set(os.listdir(root)),{r.ALLOCATION_MARKER})
            # New handle can only be created by a separate trusted caller;
            # this test never publishes or simulates a native proof.
    def test_atomic_probe_no_overwrite(self):
        with fixture() as (root,args):
            with r._RootHandle(*args) as handle:
                handle.prepare()
                name=".br-f2-test-probe"; raw=b"synthetic-not-final"
                first=handle._publish(name,raw)
                self.assertEqual(handle._publish(name,raw),first)
                self.rejects(lambda:handle._publish(name,b"other"))
                self.assertEqual(r._read(handle.rootfd,name),(raw,first))

    def test_partial_fsync_and_link_unknown(self):
        for phase in ("before-file-fsync","after-link","before-dir-fsync"):
            with self.subTest(phase=phase),fixture() as (root,args):
                with r._RootHandle(*args) as handle:
                    handle.prepare()
                    name=".br-f2-test-probe"; raw=b"synthetic-not-final"
                    self.rejects(lambda:handle._publish(name,raw,fault=phase))
                    if phase=="before-dir-fsync":
                        # Prior response failed. Exact probe readback can establish
                        # durability only on a new call; never claim prior success.
                        self.assertEqual(handle._publish(name,raw),fact(root/name,False))
                    else:
                        self.rejects(lambda:handle._publish(name,raw))
                        if phase=="after-link":
                            self.assertEqual((root/name).stat().st_nlink,2)
                            self.rejects(lambda:r._read(handle.rootfd,name))

if __name__=="__main__":
    actual="--run-owned-fs-only" in sys.argv
    if actual: sys.argv.remove("--run-owned-fs-only")
    suite=unittest.TestSuite(unittest.defaultTestLoader.loadTestsFromTestCase(Pure))
    if actual: suite.addTests(unittest.defaultTestLoader.loadTestsFromTestCase(Actual))
    outcome=unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if outcome.wasSuccessful() else 1)
