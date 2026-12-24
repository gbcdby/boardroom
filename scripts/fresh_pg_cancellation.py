"""Fresh F3 cancellation fence and exact cleanup for the bounded native test provider.

No public command/ordinary DSN/activation. The same local uid, kernel and
administrator remain trusted; only the same qualified process namespace is
supported. Never reuse F1 fixture teardown as product cleanup.
"""
import hashlib
from datetime import datetime
import os
from pathlib import Path
import re
import secrets
import stat

import fresh_pg_allocator as f
import fresh_pg_schema as schema
import fresh_pg_native_root as root
from fresh_pg_native_test_provider import NativeTestProvider, fact, read_secure

FENCE_CONTRACT = "FreshCancelFence/r1"


def _f3(state):
    value = state.get("f3")
    f.need(isinstance(value, dict) and value.get("contract") == "FreshPgActivation/r1" and
           isinstance(value.get("binding"), dict) and value.get("bindingDigest") == f.digest(value["binding"]),
           "cancel_binding_required")
    return value


def _actual_timestamp(value,utc=False):
    pattern=(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z" if utc else
             r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?[+-][0-9]{2}(?::[0-9]{2})?")
    if not isinstance(value,str) or re.fullmatch(pattern,value) is None:return False
    try:return datetime.fromisoformat(value).tzinfo is not None
    except ValueError:return False


def _native_identity(state,identity):
    native=state["reservation"]["facts"]["pg"]["native"]
    fields=("systemIdentifier","database","databaseOid","databaseOwner","currentUser","sessionUser",
            "serverVersionNum","dataDirectory","listenAddresses","socket","fsync","address","port")
    f.need(isinstance(identity,dict) and set(identity)==set(fields)|{"pid","backendStart","encoding","replicationRole"} and
           all(identity[key]==native[key] for key in fields) and identity["encoding"]=="UTF8" and
           identity["replicationRole"]=="origin" and type(identity.get("pid")) is int and 0<identity["pid"]<2**31 and
           _actual_timestamp(identity.get("backendStart")),
           "cancel_backend_identity")
    return identity


def _fence_value(state, identity, fence_id):
    stage = _f3(state)
    reservation = state["reservation"]
    f2 = state["f2"]
    _native_identity(state,identity)
    f.need(isinstance(fence_id,str) and re.fullmatch(r"[0-9a-f]{32}",fence_id) is not None and
           isinstance(stage.get("prepared"),dict) and stage["prepared"].get("state")=="prepared" and
           f2["nativeTargetDigest"]==f.digest(f2["nativeTarget"]) and
           f2["rootReceiptRef"]["sha256"]==f.digest(f2["rootReceipt"]),
           "cancel_fence_binding")
    return {"contract":FENCE_CONTRACT,"fenceId":fence_id,
            **{k:reservation[k] for k in ("installationId","requestId","requestDigest","allocationGeneration",
                                          "allocationProofDigest")},
            "reservationDigest":f.digest(reservation),"bindingDigest":stage["bindingDigest"],
            "nativeTargetDigest":f2["nativeTargetDigest"],"rootReceiptDigest":f2["rootReceiptRef"]["sha256"],
            "preparedRowDigest":f.digest(stage["prepared"]),"admissionBackend":identity}


def _existing_fence(state):
    stage = _f3(state)
    value = stage.get("cancelFence")
    f.need(isinstance(value, dict) and value.get("contract")==FENCE_CONTRACT and
           value==_fence_value(state,value.get("admissionBackend"),value.get("fenceId")) and
           stage.get("cancelFenceDigest")==f.digest(value), "cancel_fence_changed")
    return stage["cancelFenceDigest"]


def _attempts(state):
    stage=_f3(state)
    digest=_existing_fence(state)
    attempts=stage.get("cancelAttempts")
    f.need(isinstance(attempts,list) and 1<=len(attempts)<=16,"cancel_attempt_history")
    previous=None
    for index,item in enumerate(attempts,1):
        f.need(isinstance(item,dict) and set(item)=={"body","sha256"} and
               item["sha256"]==f.digest(item["body"]),"cancel_attempt_history")
        body=item["body"]
        f.need(isinstance(body,dict) and set(body)=={"contract","fenceDigest","ordinal","identity",
               "previousAttemptDigest","previousReadback"} and body["contract"]=="FreshCancelAttempt/r1" and
               body["fenceDigest"]==digest and type(body["ordinal"]) is int and body["ordinal"]==index,
               "cancel_attempt_binding")
        identity=_native_identity(state,body["identity"])
        if previous is None:
            f.need(identity==stage["cancelFence"]["admissionBackend"] and body["previousAttemptDigest"] is None and
                   body["previousReadback"] is None,"cancel_initial_backend_changed")
        else:
            prior=body["previousReadback"]
            f.need(body["previousAttemptDigest"]==previous["sha256"] and isinstance(prior,dict) and
                   set(prior)=={"oldIdentity","readbackIdentity","preparedRowDigest"} and
                   prior["oldIdentity"]==previous["body"]["identity"] and
                   prior["preparedRowDigest"]==f.digest(stage["prepared"]),"cancel_retry_binding")
            old=_native_identity(state,prior["oldIdentity"])
            readback=_native_identity(state,prior["readbackIdentity"])
            f.need(identity!=old and identity!=readback and readback!=old,"cancel_retry_backend_reused")
        previous=item
    return attempts


def _append_attempt(state,identity,prior=None):
    stage=_f3(state)
    _native_identity(state,identity)
    previous=stage.get("cancelAttempts",[])
    if previous:
        _attempts(state)
    f.need(len(previous)<16,"cancel_attempt_budget")
    body={"contract":"FreshCancelAttempt/r1","fenceDigest":_existing_fence(state),
          "ordinal":len(previous)+1,"identity":identity,
          "previousAttemptDigest":previous[-1]["sha256"] if previous else None,"previousReadback":prior}
    stage["cancelAttempts"]=[*previous,{"body":body,"sha256":f.digest(body)}]
    _attempts(state)


def _cancelled_row(state,row):
    stage=_f3(state)
    digest=_existing_fence(state)
    prepared=stage["prepared"]
    fields={"state","cancel_fence_digest","cancelled_at"}
    f.need(isinstance(row,dict) and set(row)==set(prepared) and row.get("state")=="cancelled" and
           row.get("cancel_fence_digest")==digest and _actual_timestamp(row.get("cancelled_at"),utc=True) and all(row[k]==prepared[k] for k in prepared if k not in fields) and
           all(row.get(k) is None for k in ("owner","provenance_contract","provenance_payload",
               "provenance_bytes","provenance_digest","committed_at")), "cancel_terminal_row_changed")
    return row


def _pending_cancel(state):
    stage=_f3(state)
    attempts=_attempts(state)
    pending = stage.get("pending")
    f.need(isinstance(pending,dict) and set(pending) in ({"kind","phase","identity"},{"kind","phase","identity","expectedRow"}) and
           pending["kind"]=="cancel" and pending["phase"] in ("started","commit-pending") and
           (("expectedRow" in pending)==(pending["phase"]=="commit-pending")), "cancel_pending_required")
    identity=_native_identity(state,pending["identity"])
    f.need(identity==attempts[-1]["body"]["identity"],"cancel_pending_backend_changed")
    if pending["phase"]=="commit-pending":
        _cancelled_row(state,pending["expectedRow"])
    return identity

def _no_other_clients(session, state, identity):
    # Positive absence, not inference from a missing caller response. The
    # bootstrap admin can inspect all sessions/prepared xacts in this owned
    # cluster; unfamiliar sessions block before the irreversible fence.
    f.need(schema._identity(session,state)==identity, "cancel_native_identity_changed")
    f.need(session.value("""SELECT to_jsonb(count(*)) FROM pg_catalog.pg_stat_activity
        WHERE backend_type='client backend' AND pid<>pg_backend_pid()""")==0 and
        session.value("SELECT to_jsonb(count(*)) FROM pg_catalog.pg_prepared_xacts")==0,
        "cancel_other_native_session_or_prepared")


def _open(ledger,state,provider,node):
    from fresh_pg_activation import _open_context
    f.need(type(ledger) is f.Ledger and type(provider) is NativeTestProvider,
           "cancel_native_provider_required")
    return _open_context(ledger,state,provider,node)


def _unknown(ctx,state):
    # A possibly durable ledger write must never be overwritten on the basis
    # of local mutable state. Context persist supplies this fail-closed rule.
    stage=_f3(state)
    _existing_fence(state)
    _pending_cancel(state)
    stage["state"]="cancel-unknown"
    ctx.persist()


def _terminal(ctx,state,row):
    stage=_f3(state)
    digest=_existing_fence(state)
    _pending_cancel(state)
    f.need(stage["pending"]["phase"]=="commit-pending" and row==stage["pending"]["expectedRow"] and
           isinstance(row,dict) and row.get("state")=="cancelled" and
           row.get("cancel_fence_digest")==digest and row.get("owner") is None and
           row.get("provenance_payload") is None and row.get("committed_at") is None,
           "cancel_terminal_unproved")
    next_stage={**stage,"state":"cancelled","pending":None,"cancelled":row}
    _terminal_shape({**state,"f3":next_stage})
    stage.update(next_stage)
    ctx.persist()
    return row


def _send_cancel(ctx,state,session,identity):
    stage=_f3(state)
    fence_digest=_existing_fence(state)
    f.need(_pending_cancel(state)==identity and stage["state"]=="cancel-fenced",
           "cancel_admission_changed")
    # The caller already holds the singleton native row lock and the exact
    # irreversible ledger tombstone. No activation can be newly admitted.
    ctx.assert_current()
    f.need(schema._identity(session,state)==identity,"cancel_native_identity_changed")
    session.tag("UPDATE boardroom_fresh_internal.fresh_installation_gate SET state='cancelled',"
                "cancel_fence_digest="+schema.quote(fence_digest)+",cancelled_at=clock_timestamp() "
                "WHERE singleton=1 AND state='prepared'","UPDATE 1")
    row=ctx.verify_tx(session,identity)
    f.need(isinstance(row,dict) and row.get("state")=="cancelled" and
           row.get("cancel_fence_digest")==fence_digest, "cancel_native_row_changed")
    stage["pending"].update(phase="commit-pending",expectedRow=row)
    ctx.persist()
    ctx.assert_current()
    f.need(schema._identity(session,state)==identity,"cancel_native_identity_changed")
    session.tag("COMMIT","COMMIT")
    session.close()
    _,observed=ctx.readback(identity)
    return _terminal(ctx,state,observed)


def _attempt(ctx,state,*,existing,prior=None):
    stage=_f3(state)
    session=None
    admitted=False
    if existing:
        f.need(isinstance(prior,dict) and prior.get("oldIdentity")==_pending_cancel(state),
               "cancel_previous_backend_unproved")
    try:
        session=ctx.open_session()
        identity=schema._identity(session,state)
        session.tag("BEGIN","BEGIN")
        session.tag("SET LOCAL standard_conforming_strings=on","SET")
        row=ctx.verify_tx(session,identity,lock=True)
        f.need(row==stage["prepared"],"cancel_requires_exact_prepared")
        _no_other_clients(session,state,identity)
        if not existing:
            f.need(stage["state"]=="prepared" and stage.get("pending") is None and
                   "cancelFence" not in stage and "cancelFenceDigest" not in stage,
                   "cancel_not_admissible")
            fence=_fence_value(state,identity,secrets.token_hex(16))
            stage["cancelFence"]=fence
            stage["cancelFenceDigest"]=f.digest(fence)
        else:
            _existing_fence(state)
            f.need(stage["state"] in ("cancel-fenced","cancel-unknown"),"cancel_not_reconcilable")
        _append_attempt(state,identity,prior)
        stage.update(state="cancel-fenced",pending={"kind":"cancel","phase":"started","identity":identity})
        # Irreversible durable local tombstone BEFORE native mutation. This
        # occurs while holding the same actual row lock and local acquisition.
        ctx.persist()
        admitted=True
        return _send_cancel(ctx,state,session,identity)
    except schema._LedgerUnproved:
        if session is not None and not session.closed:session.abandon()
        raise
    except Exception:
        if session is not None and not session.closed:session.abandon()
        if admitted:
            _unknown(ctx,state)
            raise f.Blocked("cancel_outcome_unknown") from None
        # No fence and no native mutation on this invocation; a consumed
        # prior fence (reconciliation) remains intact on any refusal.
        raise f.Blocked("cancel_admission_unproved") from None


def cancel_installation(ledger,state,provider,node):
    """Effective cancellation only from a proved uncommitted prepared gate."""
    stage=_f3(state)
    f.need(stage["state"]=="prepared" and stage.get("pending") is None and
           "cancelFence" not in stage and "cancelFenceDigest" not in stage,
           "cancel_not_admissible")
    ctx=_open(ledger,state,provider,node)
    return _attempt(ctx,state,existing=False)


def reconcile_cancel(ledger,state,provider,node):
    """Resolve only the same irreversible fence; never reopen activation."""
    stage=_f3(state)
    f.need(stage["state"] in ("cancel-fenced","cancel-unknown","cancelled"),"cancel_not_reconcilable")
    _existing_fence(state)
    if stage["state"]=="cancelled":
        # After native resources are deleted there is no live readback.
        # Only the exact durable retained tombstone is returned as status,
        # not a new native proof or admission.
        f.need(type(ledger) is f.Ledger and type(provider) is NativeTestProvider,"cancel_native_provider_required")
        _fs_guard(ledger,state,provider,ledger.acquisition_token)
        return _terminal_shape(state)["cancelled"]
    old=_pending_cancel(state)
    ctx=_open(ledger,state,provider,node)
    observed_identity,row=ctx.readback(old)
    if isinstance(row,dict) and row.get("state")=="cancelled":
        return _terminal(ctx,state,row)
    f.need(row==stage["prepared"],"cancel_outcome_unresolved")
    # Independent old-backend absence + exact original prepared row. Only
    # this same fenced cancellation may finish; no activation retry.
    return _attempt(ctx,state,existing=True,prior={"oldIdentity":old,"readbackIdentity":observed_identity,
                  "preparedRowDigest":f.digest(row)})


def _terminal_shape(state):
    stage=_f3(state)
    _attempts(state)
    f.need(stage["state"]=="cancelled" and stage.get("pending") is None,"cleanup_cancel_terminal_required")
    _cancelled_row(state,stage.get("cancelled"))
    return stage


def _stopped_process(observed):
    # Same qualified PID namespace; a zombie is a dead process, not live
    # service. Never signal a PID by number or assume absent across namespace.
    path=Path("/proc")/str(observed["pid"])
    try:
        raw=(path/"stat").read_text()
    except FileNotFoundError:
        return "pid-absent"
    fields=raw.rsplit(")",1)[1].split()
    if fields[19]!=observed["startTicks"]:
        return "pid-reused"
    f.need(fields[0]=="Z" and path.stat().st_uid==os.getuid(),"cleanup_postmaster_still_live")
    return "terminated-zombie"


def _shutdown_proof(provider,state):
    allocation=provider.path(state)
    expected=state["createReplies"]["start"]
    try:
        os.lstat(allocation/"data"/"postmaster.pid")
    except FileNotFoundError:
        pass
    else:
        raise f.Blocked("cleanup_postmaster_pid_present")
    result=_stopped_process(expected)
    control=provider._run("pg_controldata",[str(allocation/"data")]).decode()
    cluster=re.search(r"^Database system identifier:\s*(\d+)\s*$",control,re.M)
    shutdown=re.search(r"^Database cluster state:\s*shut down\s*$",control,re.M)
    f.need(cluster is not None and shutdown is not None and
           cluster[1]==state["reservation"]["facts"]["pg"]["native"]["systemIdentifier"],
           "cleanup_native_shutdown_unproved")
    return {"postmaster":expected,"process":result,"systemIdentifier":cluster[1],"clusterState":"shut down"}


def _fs_guard(ledger,state,provider,token):
    f.need(type(ledger) is f.Ledger and type(provider) is NativeTestProvider and
           ledger.root==provider.base/"ledger","cleanup_native_provider_required")
    ledger.assert_acquisition(token)
    f.need(ledger.read(state["intent"]["requestId"])==state and
           state["provider"]==provider.preflight(),"cleanup_scope_changed")
    _terminal_shape(state)
    ledger.assert_acquisition(token)


def _root_verify(ledger,state,provider,token):
    receipt=state["reservation"]["facts"]
    fs=receipt["filesystem"]["root"]
    prepared=state["f2"]
    handle=root._RootHandle(provider.base,provider.path(state).name,state["provider"]["base"],
        receipt["allocation"],fs["directory"],provider.marker(state),fs["marker"],
        guard=lambda:_fs_guard(ledger,state,provider,token))
    with handle:
        handle.verify(prepared["rootPreparation"],allow_final=True)
        raw,identity=root._read(handle.rootfd,root.FINAL_MARKER)
        f.need(raw==f.canonical(prepared["rootReceipt"]) and identity==prepared["rootMarker"] and
               prepared["rootReceiptRef"]=={"contract":"FreshRootReceiptRef/r1","bytes":len(raw),
                   "sha256":hashlib.sha256(raw).hexdigest()},"cleanup_root_receipt_changed")


def _data_verify(provider,state):
    allocation=provider.path(state)
    expected=state["reservation"]["facts"]["filesystem"]["data"]
    data=allocation/"data"
    marker=data/root.ALLOCATION_MARKER
    f.need(fact(data)==expected["directory"] and fact(marker,False)==expected["marker"] and
           read_secure(marker)==provider.marker(state) and
           hashlib.sha256(provider.marker(state)).hexdigest()==expected["markerDigest"],
           "cleanup_data_identity_changed")


def _absence(fd,name):
    try:os.stat(name,dir_fd=fd,follow_symlinks=False)
    except FileNotFoundError:return
    raise f.Blocked("cleanup_resource_present")


def _entry_identity(fd,name,expected):
    f.need(root.identity(os.stat(name,dir_fd=fd,follow_symlinks=False),True)==expected,
           "cleanup_directory_identity_changed")


def _mount_id(fd):
    """Positive Linux per-open-file mount identity, not just st_dev."""
    with (Path("/proc/self/fdinfo")/str(fd)).open("r") as stream:
        raw=stream.read(65537)
    found=re.findall(r"^mnt_id:\s*([1-9][0-9]*)\s*$",raw,re.M)
    f.need(len(raw)<=65536 and len(found)==1,"cleanup_mount_identity_unproved")
    return int(found[0])


def _same_mount(fd,mount_id):
    f.need(_mount_id(fd)==mount_id,"cleanup_mount_changed")


def _open_bound_dir(parent,name,expected,mount_id):
    child=os.open(name,root.DIR_FLAGS,dir_fd=parent)
    try:
        _same_mount(parent,mount_id)
        _same_mount(child,mount_id)
        f.need(root.identity(os.fstat(child),True)==expected and
               root.identity(os.stat(name,dir_fd=parent,follow_symlinks=False),True)==expected,
               "cleanup_directory_identity_changed")
        return child
    except BaseException:
        os.close(child)
        raise


def _check_named_mount(parent,name,expected,mount_id):
    child=_open_bound_dir(parent,name,expected,mount_id)
    os.close(child)


def _mount_chain(provider,state):
    """Trusted /tmp parent, owned base, allocation and data/root mount binding."""
    fds=[]
    expected=state["reservation"]["facts"]
    try:
        parent=os.open("/tmp",root.DIR_FLAGS);fds.append(parent)
        mount_id=_mount_id(parent)
        base=_open_bound_dir(parent,provider.base.name,state["provider"]["base"],mount_id);fds.append(base)
        allocation=_open_bound_dir(base,provider.path(state).name,expected["allocation"],mount_id);fds.append(allocation)
        for name in ("root","data"):
            child=_open_bound_dir(allocation,name,expected["filesystem"][name]["directory"],mount_id)
            os.close(child)
        return fds,mount_id
    except BaseException:
        for fd in reversed(fds):os.close(fd)
        raise


def _stable(st,dev,uid,gid):
    f.need(st.st_dev==dev and st.st_uid==uid and st.st_gid==gid,
           "cleanup_child_ownership_changed")
    return (st.st_dev,st.st_ino,st.st_uid,st.st_gid,st.st_mode,st.st_nlink)


def _open_regular(parent,name,known,mount_id):
    fd=os.open(name,root.FILE_FLAGS,dir_fd=parent)
    try:
        _same_mount(parent,mount_id)
        _same_mount(fd,mount_id)
        st=os.fstat(fd)
        f.need(stat.S_ISREG(st.st_mode) and st.st_nlink==1 and
               _stable(st,known[0],known[2],known[3])==known and
               _stable(os.stat(name,dir_fd=parent,follow_symlinks=False),known[0],known[2],known[3])==known,
               "cleanup_child_file_changed")
        return fd
    except BaseException:
        os.close(fd)
        raise


def _plan_directory(parent,name,expected,guard,mount_id):
    # Full preflight of each allocated subtree before any deletion. A mount
    # mismatch, even same st_dev + uid/gid, rejects without deleting its files.
    budget=100000
    dev,uid,gid=(expected[k] for k in ("dev","uid","gid"))
    def plan(fd,depth):
        nonlocal budget
        guard();_same_mount(fd,mount_id)
        known=_stable(os.fstat(fd),dev,uid,gid)
        f.need(stat.S_ISDIR(known[4]) and depth<=32 and budget>0,"cleanup_tree_budget")
        budget-=1
        records={}
        for entry in sorted(os.listdir(fd)):
            guard();_same_mount(fd,mount_id)
            f.need(budget>0,"cleanup_tree_budget")
            current=_stable(os.stat(entry,dir_fd=fd,follow_symlinks=False),dev,uid,gid)
            if stat.S_ISDIR(current[4]):
                child=os.open(entry,root.DIR_FLAGS,dir_fd=fd)
                try:
                    _same_mount(child,mount_id)
                    f.need(_stable(os.fstat(child),dev,uid,gid)==current,
                           "cleanup_child_directory_changed")
                    nested=plan(child,depth+1)
                finally:os.close(child)
                records[entry]=(current,nested)
            else:
                budget-=1
                f.need(stat.S_ISREG(current[4]) and current[5]==1,"cleanup_child_not_single_regular")
                child=_open_regular(fd,entry,current,mount_id)
                os.close(child)
                records[entry]=(current,None)
        f.need(set(os.listdir(fd))==set(records),"cleanup_child_roster_changed")
        guard();_same_mount(fd,mount_id)
        return records
    child=_open_bound_dir(parent,name,expected,mount_id)
    try:return plan(child,0)
    finally:os.close(child)


def _remove_directory(fd,name,expected,guard,mount_id,planned=None):
    """Delete only a positively preflighted descriptor-relative subtree."""
    if planned is None:
        planned=_plan_directory(fd,name,expected,guard,mount_id)
    dev,uid,gid=(expected[k] for k in ("dev","uid","gid"))
    def remove(parent,entry,known,records,depth):
        guard();_same_mount(parent,mount_id)
        f.need(depth<=32,"cleanup_tree_budget")
        child=os.open(entry,root.DIR_FLAGS,dir_fd=parent)
        try:
            _same_mount(child,mount_id)
            f.need(_stable(os.fstat(child),dev,uid,gid)==known and
                   _stable(os.stat(entry,dir_fd=parent,follow_symlinks=False),dev,uid,gid)==known and
                   set(os.listdir(child))==set(records),"cleanup_child_directory_changed")
            for item,(current,nested) in records.items():
                guard();_same_mount(child,mount_id)
                f.need(_stable(os.stat(item,dir_fd=child,follow_symlinks=False),dev,uid,gid)==current,
                       "cleanup_child_entry_changed")
                if nested is not None:
                    remove(child,item,current,nested,depth+1)
                else:
                    filefd=_open_regular(child,item,current,mount_id)
                    try:
                        guard();_same_mount(filefd,mount_id)
                        os.unlink(item,dir_fd=child)
                        _absence(child,item)
                    finally:os.close(filefd)
            os.fsync(child)
            guard();_same_mount(child,mount_id);_same_mount(parent,mount_id)
            f.need(not os.listdir(child) and _stable(os.fstat(child),dev,uid,gid)[:5]==known[:5] and
                   _stable(os.stat(entry,dir_fd=parent,follow_symlinks=False),dev,uid,gid)[:5]==known[:5],
                   "cleanup_child_directory_changed")
            # Re-open the currently named entry too: an old held descriptor
            # alone cannot detect a new same-inode bind mount at that name.
            named=os.open(entry,root.DIR_FLAGS,dir_fd=parent)
            try:
                _same_mount(named,mount_id)
                f.need(_stable(os.fstat(named),dev,uid,gid)[:5]==known[:5],
                       "cleanup_child_directory_changed")
                os.rmdir(entry,dir_fd=parent)
                os.fsync(parent);_absence(parent,entry)
            finally:os.close(named)
            guard()
        finally:os.close(child)
    guard();_same_mount(fd,mount_id)
    _entry_identity(fd,name,expected)
    current=_stable(os.stat(name,dir_fd=fd,follow_symlinks=False),dev,uid,gid)
    remove(fd,name,current,planned,0)


def _cleanup_readback(ctx,state,previous=None):
    session=ctx.open_session()
    try:
        identity=schema._identity(session,state)
        if previous is not None:
            f.need(identity!=previous,"cleanup_backend_reused")
            schema._old_absent(session,previous)
        session.tag("BEGIN READ ONLY","BEGIN")
        row=ctx.verify_tx(session,identity)
        f.need(row==state["f3"]["cancelled"],"cleanup_terminal_changed")
        _no_other_clients(session,state,identity)
        session.tag("COMMIT","COMMIT")
        session.close()
        ctx.assert_current()
        return identity,row
    finally:
        if not session.closed:session.abandon()

def cleanup_cancelled(ledger,state,provider,node):
    """Explicit exact cleanup only after terminal native cancel proof.

    A partial or unknown cleanup remains irreversible and is not auto-resumed.
    Never remove the provider base or ledger/tombstone.
    """
    stage=_terminal_shape(state)
    f.need("cleanup" not in stage,"cleanup_already_attempted")
    ctx=_open(ledger,state,provider,node)
    token=ledger.acquisition_token
    identity,_=_cleanup_readback(ctx,state)
    # Independent last pre-stop native check must also prove zero other
    # client backends and prepared xacts, not only old backend absence.
    _,row=_cleanup_readback(ctx,state,identity)
    f.need(row==stage["cancelled"],"cleanup_terminal_changed")
    _fs_guard(ledger,state,provider,token)
    _root_verify(ledger,state,provider,token)
    _data_verify(provider,state)
    allocation=provider.path(state)
    expected=state["reservation"]["facts"]
    # Bind base/allocation/root/data mount identities before stopping PG.
    chain,mount_id=_mount_chain(provider,state)
    stage["cleanup"]={"state":"stopping","pending":"stop","removed":[],"mountId":mount_id}
    try:
        schema._persist(ledger,state,token)
        _fs_guard(ledger,state,provider,token)
        f.need(provider._require_started_process(state)==state["createReplies"]["start"],
               "cleanup_postmaster_identity")
        provider._run("pg_ctl",["-D",str(allocation/"data"),"-w","-t","15","-m","fast","stop"])
        proof=_shutdown_proof(provider,state)
        stage["cleanup"].update(state="removing",pending=None,shutdown=proof)
        schema._persist(ledger,state,token)
        _fs_guard(ledger,state,provider,token)
        parentfd,basefd,allocationfd=chain
        for fd in chain:_same_mount(fd,mount_id)
        _check_named_mount(parentfd,provider.base.name,state["provider"]["base"],mount_id)
        _check_named_mount(basefd,allocation.name,expected["allocation"],mount_id)
        f.need(root.identity(os.fstat(basefd),True)==state["provider"]["base"] and
               root.identity(os.fstat(allocationfd),True)==expected["allocation"],"cleanup_base_identity")
        f.need(set(os.listdir(allocationfd))=={"root","data","pgpass","server.log"},"cleanup_unexpected_entry")
        # Known credential and native log only, both under the owned allocation.
        credential=expected["credential"]
        f.need(fact(allocation/"pgpass",False)==credential["file"] and
               hashlib.sha256(read_secure(allocation/"pgpass")).hexdigest()==credential["sha256"],
               "cleanup_credential_identity")
        log=(allocation/"server.log").stat(follow_symlinks=False)
        f.need(stat.S_ISREG(log.st_mode) and log.st_nlink==1 and log.st_uid==os.getuid() and log.st_gid==os.getgid(),
               "cleanup_log_identity")
        files={"pgpass":credential["file"],"server.log":{"dev":log.st_dev,"ino":log.st_ino,
               "uid":log.st_uid,"gid":log.st_gid,"mode":stat.S_IMODE(log.st_mode)}}
        # Full root AND data preflight, plus credential/log mount identity,
        # before the first unlink of any owned allocation child.
        guard=lambda:ledger.assert_acquisition(token)
        plans={name:_plan_directory(allocationfd,name,expected["filesystem"][name]["directory"],guard,mount_id)
               for name in ("root","data")}
        for name in ("pgpass","server.log"):
            value=os.stat(name,dir_fd=allocationfd,follow_symlinks=False)
            f.need(stat.S_ISREG(value.st_mode) and value.st_nlink==1 and
                   {"dev":value.st_dev,"ino":value.st_ino,"uid":value.st_uid,"gid":value.st_gid,
                    "mode":stat.S_IMODE(value.st_mode)}==files[name],"cleanup_file_identity_changed")
            known=_stable(value,files[name]["dev"],files[name]["uid"],files[name]["gid"])
            filefd=_open_regular(allocationfd,name,known,mount_id)
            os.close(filefd)
        stage["cleanup"]["files"]=files
        schema._persist(ledger,state,token)
        for name in ("root","data","pgpass","server.log"):
            _fs_guard(ledger,state,provider,token)
            for fd in chain:_same_mount(fd,mount_id)
            _check_named_mount(parentfd,provider.base.name,state["provider"]["base"],mount_id)
            _check_named_mount(basefd,allocation.name,expected["allocation"],mount_id)
            stage["cleanup"]["pending"]=name
            schema._persist(ledger,state,token)
            if name=="root":
                _root_verify(ledger,state,provider,token)
                _remove_directory(allocationfd,name,expected["filesystem"]["root"]["directory"],
                                  guard,mount_id,plans[name])
            elif name=="data":
                _data_verify(provider,state)
                _remove_directory(allocationfd,name,expected["filesystem"]["data"]["directory"],
                                  guard,mount_id,plans[name])
            else:
                value=os.stat(name,dir_fd=allocationfd,follow_symlinks=False)
                f.need(stat.S_ISREG(value.st_mode) and value.st_nlink==1 and
                       {"dev":value.st_dev,"ino":value.st_ino,"uid":value.st_uid,"gid":value.st_gid,
                        "mode":stat.S_IMODE(value.st_mode)}==files[name],"cleanup_file_identity_changed")
                known=_stable(value,files[name]["dev"],files[name]["uid"],files[name]["gid"])
                filefd=_open_regular(allocationfd,name,known,mount_id)
                try:
                    guard();_same_mount(filefd,mount_id)
                    os.unlink(name,dir_fd=allocationfd)
                    os.fsync(allocationfd)
                    _absence(allocationfd,name)
                finally:os.close(filefd)
            stage["cleanup"]["removed"].append(name)
            stage["cleanup"]["pending"]=None
            schema._persist(ledger,state,token)
        _fs_guard(ledger,state,provider,token)
        f.need(not os.listdir(allocationfd),"cleanup_allocation_not_empty")
        for fd in chain:_same_mount(fd,mount_id)
        _check_named_mount(parentfd,provider.base.name,state["provider"]["base"],mount_id)
        _check_named_mount(basefd,allocation.name,expected["allocation"],mount_id)
        stage["cleanup"]["pending"]="allocation"
        schema._persist(ledger,state,token)
        os.rmdir(allocation.name,dir_fd=basefd)
        os.fsync(basefd)
        _absence(basefd,allocation.name)
        stage["cleanup"]["removed"].append("allocation")
        stage["cleanup"].update(state="complete",pending=None)
        schema._persist(ledger,state,token)
        # Base/ledger remains the irreversible tombstone; not a usable target.
        _fs_guard(ledger,state,provider,token)
        return stage["cleanup"]
    except schema._LedgerUnproved:
        raise
    except Exception:
        stage["cleanup"]["state"]="unknown"
        schema._persist(ledger,state,token)
        raise f.Blocked("cleanup_outcome_unknown") from None
    finally:
        for fd in reversed(chain):os.close(fd)
