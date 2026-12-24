"""S4 fresh-native root preparation, scoped to the detached Linux test provider.

No CLI, ordinary ingress, activation or deletion. A final receipt requires the
actual reviewed native target proof, not a caller's serialized ID/ref.
"""
import hashlib
import os
from pathlib import Path
import re
import secrets
import stat
import uuid
import fresh_pg_allocator as f

SLOTS = ("state", "skills", "memory", "runtime", "workspaces", "artifacts", "data", "config")
ALLOCATION_MARKER = ".br-f1-allocation"
FINAL_MARKER = ".br-f2-root-receipt.json"
MAX_BYTES = 128 * 1024
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def identity(st, directory):
    f.secure_stat(st, directory)
    return {"dev": st.st_dev, "ino": st.st_ino, "uid": st.st_uid,
            "gid": st.st_gid, "mode": stat.S_IMODE(st.st_mode)}


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _entry(fd, name, directory):
    return identity(os.stat(name, dir_fd=fd, follow_symlinks=False), directory)


def _read(fd, name, limit=MAX_BYTES):
    child = os.open(name, FILE_FLAGS, dir_fd=fd)
    try:
        before = os.fstat(child)
        expected = identity(before, False)
        f.need(_entry(fd, name, False) == expected, "root_file_swapped")
        chunks = []
        total = 0
        while True:
            piece = os.read(child, min(65536, limit+1-total))
            if not piece:
                break
            chunks.append(piece)
            total += len(piece)
            f.need(total <= limit, "root_file_budget")
        after = os.fstat(child)
        f.need(identity(after, False) == expected and
               (before.st_size,before.st_mtime_ns,before.st_ctime_ns) ==
               (after.st_size,after.st_mtime_ns,after.st_ctime_ns) and
               _entry(fd, name, False) == expected, "root_file_swapped")
        return b"".join(chunks), expected
    finally:
        os.close(child)


class _RootHandle:
    """Hold trusted base/allocated child/root descriptors; no arbitrary child names."""
    def __init__(self, base, allocation_name, expected_base, expected_allocation, expected_root, marker_raw, marker_identity, *, guard=None):
        self.base = Path(base)
        self.allocation_name = allocation_name
        f.need(self.base.parent == Path("/tmp") and self.base.name.startswith("br-fresh-native-owned-") and
               self.base.resolve() == self.base and
               re.fullmatch(r"allocation-[0-9a-f]{32}",allocation_name) is not None, "native_root_path")
        self.expected = (expected_base, expected_allocation, expected_root)
        self.marker_raw = marker_raw
        self.marker_identity = marker_identity
        self.guard = guard
        self.fds = []

    def __enter__(self):
        try:
            self.fds.append(os.open(self.base, DIR_FLAGS))
            self.fds.append(os.open(self.allocation_name, DIR_FLAGS, dir_fd=self.fds[0]))
            self.fds.append(os.open("root", DIR_FLAGS, dir_fd=self.fds[1]))
            self.check()
            return self
        except (OSError, f.Blocked):
            self.__exit__()
            raise

    def __exit__(self, *_):
        for fd in reversed(self.fds):
            os.close(fd)
        self.fds.clear()

    @property
    def rootfd(self):
        return self.fds[2]

    @property
    def path(self):
        return self.base / self.allocation_name / "root"

    def check(self):
        if self.guard is not None:
            self.guard()
        base, allocation, root = self.fds
        observed = (identity(os.fstat(base), True),identity(os.fstat(allocation), True),identity(os.fstat(root), True))
        f.need(len({(item["dev"],item["ino"]) for item in observed}) == 3 and
               len({(item["dev"],item["uid"],item["gid"]) for item in observed}) == 1 and
               observed == self.expected and
               identity(self.base.stat(follow_symlinks=False), True) == observed[0] and
               _entry(base, self.allocation_name, True) == observed[1] and
               _entry(allocation, "root", True) == observed[2],
               "native_root_descriptor_identity")
        marker, marker_fact = _read(root, ALLOCATION_MARKER)
        f.need(marker == self.marker_raw and marker_fact == self.marker_identity and
               marker_fact["dev"] == observed[2]["dev"], "native_root_allocation_marker")
        if self.guard is not None:
            self.guard()
        return marker_fact

    def sync(self):
        self.check()
        os.fsync(self.rootfd)
        os.fsync(self.fds[1])
        os.fsync(self.fds[0])
        self.check()

    def entries(self):
        self.check()
        return set(os.listdir(self.rootfd))

    def _slot(self, name):
        f.need(name in SLOTS, "unknown_root_slot")
        fd = os.open(name, DIR_FLAGS, dir_fd=self.rootfd)
        try:
            st = os.fstat(fd)
            found = identity(st,True)
            f.need(found["dev"] == self.expected[2]["dev"] and st.st_nlink == 2 and
                   not os.listdir(fd) and _entry(self.rootfd,name,True) == found,
                   "root_slot_identity_or_nonempty")
            os.fsync(fd)
            f.need(identity(os.fstat(fd),True) == found and
                   _entry(self.rootfd,name,True) == found, "root_slot_swapped")
            return {"path":str(self.path/name),"identity":found}
        finally:
            os.close(fd)

    def prepare(self):
        f.need(self.entries() == {ALLOCATION_MARKER}, "root_not_fresh")
        created = {}
        for name in SLOTS:
            self.check()
            os.mkdir(name,0o700,dir_fd=self.rootfd) # exclusive, never mkdir -p
            created[name] = self._slot(name)
            self.sync()
        observed = self._observe(False)
        f.need(observed["slots"] == created, "root_slot_creation_swapped")
        return observed

    def _observe(self, allow_final):
        marker = self.check()
        required = {ALLOCATION_MARKER,*SLOTS}
        entries = self.entries()
        f.need(entries == required or (allow_final and entries == required|{FINAL_MARKER}),
               "root_unexpected_entry")
        slots = {name:self._slot(name) for name in SLOTS}
        identities = [self.expected[2],*(item["identity"] for item in slots.values())]
        f.need(len({(item["dev"],item["ino"]) for item in identities}) == len(identities), "root_slot_alias")
        self.sync()
        f.need(self.entries() == entries, "root_entries_changed")
        return {"contract":"FreshRootPreparation/r1","path":str(self.path),
                "identity":self.expected[2],"allocationMarker":{"identity":marker,"sha256":sha(self.marker_raw)},
                "slots":slots}

    def verify(self, preparation, allow_final=False):
        f.need(self._observe(allow_final) == preparation, "root_preparation_changed")

    def _publish(self, name, raw, *, fault=None):
        """Private FS primitive. fault is test injection available only to probes."""
        f.need(name == FINAL_MARKER or re.fullmatch(r"\.br-f2-test-[a-z0-9-]+",name) is not None,
               "root_publish_name")
        f.need(fault is None or name != FINAL_MARKER, "final_fault_not_supported")
        f.need(isinstance(raw,bytes) and 0<len(raw)<=MAX_BYTES, "root_publish_budget")
        self.check()
        present = self.entries()
        f.need(not any(x.startswith(".br-f2-tmp-") for x in present), "root_publish_partial")
        if name in present:
            existing, marker_fact = _read(self.rootfd,name)
            f.need(existing == raw, "root_marker_conflict")
            # Positive identical readback only; never overwrite existing bytes.
            hold=os.open(name,FILE_FLAGS,dir_fd=self.rootfd)
            try:
                f.need(identity(os.fstat(hold),False)==marker_fact,"root_marker_swapped")
                os.fsync(hold)
            finally:
                os.close(hold)
            self.sync()
            f.need(_read(self.rootfd,name)==(raw,marker_fact),"root_marker_swapped")
            return marker_fact
        tmp = ".br-f2-tmp-" + secrets.token_hex(16)
        fd = os.open(tmp,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600,dir_fd=self.rootfd)
        try:
            with os.fdopen(fd,"wb",closefd=False) as writer:
                writer.write(raw)
                writer.flush()
            if fault=="before-file-fsync":
                raise f.Blocked("injected_file_fsync_loss")
            f.sync_file(fd)
            initial = identity(os.fstat(fd),False)
            f.need(_read(self.rootfd,tmp)==(raw,initial),"root_temp_changed")
            self.check()
            # Hard-link creation is atomic no-overwrite; temporary and marker
            # are the same held inode until exact owned temporary unlink.
            os.link(tmp,name,src_dir_fd=self.rootfd,dst_dir_fd=self.rootfd,follow_symlinks=False)
            linked = os.fstat(fd)
            listed = os.stat(name,dir_fd=self.rootfd,follow_symlinks=False)
            f.need(linked.st_nlink==listed.st_nlink==2 and
                   (linked.st_dev,linked.st_ino)==(listed.st_dev,listed.st_ino)==(initial["dev"],initial["ino"]),
                   "root_link_identity")
            if fault=="after-link":
                raise f.Blocked("injected_link_response_loss")
            own_tmp=os.stat(tmp,dir_fd=self.rootfd,follow_symlinks=False)
            f.need((own_tmp.st_dev,own_tmp.st_ino)==(initial["dev"],initial["ino"]) and
                   own_tmp.st_nlink==2, "root_temp_swapped")
            os.unlink(tmp,dir_fd=self.rootfd)
            f.need(identity(os.fstat(fd),False)==initial,"root_final_link_count")
            f.sync_file(fd)
            if fault=="before-dir-fsync":
                raise f.Blocked("injected_dir_fsync_loss")
            self.sync()
            f.need(_read(self.rootfd,name)==(raw,initial),"root_marker_readback")
            return initial
        finally:
            os.close(fd)


def _scope(ledger,state,provider,phase,token):
    from fresh_pg_native_test_provider import NativeTestProvider
    f.need(type(provider) is NativeTestProvider, "native_root_provider_required")
    ledger.assert_acquisition(token)
    provider.verify_live_for_f2(ledger,state)
    ledger.assert_acquisition(token)
    cursor=state.get("f2")
    f.need(isinstance(cursor,dict) and cursor.get("state")=="schema-verified" and
           cursor.get("pending")==phase, "native_root_phase")
    reservation=state["reservation"]
    fs=reservation["facts"]["filesystem"]["root"]
    handle=_RootHandle(provider.base,provider.path(state).name,state["provider"]["base"],
                       reservation["facts"]["allocation"],fs["directory"],provider.marker(state),fs["marker"],
                       guard=lambda:ledger.assert_acquisition(token))
    return handle,fs


def prepare_root_slots(ledger,state,provider):
    token=ledger.acquisition_token
    handle,fs=_scope(ledger,state,provider,"root-prepare",token)
    with handle:
        f.need(handle.check()==fs["marker"] and sha(handle.marker_raw)==fs["markerDigest"],
               "root_allocation_marker_identity")
        preparation=handle.prepare()
    ledger.assert_acquisition(token)
    provider.verify_live_for_f2(ledger,state)
    f.need(ledger.read(state["intent"]["requestId"])==state,"root_ledger_changed")
    ledger.assert_acquisition(token)
    return preparation


def root_receipt_value(state,target,preparation,storage_id):
    """Pure structural value only; never grants publication authority."""
    reservation=state["reservation"]
    f.need(isinstance(storage_id,str) and re.fullmatch(r"[0-9a-f]{32}",storage_id) is not None and
           storage_id not in (reservation["installationId"],reservation["requestId"],state["allocationNonce"]),
           "root_storage_id")
    f.need(isinstance(target,dict) and set(target)=={"contract","installationId","requestId","requestDigest",
           "allocationGeneration","allocationProofDigest","reservationDigest","provider","native","endpoint",
           "commonManifestDigest","freshManifestDigest"} and target.get("contract")=="FreshInstallTargetRef/r1" and
           all(target.get(k)==reservation[k] for k in ("installationId","requestId","requestDigest",
                "allocationGeneration","allocationProofDigest")) and target.get("reservationDigest")==f.digest(reservation)
           and target.get("provider")==reservation["provider"], "root_target_binding")
    actual=target.get("native",{})
    native=reservation["facts"]["pg"]["native"]
    f.need(isinstance(actual,dict) and set(actual)=={"systemIdentifier","database","databaseOid","databaseOwner",
           "namespace","namespaceOid","namespaceOwner","currentUser","sessionUser","serverVersionNum","databaseInstanceId"} and
           all(actual.get(k)==native[k] for k in ("systemIdentifier","database","databaseOid",
              "databaseOwner","currentUser","sessionUser","serverVersionNum")) and
           actual.get("namespace")==reservation["facts"]["pg"]["namespacePlanned"] and
           re.fullmatch(r"[1-9][0-9]*",str(actual.get("namespaceOid"))) is not None and
           actual.get("namespaceOwner")==native["databaseOwner"] and
           re.fullmatch(r"[0-9a-f]{32}",str(actual.get("databaseInstanceId"))) is not None,
           "root_target_native_binding")
    f.need(target["endpoint"]=={k:native[k] for k in ("dataDirectory","address","port","socket")} and
           all(isinstance(target[k],str) and re.fullmatch(r"[0-9a-f]{64}",target[k]) is not None
               for k in ("commonManifestDigest","freshManifestDigest")), "root_target_endpoint_or_manifest")
    f.need(isinstance(preparation,dict) and set(preparation)=={"contract","path","identity","allocationMarker","slots"} and preparation.get("contract")=="FreshRootPreparation/r1" and
           preparation.get("identity")==reservation["facts"]["filesystem"]["root"]["directory"] and
           preparation.get("allocationMarker")=={
               "identity":reservation["facts"]["filesystem"]["root"]["marker"],
               "sha256":reservation["facts"]["filesystem"]["root"]["markerDigest"]} and
           set(preparation.get("slots",{}))==set(SLOTS) and
           preparation["path"]==str(Path(native["dataDirectory"]).parent/"root"),"root_preparation_binding")
    expected=preparation["identity"]
    seen={(expected["dev"],expected["ino"])}
    for name,item in preparation["slots"].items():
        f.need(isinstance(item,dict) and set(item)=={"path","identity"} and
               item["path"]==str(Path(preparation["path"])/name) and isinstance(item["identity"],dict),
               "root_slot_value")
        observed=item["identity"]
        f.need(set(observed)=={"dev","ino","uid","gid","mode"} and
               all(observed[k]==expected[k] for k in ("dev","uid","gid","mode")) and
               observed["mode"]==0o700 and type(observed["ino"]) is int and observed["ino"]>0 and
               (observed["dev"],observed["ino"]) not in seen,"root_slot_value")
        seen.add((observed["dev"],observed["ino"]))
    body={"contract":"FreshRootReceipt/r1","rootContract":"boardroom-fresh-native-root/r1",
          **{k:reservation[k] for k in ("installationId","requestId","requestDigest","allocationGeneration","allocationProofDigest")},
          "reservationDigest":f.digest(reservation),"targetRef":target,"targetRefDigest":f.digest(target),
          "storageId":storage_id,"rootPreparation":preparation,"rootPreparationDigest":f.digest(preparation),
          "capabilities":{"memoryAuthority":False,"skillsReady":False,"locatorActive":False,
                          "activationAuthority":False}}
    return body,{"contract":"FreshRootReceiptRef/r1","sha256":f.digest(body),"bytes":len(f.canonical(body))}


def publish_root_receipt(ledger,state,provider,proof):
    # Intentionally fail closed until the reviewed F2 proof class exists.
    try:
        from fresh_pg_schema import LiveNativeTargetProof
    except ImportError:
        raise f.Blocked("native_target_proof_unavailable") from None
    f.need(type(proof) is LiveNativeTargetProof,"native_target_proof_required")
    token=ledger.acquisition_token
    handle,fs=_scope(ledger,state,provider,"root-finalize",token)
    target=proof.assert_live(ledger,state,provider)
    ledger.assert_acquisition(token)
    cursor=state["f2"]
    preparation=cursor["rootPreparation"]
    body,reference=root_receipt_value(state,target,preparation,cursor["storageId"])
    with handle:
        f.need(handle.check()==fs["marker"], "root_allocation_marker_identity")
        handle.verify(preparation,allow_final=True)
        ledger.assert_acquisition(token)
        marker=handle._publish(FINAL_MARKER,f.canonical(body))
        ledger.assert_acquisition(token)
        if "rootMarker" in cursor:
            f.need(cursor["rootMarker"]==marker,"root_recorded_marker_changed")
        handle.verify(preparation,allow_final=True)
        f.need(_read(handle.rootfd,FINAL_MARKER)==(f.canonical(body),marker),"root_final_readback")
    ledger.assert_acquisition(token)
    f.need(proof.assert_live(ledger,state,provider)==target and
           ledger.read(state["intent"]["requestId"])==state,"root_native_or_ledger_changed")
    ledger.assert_acquisition(token)
    return {"receipt":body,"ref":reference,"marker":marker}
