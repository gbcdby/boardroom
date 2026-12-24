"""Private fresh-only F3 native activation (bounded Cloud test profile).

No public entrypoint, arbitrary DSN, caller SQL, app role, serve, or Run.
The held F1 allocator ledger and sole test bootstrap owner are TCB. The
gate row is the sole business authority. A locator is only a derived value.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat

import fresh_pg_allocator as f
import fresh_pg_schema as s
import fresh_pg_native_root as r
from fresh_pg_native_test_provider import NativeTestProvider

CONTRACT="FreshPgActivation/r1"
GATE="boardroom_fresh_internal.fresh_installation_gate"
LOCATOR=".br-fresh-pg-locator.json"
MAX_LOCATOR=128*1024
BIND_COLUMNS=("singleton","format_version","installation_id","request_id","allocation_generation",
              "request_digest","allocation_proof_digest","reservation_digest","database_instance_id",
              "target_ref_digest","root_receipt_digest","common_manifest_digest","fresh_manifest_digest")
TERMINAL=("owner","provenance_contract","provenance_payload","provenance_bytes","provenance_digest",
          "committed_at","cancel_fence_digest","cancelled_at")
TIME_FIELDS=("prepared_at","committed_at","cancelled_at")
GATE_COLUMNS=set(BIND_COLUMNS)|set(TERMINAL)|{"state","prepared_at"}

def need(ok,reason="fresh_activation_blocked"):
    f.need(ok,reason)

def _copy(value):
    return json.loads(f.canonical(value))

def _sha(raw):
    return hashlib.sha256(raw).hexdigest()

def _time(value):
    return type(value) is str and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z",value) is not None

def _binding(state):
    x=state["f2"]; receipt=state["reservation"]; target=x["nativeTarget"]; root=x["rootReceipt"]
    body,ref=r.root_receipt_value(state,target,x["rootPreparation"],x["storageId"])
    need(x["state"]=="schema-verified" and x["lastCommitted"]=="fresh-1" and x["pending"] is None and
         x["contract"]=="FreshPgSchemaPreparation/r1" and
         x["source"]=={"roster":s.COMMON_ROSTER_SHA,"export":s.COMMON_EXPORT_SHA,"guards":s.GUARDS_SHA,
                       "foundation":s.load_foundation_source().sql_sha256} and
         x["nativeTargetDigest"]==f.digest(target) and root==body and x["rootReceiptRef"]==ref,
         "f3_f2_binding_mismatch")
    return {"contract":"FreshPgActivationBinding/r1","f2Digest":f.digest(x),
        "installationId":receipt["installationId"],"requestId":receipt["requestId"],
        "requestDigest":receipt["requestDigest"],"allocationGeneration":receipt["allocationGeneration"],
        "allocationProofDigest":receipt["allocationProofDigest"],"reservationDigest":f.digest(receipt),
        "databaseInstanceId":target["native"]["databaseInstanceId"],"targetRefDigest":x["nativeTargetDigest"],
        "rootReceiptDigest":ref["sha256"],"rootReceiptBytes":ref["bytes"],
        "commonManifestDigest":target["commonManifestDigest"],"freshManifestDigest":target["freshManifestDigest"]}

def _sql_binding(b):
    return dict(zip(BIND_COLUMNS,(1,1,b["installationId"],b["requestId"],b["allocationGeneration"],
        b["requestDigest"],b["allocationProofDigest"],b["reservationDigest"],b["databaseInstanceId"],
        b["targetRefDigest"],b["rootReceiptDigest"],b["commonManifestDigest"],b["freshManifestDigest"]),strict=True))

def _provenance(state,prepared):
    b=_binding(state)
    need(prepared["state"]=="prepared" and prepared["prepared_at"] and
         {k:prepared[k] for k in BIND_COLUMNS}==_sql_binding(b),"f3_prepared_binding")
    return {"contract":"FreshInstallProvenance/r1","owner":"fresh-profile",
        "binding":b,"bindingDigest":f.digest(b),"preparedAt":prepared["prepared_at"],
        "targetRef":state["f2"]["nativeTarget"],"rootReceiptRef":state["f2"]["rootReceiptRef"]}

def _provenance_ref(body):
    raw=f.canonical(body)
    need(1<=len(raw)<=262144,"f3_provenance_budget")
    return {"contract":"FreshInstallProvenanceRef/r1","sha256":_sha(raw),"bytes":len(raw)}

def _locator(state,row):
    need(row["state"]=="committed" and row["owner"]=="fresh-profile","f3_locator_requires_commit")
    b=_binding(state)
    return {"contract":"FreshPgInstallLocator/r1","owner":"fresh-profile","bindingDigest":f.digest(b),
        "installationId":b["installationId"],"requestId":b["requestId"],"allocationGeneration":b["allocationGeneration"],
        "targetRefDigest":b["targetRefDigest"],"rootReceiptRef":state["f2"]["rootReceiptRef"],
        "provenanceRef":{"contract":"FreshInstallProvenanceRef/r1","sha256":row["provenance_digest"],"bytes":row["provenance_bytes"]},
        "committedAt":row["committed_at"],"capabilities":{"serve":False,"run":False,"appLogin":False}}

def _gate_projection(row):
    # Exact typed row from native query; no permissive fields or omitted nulls.
    need(type(row) is dict and set(row)==GATE_COLUMNS and type(row["singleton"]) is int and
         type(row["format_version"]) is int and type(row["allocation_generation"]) is int and
         _time(row["prepared_at"]),"f3_gate_shape")
    return row

def _validate_gate(state,row):
    if row is None:return None
    row=_gate_projection(row); b=_binding(state); cursor=state.get("f3")
    need({k:row[k] for k in BIND_COLUMNS}==_sql_binding(b),"f3_gate_binding")
    if row["state"]=="prepared":
        need(all(row[k] is None for k in TERMINAL),"f3_prepared_shape")
        if cursor is not None and "prepared" in cursor:
            need(row==cursor["prepared"],"f3_prepared_changed")
        return row
    need(cursor is not None and "prepared" in cursor and row["prepared_at"]==cursor["prepared"]["prepared_at"],
         "f3_terminal_without_prepared")
    pending=cursor.get("pending")
    expected=(pending.get("expectedRow") if type(pending) is dict else None)
    if row["state"]=="committed":
        need("cancelFence" not in cursor and "cancelFenceDigest" not in cursor and row["owner"]=="fresh-profile" and
             row["provenance_contract"]=="FreshInstallProvenance/r1" and _time(row["committed_at"]) and
             row["cancel_fence_digest"] is None and row["cancelled_at"] is None,"f3_committed_shape")
        body=_provenance(state,cursor["prepared"]); raw=f.canonical(body); ref=_provenance_ref(body)
        need(row["provenance_payload"]==raw.decode("utf-8") and type(row["provenance_bytes"]) is int and
             row["provenance_bytes"]==ref["bytes"] and row["provenance_digest"]==ref["sha256"],"f3_provenance_mismatch")
        # Terminal readback exact positive persisted candidate only. During
        # uncommitted local UPDATE the expectedRow has not yet been recorded;
        # call site permits only the same native session while state pending.
        if cursor.get("committed") is not None:need(row==cursor["committed"],"f3_committed_changed")
        elif expected is not None:need(row==expected,"f3_unknown_commit_mismatch")
        else:need(cursor["state"]=="activation-pending" and pending["kind"]=="activate" and
                  pending["phase"]=="started","f3_unattributed_commit")
        return row
    if row["state"]=="cancelled":
        need(cursor.get("cancelFence") is not None and cursor.get("cancelFenceDigest")==f.digest(cursor["cancelFence"]) and
             row["cancel_fence_digest"]==cursor["cancelFenceDigest"] and _time(row["cancelled_at"]) and
             all(row[k] is None for k in ("owner","provenance_contract","provenance_payload","provenance_bytes","provenance_digest","committed_at")),
             "f3_cancelled_shape")
        if cursor.get("cancelled") is not None:need(row==cursor["cancelled"],"f3_cancelled_changed")
        elif expected is not None:need(row==expected,"f3_cancel_unknown_mismatch")
        else:need(cursor["state"]=="cancel-fenced" and pending["kind"]=="cancel" and
                  pending["phase"]=="started","f3_unattributed_cancel")
        return row
    raise f.Blocked("f3_gate_state_unknown")

def _gate_rows(session,lock):
    # Query the whole singleton table: missing/duplicate/orphan rows cannot
    # be hidden by WHERE. One stable UTC representation across backends.
    columns=list(BIND_COLUMNS)+["state","owner","provenance_contract","provenance_payload","provenance_bytes","provenance_digest","cancel_fence_digest"]
    columns += ["to_char("+name+" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS "+name for name in TIME_FIELDS]
    rows=session.rows("SELECT "+",".join(columns)+" FROM "+GATE+(" FOR UPDATE NOWAIT" if lock else ""))
    need(len(rows)<=1,"f3_duplicate_gate")
    return None if not rows else rows[0]

def _root_handle(ctx):
    state=ctx.state; receipt=state["reservation"]; fs=receipt["facts"]["filesystem"]["root"]
    return r._RootHandle(ctx.provider.base,ctx.provider.path(state).name,state["provider"]["base"],
                         receipt["facts"]["allocation"],fs["directory"],ctx.provider.marker(state),fs["marker"],
                         guard=ctx.assert_token)

def _config_fd(handle,preparation):
    fd=os.open("config",r.DIR_FLAGS,dir_fd=handle.rootfd)
    try:
        identity=r.identity(os.fstat(fd),True)
        need(identity==preparation["slots"]["config"]["identity"] and r._entry(handle.rootfd,"config",True)==identity and
             os.fstat(fd).st_nlink==2,"f3_config_slot_changed")
        return fd,identity
    except Exception:
        os.close(fd);raise

def _root_verify(ctx):
    state=ctx.state;x=state["f2"]; cursor=state.get("f3",{})
    ctx.assert_token()
    with _root_handle(ctx) as handle:
        need(handle.entries()=={r.ALLOCATION_MARKER,r.FINAL_MARKER,*r.SLOTS},"f3_root_entries_changed")
        need(r._read(handle.rootfd,r.FINAL_MARKER)==(f.canonical(x["rootReceipt"]),x["rootMarker"]),"f3_root_receipt_changed")
        prep=x["rootPreparation"]
        for name in r.SLOTS:
            if name!="config":need(handle._slot(name)==prep["slots"][name],"f3_root_slot_changed")
        fd,identity=_config_fd(handle,prep)
        try:
            entries=set(os.listdir(fd))
            if not entries:
                need("locator" not in cursor,"f3_locator_missing")
            else:
                need(entries=={LOCATOR} and cursor.get("state")=="committed" and "committed" in cursor and
                     (cursor.get("locatorPending") is not None or cursor.get("locator") is not None),"f3_locator_unexpected")
                body=_locator(state,cursor["committed"]); raw=f.canonical(body)
                observed,mark=r._read(fd,LOCATOR,MAX_LOCATOR)
                need(observed==raw,"f3_locator_bytes_changed")
                if "locator" in cursor:
                    need(cursor["locator"]=={"body":body,"sha256":_sha(raw),"bytes":len(raw),"marker":mark},"f3_locator_identity_changed")
                if "locatorPending" in cursor:
                    need(cursor["locatorPending"]=={"sha256":_sha(raw),"bytes":len(raw)},"f3_locator_pending_changed")
            need(r.identity(os.fstat(fd),True)==identity and r._entry(handle.rootfd,"config",True)==identity and
                 set(os.listdir(fd))==entries,"f3_config_slot_swapped")
            os.fsync(fd)
        finally:os.close(fd)
        handle.sync()
        need(r._read(handle.rootfd,r.FINAL_MARKER)==(f.canonical(x["rootReceipt"]),x["rootMarker"]),"f3_root_receipt_changed")
    ctx.assert_token()

class _Context:
    """Freshly acquired held-token F3 context, never serialized admission."""
    def __init__(self,ledger,state,provider,node):
        need(type(ledger) is f.Ledger and type(provider) is NativeTestProvider and type(node) is s._VerifiedNodeTool,"f3_live_scope")
        self.ledger,self.state,self.provider,self.node=ledger,state,provider,node
        self.token=ledger.acquisition_token
        self.binding=_binding(state)
        self.source,self.guards,self.foundation=s._source(node)
        self.assert_current()
    def assert_token(self):
        s._assert_acquisition(self.ledger,self.token)
    def _scope(self):
        self.assert_token()
        st=self.state
        need(st["state"]=="complete" and st["pending"] is None and st["provider"]["profile"]==s.PROFILE and
             st["provider"]["testOnly"] is True and _binding(st)==self.binding,"f3_scope_changed")
        cursor=st.get("f3")
        if cursor is not None:
            need(cursor["contract"]==CONTRACT and cursor["binding"]==self.binding and
                 cursor["bindingDigest"]==f.digest(self.binding) and cursor["state"] in (
                 "prepare-pending","prepare-unknown","prepared","activation-pending","activation-unknown",
                 "committed","cancel-fenced","cancel-unknown","cancelled"),"f3_cursor_changed")
            if "cancelFence" in cursor or "cancelFenceDigest" in cursor:
                need(type(cursor.get("cancelFence")) is dict and cursor.get("cancelFenceDigest")==f.digest(cursor["cancelFence"]) and
                     cursor["state"] in ("cancel-fenced","cancel-unknown","cancelled"),"f3_cancel_fence_conflict")
    def assert_current(self):
        self._scope()
        need(self.ledger.read(self.state["intent"]["requestId"])==self.state,"f3_ledger_changed")
        self.provider.verify_live_for_f2(self.ledger,self.state)
        self.assert_token()
        _root_verify(self)
        need(self.ledger.read(self.state["intent"]["requestId"])==self.state,"f3_ledger_changed")
        self.assert_token()
    def persist(self):
        self._scope()
        s._persist(self.ledger,self.state,self.token)
    def open_session(self):
        self.assert_current()
        session=s._Session(self.provider,self.ledger,self.state)
        self.assert_token()
        return session
    def verify_tx(self,session,identity,lock=False):
        self.assert_current()
        need(type(lock) is bool and s._identity(session,self.state)==identity,"f3_native_identity")
        native=s._target_tx(session,self.state,self.source,self.guards,self.foundation,self.node,identity,require_empty=False)
        need(native==self.state["f2"]["nativeTarget"],"f3_native_target_changed")
        row=_validate_gate(self.state,_gate_rows(session,lock))
        need(s._identity(session,self.state)==identity,"f3_native_identity")
        self.assert_current()
        return row
    def readback(self,old_identity=None):
        session=self.open_session()
        try:
            identity=s._identity(session,self.state)
            if old_identity is not None:
                need(identity!=old_identity,"f3_backend_reused")
                s._old_absent(session,old_identity)
            session.tag("BEGIN READ ONLY","BEGIN")
            row=self.verify_tx(session,identity)
            session.tag("COMMIT","COMMIT")
            session.close()
            self.assert_current()
            return identity,row
        finally:
            if not session.closed:session.abandon()

def _reject_cancelled_local(ledger,state,provider):
    """Inspect the exact held durable allocation first, without opening PG
    or any allocated data/root path. A cancelled generation can be physically
    absent; its irreversible local tombstone must still deny activation."""
    try:
        need(type(ledger) is f.Ledger and type(provider) is NativeTestProvider and
             ledger.root==provider.base/"ledger","f3_local_scope")
        token=ledger.acquisition_token
        need(ledger.read(state["intent"]["requestId"])==state and state["state"]=="complete" and
             state["pending"] is None and state["provider"]["profile"]==s.PROFILE and
             state["provider"]["testOnly"] is True and state["provider"]["port"]==provider.port and
             state["reservation"]["provider"]==state["provider"],"f3_local_state_unproved")
        ledger.assert_acquisition(token)
        if "f3" in state:
            cursor=state["f3"]
            need(type(cursor) is dict and cursor.get("contract")==CONTRACT,"f3_local_state_unproved")
            if ("cancelFence" in cursor or "cancelFenceDigest" in cursor or "cleanup" in cursor or
                cursor.get("state") in ("cancel-fenced","cancel-unknown","cancelled")):
                # Binding is exact durable F2 source/receipt value validation,
                # not native/live proof. Never use it to authorize anything.
                binding=_binding(state)
                need(cursor.get("binding")==binding and cursor.get("bindingDigest")==f.digest(binding),
                     "f3_local_state_unproved")
                ledger.assert_acquisition(token)
                raise f.Blocked("f3_cancelled_or_fenced")
    except (OSError,KeyError,TypeError,ValueError,AttributeError):
        raise f.Blocked("f3_local_state_unproved") from None

def _open_context(ledger,state,provider,node):
    """Internal fresh live context; caller-owned held ledger only."""
    return _Context(ledger,state,provider,node)

def _sql_value(value):
    if type(value) is int:return str(value)
    return s.quote(value)

def _start(ctx,kind,identity):
    c=ctx.state["f3"]
    need(c["pending"] is None and "cancelFence" not in c and "cancelFenceDigest" not in c,"f3_activation_pending")
    c["state"]="prepare-pending" if kind=="prepare" else "activation-pending"
    c["pending"]={"kind":kind,"phase":"started","identity":identity}
    ctx.persist()

def _commit(ctx,session,identity,expected):
    c=ctx.state["f3"]
    need(c["pending"]["phase"]=="started" and c["pending"]["identity"]==identity,"f3_pending_changed")
    c["pending"]["phase"]="commit-pending"
    c["pending"]["expectedRow"]=_copy(expected)
    ctx.persist()
    # Verify root/native/held ownership immediately before the native COMMIT.
    ctx.assert_current()
    need(s._identity(session,ctx.state)==identity,"f3_native_identity")
    session.tag("COMMIT","COMMIT")
    session.close()

def _resolved(ctx,identity,row):
    c=ctx.state["f3"]; pending=c["pending"]; kind=pending["kind"]
    expected=pending.get("expectedRow")
    need(identity!=pending["identity"],"f3_backend_reused")
    if row is not None and expected is not None and row==expected and pending["phase"]=="commit-pending":
        if kind=="prepare":
            need(row["state"]=="prepared","f3_prepare_result")
            c["prepared"]=_copy(row);c["state"]="prepared"
        else:
            need(kind=="activate" and row["state"]=="committed","f3_activate_result")
            c["committed"]=_copy(row);c["state"]="committed"
        result="observed-committed"
    elif kind=="prepare" and row is None:
        # Proven rollback/no commit; retain reservation, no blind retry or
        # cleanup. Separate explicit same-install prepare recovery may be
        # added after its own contract. This fixture stays blocked.
        c["state"]="prepare-unknown"
        c["recovery"]={"result":"observed-prior-empty","identity":identity,"pending":_copy(pending),"resumed":False}
        ctx.persist();return "observed-prior-empty"
    elif kind=="activate" and row==c.get("prepared") and row is not None:
        # Actual old backend ended and exact same native prepared row remains.
        # Restore local prepared state, enabling only an explicit subsequent
        # same-binding attempt or effective cancellation (never auto replay).
        c["state"]="prepared"
        result="observed-prior-prepared"
    else:raise f.Blocked("f3_outcome_unproved")
    c["recovery"]={"result":result,"identity":identity,"pending":_copy(pending),"resumed":False}
    c["pending"]=None
    ctx.persist()
    return result

def _reconcile(ctx):
    c=ctx.state["f3"]
    need(c["state"] in ("prepare-pending","prepare-unknown","activation-pending","activation-unknown") and
        type(c["pending"]) is dict and c["pending"]["kind"] in ("prepare","activate") and
        c["pending"]["phase"] in ("started","commit-pending") and "cancelFence" not in c and "cancelFenceDigest" not in c,"f3_no_pending_outcome")
    old=c["pending"]["identity"]
    identity,row=ctx.readback(old)
    return _resolved(ctx,identity,row)

def reconcile(ledger,state,provider,node):
    """Readback of an existing pending outcome, never native mutation."""
    _reject_cancelled_local(ledger,state,provider)
    ctx=_open_context(ledger,state,provider,node)
    return _reconcile(ctx)

def prepare(ledger,state,provider,node):
    """Create one durable prepared gate, no owner/provenance or service."""
    _reject_cancelled_local(ledger,state,provider)
    ctx=_open_context(ledger,state,provider,node)
    if "f3" in state:
        c=state["f3"]
        need(c["state"]=="prepared" and c["pending"] is None and "cancelFence" not in c and "cancelFenceDigest" not in c,"f3_prepare_not_fresh")
        _,row=ctx.readback()
        need(row==c["prepared"],"f3_prepare_changed")
        return _copy(row)
    state["f3"]={"contract":CONTRACT,"binding":ctx.binding,"bindingDigest":f.digest(ctx.binding),
                 "state":"prepare-pending","pending":None}
    ctx.persist()
    return _prepare_attempt(ctx)

def resume_prepare(ledger,state,provider,node):
    """Explicit same-generation recovery from proved prior empty, no replay
    merely because a marker/row is absent. Never allocates new resources."""
    _reject_cancelled_local(ledger,state,provider)
    ctx=_open_context(ledger,state,provider,node)
    c=state.get("f3")
    need(type(c) is dict and c["state"] in ("prepare-pending","prepare-unknown") and
         not any(key in c for key in ("cancelFence","cancelFenceDigest","prepared","committed","cancelled","locator","locatorPending")),
         "f3_prepare_resume_not_admitted")
    pending=_copy(c["pending"])
    if pending is not None:
        need(type(pending) is dict and pending["kind"]=="prepare","f3_prepare_pending_kind")
        result=_reconcile(ctx)
        if result=="observed-committed":
            return _copy(c["prepared"])
        need(result=="observed-prior-empty" and c["recovery"]["pending"]==pending and
             c["recovery"]["resumed"] is False,"f3_prepare_prior_unproved")
        proof=_copy(c["recovery"])
    else:
        # Durable prepare-pending/unknown with pending=None is never-sent:
        # _prepare_attempt persists backend identity before BEGIN, before
        # any native INSERT. Independently observe the exact empty gate on
        # this still-owned allocation. A present row is unattributed.
        identity,row=ctx.readback()
        need(row is None,"f3_prepare_never_sent_conflict")
        proof={"result":"observed-never-sent-empty","identity":identity,"pending":None,"resumed":False}
    history=c.setdefault("prepareRetries",[])
    need(type(history) is list and len(history)<8 and all(
        type(item) is dict and set(item)=={"proof","bindingDigest"} and item["bindingDigest"]==c["bindingDigest"] and
        type(item["proof"]) is dict and item["proof"].get("result") in ("observed-prior-empty","observed-never-sent-empty") and
        item["proof"].get("resumed") is False for item in history),"f3_prepare_retry_budget")
    history.append({"proof":proof,"bindingDigest":c["bindingDigest"]})
    c["state"]="prepare-pending"
    c["pending"]=None
    ctx.persist()
    return _prepare_attempt(ctx)

def _prepare_attempt(ctx):
    state=ctx.state
    c=state["f3"]
    need(c["state"]=="prepare-pending" and c["pending"] is None and "cancelFence" not in c and
         "cancelFenceDigest" not in c,"f3_prepare_attempt_not_admitted")
    session=None
    try:
        session=ctx.open_session();identity=s._identity(session,state)
        _start(ctx,"prepare",identity)
        session.tag("BEGIN","BEGIN")
        session.tag("SET LOCAL standard_conforming_strings=on","SET")
        need(ctx.verify_tx(session,identity,lock=True) is None,"f3_gate_already_present")
        # No owner/provenance. PostgreSQL generates actual preparation time.
        binding=_sql_binding(ctx.binding)
        columns=",".join(BIND_COLUMNS)+",prepared_at,state"
        values=",".join(_sql_value(binding[k]) for k in BIND_COLUMNS)+",clock_timestamp(),'prepared'"
        session.tag("INSERT INTO "+GATE+"("+columns+") VALUES("+values+")","INSERT 0 1")
        expected=ctx.verify_tx(session,identity,lock=True)
        need(expected is not None and expected["state"]=="prepared","f3_prepare_not_observed")
        _commit(ctx,session,identity,expected);session=None
        need(_reconcile(ctx)=="observed-committed","f3_prepare_outcome")
        return _copy(state["f3"]["prepared"])
    except s._LedgerUnproved:
        if session is not None:session.abandon()
        raise
    except Exception:
        if session is not None:session.abandon()
        c=state["f3"];c["state"]="prepare-unknown";ctx.persist()
        if c["pending"] is not None:
            try:_reconcile(ctx)
            except Exception:pass
        raise f.Blocked("f3_prepare_outcome_unproved") from None

def activate(ledger,state,provider,node):
    """Explicit exact fresh same-allocation activation; one native UPDATE."""
    _reject_cancelled_local(ledger,state,provider)
    ctx=_open_context(ledger,state,provider,node)
    cursor=state.get("f3")
    need(type(cursor) is dict and cursor["pending"] is None and "cancelFence" not in cursor and "cancelFenceDigest" not in cursor,"f3_activation_not_admitted")
    if cursor["state"]=="committed":
        _,row=ctx.readback()
        need(row==cursor["committed"],"f3_committed_changed")
        return _copy(row)
    need(cursor["state"]=="prepared","f3_activation_not_admitted")
    session=None
    try:
        session=ctx.open_session();identity=s._identity(session,state)
        _start(ctx,"activate",identity)
        session.tag("BEGIN","BEGIN")
        session.tag("SET LOCAL standard_conforming_strings=on","SET")
        prior=ctx.verify_tx(session,identity,lock=True)
        need(prior==cursor["prepared"] and prior["state"]=="prepared" and "cancelFence" not in cursor and "cancelFenceDigest" not in cursor,"f3_prepared_changed")
        body=_provenance(state,prior);ref=_provenance_ref(body);payload=f.canonical(body).decode("utf-8")
        # Gate row lock from verify_tx covers this compare-and-swap and native
        # COMMIT. Read entire exact row inside same backend after mutation;
        # store expected native timestamp and bytes before COMMIT request.
        session.tag("UPDATE "+GATE+" SET state='committed',owner='fresh-profile',provenance_contract='FreshInstallProvenance/r1',"+
                    "provenance_payload="+s.quote(payload)+",provenance_bytes="+str(ref["bytes"])+",provenance_digest="+
                    s.quote(ref["sha256"])+",committed_at=clock_timestamp() WHERE singleton=1 AND state='prepared'","UPDATE 1")
        expected=ctx.verify_tx(session,identity,lock=True)
        need(expected is not None and expected["state"]=="committed","f3_commit_row_not_observed")
        _commit(ctx,session,identity,expected);session=None
        need(_reconcile(ctx)=="observed-committed","f3_activate_outcome")
        return _copy(cursor["committed"])
    except s._LedgerUnproved:
        if session is not None:session.abandon()
        raise
    except Exception:
        if session is not None:session.abandon()
        cursor["state"]="activation-unknown";ctx.persist()
        if cursor["pending"] is not None:
            try:
                if _reconcile(ctx)=="observed-committed":return _copy(cursor["committed"])
            except Exception:pass
        raise f.Blocked("f3_activation_outcome_unproved") from None

def _publish_locator_file(ctx,body):
    """Exact owned config slot only. Exclusive no-overwrite+fsync+readback."""
    raw=f.canonical(body);need(1<=len(raw)<=MAX_LOCATOR,"f3_locator_budget")
    x=ctx.state["f2"]
    with _root_handle(ctx) as handle:
        fd,identity=_config_fd(handle,x["rootPreparation"])
        try:
            entries=set(os.listdir(fd))
            ctx.assert_token()
            if entries=={LOCATOR}:
                observed,marker=r._read(fd,LOCATOR,MAX_LOCATOR)
                need(observed==raw,"f3_locator_conflict")
                child=os.open(LOCATOR,r.FILE_FLAGS,dir_fd=fd)
                try:
                    need(r.identity(os.fstat(child),False)==marker,"f3_locator_swap")
                    f.sync_file(child)
                finally:os.close(child)
            else:
                need(not entries,"f3_locator_partial")
                temp=".br-f3-locator-tmp-"+secrets.token_hex(16)
                child=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=fd)
                try:
                    with os.fdopen(child,"wb",closefd=False) as output:
                        output.write(raw);output.flush()
                    f.sync_file(child)
                    marker=r.identity(os.fstat(child),False)
                    need(r._read(fd,temp,MAX_LOCATOR)==(raw,marker),"f3_locator_temp_changed")
                    ctx.assert_token()
                    os.link(temp,LOCATOR,src_dir_fd=fd,dst_dir_fd=fd,follow_symlinks=False)
                    a=os.fstat(child);z=os.stat(LOCATOR,dir_fd=fd,follow_symlinks=False)
                    need(a.st_nlink==z.st_nlink==2 and (a.st_dev,a.st_ino)==(z.st_dev,z.st_ino)==
                         (marker["dev"],marker["ino"]),"f3_locator_link_changed")
                    t=os.stat(temp,dir_fd=fd,follow_symlinks=False)
                    need(t.st_nlink==2 and (t.st_dev,t.st_ino)==(marker["dev"],marker["ino"]),"f3_locator_temp_changed")
                    os.unlink(temp,dir_fd=fd)
                    need(r.identity(os.fstat(child),False)==marker,"f3_locator_link_count")
                    f.sync_file(child)
                finally:os.close(child)
            os.fsync(fd);handle.sync();ctx.assert_token()
            need(r._entry(handle.rootfd,"config",True)==identity and r.identity(os.fstat(fd),True)==identity and
                 set(os.listdir(fd))=={LOCATOR} and r._read(fd,LOCATOR,MAX_LOCATOR)==(raw,marker),
                 "f3_locator_readback")
            return {"body":body,"sha256":_sha(raw),"bytes":len(raw),"marker":marker}
        finally:os.close(fd)

def publish_locator(ledger,state,provider,node):
    """Derived private locator after independent exact committed readback.

    If filesystem outcome is unknown, committed gate and original resources
    remain; no overwrite, rename adoption, cleanup or service.
    """
    _reject_cancelled_local(ledger,state,provider)
    ctx=_open_context(ledger,state,provider,node)
    cursor=state.get("f3")
    need(type(cursor) is dict and cursor["state"]=="committed" and cursor["pending"] is None and
        "cancelFence" not in cursor and "cancelFenceDigest" not in cursor,"f3_locator_not_committed")
    _,row=ctx.readback()
    need(row==cursor["committed"],"f3_locator_commit_changed")
    body=_locator(state,row); raw=f.canonical(body)
    pending={"sha256":_sha(raw),"bytes":len(raw)}
    if "locatorPending" in cursor:need(cursor["locatorPending"]==pending,"f3_locator_pending_changed")
    else:
        cursor["locatorPending"]=pending
        ctx.persist()
    # No automatic cleanup after filesystem failure; pending durable.
    result=_publish_locator_file(ctx,body)
    ctx.assert_token()
    _,after=ctx.readback()
    need(after==row,"f3_locator_commit_changed")
    if "locator" in cursor:need(cursor["locator"]==result,"f3_locator_changed")
    cursor["locator"]=_copy(result)
    cursor.pop("locatorPending")
    ctx.persist()
    ctx.assert_current()
    return _copy(result)
