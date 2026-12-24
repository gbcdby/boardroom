"""Private owned native PG ordinal2 controller; no generic SQL or app issuer.

F1 test provider + held allocator Ledger + actual committed F3 only.
Persist detached transition evidence before any mutating native transaction,
then resolve independently on the same physical target. Static SQL is
pinned, semantic catalog independently qualified, raw per-allocation token
refs verified, no automatic retry or downgrade/cleanup of a committed F3.
"""
import json

import fresh_pg_allocator as f
import fresh_pg_schema as s
import fresh_pg_activation as a
from fresh_pg_native_test_provider import NativeTestProvider
import fresh_pg_config_extension_source as source
import fresh_pg_config_extension_plan as plan
import fresh_pg_config_extension_catalog as catalog
import fresh_pg_config_catalog_qualification as qualification

CONTRACT="FreshPgConfigExtension/r1"
RECEIPT_REF="FreshConfigSchemaExtensionReceiptRef/r1"
CURSOR_FIELDS=frozenset(("contract","state","pending","binding","bindingDigest","plan","planDigest","receipt","receiptRef"))
C_JOURNAL_RESERVE=256*1024
CURSOR_RESERVE=plan.MAX_PLAN_BYTES+16*1024
ENVELOPE_MARGIN=1024
DDL_TAGS=["SET"]+["ALTER TABLE"]*11+["CREATE FUNCTION","ALTER FUNCTION","REVOKE"]+["CREATE TRIGGER"]*7

def require(ok,code="fresh_config_extension_blocked"):
    if not ok:raise f.Blocked(code)

def same(a,b):return f.canonical(a)==f.canonical(b)
def copy(value):return json.loads(f.canonical(value))

def _cursor(value):
    p=plan._load(value)
    status=p["status"]
    require(status!="initial","f4_extension_cursor_initial")
    state={"prior-candidate":"prior-proved","verified-candidate":"verified"}.get(status,status)
    pending=None if state in {"prior-proved","verified"} else {"attempt":p["attempt"],"phase":status}
    receipt=None;ref=None
    if state=="verified":
        receipt=plan.candidate_receipt(value)
        ref={"contract":RECEIPT_REF,"sha256":f.digest(receipt),"bytes":len(f.canonical(receipt))}
    return {"contract":CONTRACT,"state":state,"pending":pending,"binding":copy(p["binding"]),
            "bindingDigest":p["bindingDigest"],"plan":json.loads(value.raw),"planDigest":f.digest(json.loads(value.raw)),
            "receipt":receipt,"receiptRef":ref}

def _plan_from(cursor):
    require(type(cursor) is dict and set(cursor)==CURSOR_FIELDS and cursor["contract"]==CONTRACT,"f4_extension_cursor_shape")
    value=plan.DetachedPlan(plan.canonical(cursor["plan"]))
    require(same(_cursor(value),cursor),"f4_extension_cursor_changed")
    return value

def _f3_values(state):
    require(type(state) is dict and state["contract"]=="boardroom-f1-ledger/r1" and
            state["state"]=="complete" and state["pending"] is None and "f4MutationAttempts" not in state,
            "f4_extension_requires_inactive_held_f3")
    b=a._binding(state);c=state["f3"]
    require(type(c) is dict and c["contract"]==a.CONTRACT and c["state"]=="committed" and c["pending"] is None and
            same(c["binding"],b) and c["bindingDigest"]==f.digest(b) and
            not any(k in c for k in ("cancelFence","cancelFenceDigest","cleanup","locatorPending")),
            "f4_extension_requires_committed_f3")
    committed=a._validate_gate(state,c["committed"])
    require(committed["state"]=="committed" and committed["owner"]=="fresh-profile","f4_original_gate_changed")
    loc=a._locator(state,committed);saved=c["locator"]
    require(type(saved) is dict and set(saved)=={"body","sha256","bytes","marker"} and
            same(saved["body"],loc) and saved["sha256"]==f.digest(loc) and
            type(saved["bytes"]) is int and saved["bytes"]==len(f.canonical(loc)),"f4_original_locator_changed")
    return b,loc

def _check_binding(state,binding):
    b,loc=_f3_values(state);native=state["reservation"]["facts"]["pg"]["native"]
    expected={key:native[key] for key in plan.NATIVE_FIELDS if key not in ("encoding","replicationRole")}
    expected.update(encoding="UTF8",replicationRole="origin")
    actual={"installationId":b["installationId"],"requestId":b["requestId"],
        "allocationGeneration":b["allocationGeneration"],"f3Digest":f.digest(state["f3"]),
        "provenanceRef":loc["provenanceRef"],"targetRefDigest":b["targetRefDigest"],
        "rootReceiptRef":loc["rootReceiptRef"],"locatorDigest":state["f3"]["locator"]["sha256"],
        "predecessorCommonManifestDigest":b["commonManifestDigest"],
        "predecessorFreshManifestDigest":b["freshManifestDigest"],
        "nativeTargetDigest":state["f2"]["nativeTargetDigest"],"nativeExpected":expected}
    require(all(same(binding[k],v) for k,v in actual.items()),"f4_extension_ancestry_changed")

def _base(state):return f.digest({k:v for k,v in state.items() if k!="f4Extension"})

def _capacity(state):
    # Reserve the maximum bounded detached plan plus cursor metadata and
    # later C journal capacity before any mutating ordinal2 SQL. No pruning.
    base={k:v for k,v in state.items() if k!="f4Extension"}
    envelope=f.canonical({"body":base,"sha256":f.digest(base)})
    require(len(envelope)+CURSOR_RESERVE+C_JOURNAL_RESERVE+ENVELOPE_MARGIN<=f.MAX_LEDGER,
            "f4_extension_ledger_capacity")

class _RootReadback:
    def __init__(self,ctx):
        self.ctx=ctx;self.state=ctx.state;self.provider=ctx.provider
    def assert_token(self):self.ctx.assert_token()

class _Context:
    def __init__(self,ledger,provider,node,request):
        require(type(ledger) is f.Ledger and type(provider) is NativeTestProvider and
                type(node) is s._VerifiedNodeTool and ledger.root==provider.base/"ledger","f4_exact_held_provider_required")
        self.ledger,self.provider,self.node=ledger,provider,node
        self.request=f.request_id(request);self.token=ledger.acquisition_token
        self.state=ledger.read(self.request)
        require(type(self.state) is dict and self.state["intent"]["requestId"]==self.request,"f4_held_state_missing")
        self.base_digest=_base(self.state)
        self.static=source.load_extension_source()
        self.frozen,self.guards,self.foundation=s._source(node)
        self.assert_current()
    def assert_token(self):s._assert_acquisition(self.ledger,self.token)
    def assert_current(self):
        self.assert_token()
        require(same(self.ledger.read(self.request),self.state) and _base(self.state)==self.base_digest,"f4_extension_state_changed")
        _f3_values(self.state)
        if "f4Extension" in self.state:
            value=_plan_from(self.state["f4Extension"])
            _check_binding(self.state,plan._load(value)["binding"])
        self.provider.verify_live_for_f2(self.ledger,self.state)
        self.assert_token();a._root_verify(_RootReadback(self))
        require(same(self.ledger.read(self.request),self.state),"f4_extension_state_changed")
        self.assert_token()
    def persist(self,value):
        self.assert_token()
        require(same(self.ledger.read(self.request),self.state) and _base(self.state)==self.base_digest,"f4_extension_state_changed")
        cursor=_cursor(value)
        _check_binding(self.state,plan._load(value)["binding"])
        require(len(f.canonical(cursor))<=CURSOR_RESERVE,"f4_extension_cursor_capacity")
        _capacity(self.state)
        candidate=copy(self.state);candidate["f4Extension"]=cursor
        # s._persist raises _LedgerUnproved on uncertain durable write.
        # Never overwrite an outcome-ambiguous state or send subsequent SQL.
        s._persist(self.ledger,candidate,self.token)
        self.state=candidate
    def current_plan(self):
        require("f4Extension" in self.state,"f4_extension_cursor_missing")
        return _plan_from(self.state["f4Extension"])
    def open_session(self):
        self.assert_current()
        return s._Session(self.provider,self.ledger,self.state)
    def identity(self,session):
        return s._identity(session,self.state)
    def verify_identity(self,session,identity):
        require(type(session) is s._Session and session.ledger is self.ledger and session.acquisition is self.token and
                same(self.identity(session),identity),"f4_extension_native_identity_changed")

def _ordinal_rows(session):
    return session.rows("SELECT version,name,sql_sha256,applied_at::text FROM boardroom_fresh_internal.fresh_schema_migrations ORDER BY version")

def _catalog(session):
    session.tag("SET LOCAL search_path=pg_catalog","SET")
    raw={};charged=0
    for key,query in catalog.QUERIES.items():
        rows=session.rows(query)
        charged+=len(catalog.canonical(rows));require(charged<=catalog.MAX_BYTES,"f4_catalog_transport_budget")
        raw[key]=rows
    return catalog.observe_detached(raw)

def _prior_tx(ctx,session,identity,lock=False):
    ctx.assert_current();ctx.verify_identity(session,identity)
    target=s._target_tx(session,ctx.state,ctx.frozen,ctx.guards,ctx.foundation,ctx.node,identity,require_empty=False)
    require(same(target,ctx.state["f2"]["nativeTarget"]),"f4_original_native_target_changed")
    require(same(a._validate_gate(ctx.state,a._gate_rows(session,lock)),ctx.state["f3"]["committed"]),
            "f4_original_gate_changed")
    ordinals=_ordinal_rows(session)
    require(len(ordinals)==1,"f4_prior_ordinal_mismatch");plan.ordinal_row(ordinals[0],1)
    for table in ("agent_profiles","agent_profile_versions","group_bindings","group_binding_config_versions",
                  "config_compat_revisions","config_mutation_receipts","config_mutation_audit",
                  "config_authority","config_activation_receipts","legacy_config_captures"):
        require(session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh."+table)==0,"f4_prior_not_empty")
    obs=_catalog(session)
    match=qualification.compare_catalog(obs,"prior")
    ref=qualification.attribute_versions_ref(obs,"prior")
    ctx.verify_identity(session,identity);ctx.assert_current()
    return ordinals[0],obs,match,ref

def _common_evolved(ctx,session,identity):
    ctx.assert_current();ctx.verify_identity(session,identity)
    session.tag("SET LOCAL search_path=boardroom_fresh","SET")
    roster=s._prefix(session,ctx.frozen["migrations"],25)
    guard=s._guard(session,ctx.frozen,ctx.guards,ctx.node,25,False)
    dbid=s._v18(session,guard);ns=s._namespace(session)
    for name in ("config_authority","config_activation_receipts","legacy_config_captures"):
        require(session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh."+name)==0,"f4_historical_authority_present")
    common=f.digest({"contract":"FreshCommonSchema/r1","roster":roster,
        "ledgerDdlSha256":s.sha(ctx.frozen["ledgerDdl"].encode()),"guardDigest":guard})
    target=ctx.state["f2"]["nativeTarget"]
    require(same(s._bind_target(ctx.state,identity,ns,dbid,common,target["freshManifestDigest"]),target),
            "f4_original_native_target_changed")
    require(same(a._validate_gate(ctx.state,a._gate_rows(session,False)),ctx.state["f3"]["committed"]),
            "f4_original_gate_changed")
    ordinals=_ordinal_rows(session)
    require(len(ordinals)==2,"f4_evolved_ordinal_mismatch")
    for n,row in enumerate(ordinals,1):plan.ordinal_row(row,n)
    for table in ("agent_profiles","agent_profile_versions","group_bindings","group_binding_config_versions",
                  "config_compat_revisions","config_mutation_receipts","config_mutation_audit"):
        require(session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh."+table)==0,"f4_extension_business_rows_present")
    obs=_catalog(session);match=qualification.compare_catalog(obs,"evolved")
    ref=qualification.attribute_versions_ref(obs,"evolved")
    ctx.verify_identity(session,identity);ctx.assert_current()
    return ordinals,obs,match,ref

def _read_only(session):
    session.tag("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY","BEGIN")
    require(session.value("SELECT to_jsonb(current_setting('transaction_read_only'))")=="on" and
            session.value("SELECT to_jsonb(current_setting('transaction_isolation'))")=="repeatable read",
            "f4_observer_transaction_shape")

def _old_absent_fresh(session,old):
    require(type(old["pid"]) is int and old["pid"]>0,"f4_old_pid_shape")
    require(session.value("WITH cleared AS MATERIALIZED (SELECT pg_stat_clear_snapshot()) SELECT to_jsonb(count(*)) FROM cleared")==1,
            "f4_stats_refresh_unproved")
    rows=session.rows("SELECT pid,backend_start::text FROM pg_stat_activity WHERE pid="+str(old["pid"]))
    require(type(rows) is list and len(rows)<=1 and all(type(x) is dict and set(x)=={"pid","backend_start"} and
            type(x["pid"]) is int and x["pid"]==old["pid"] and type(x["backend_start"]) is str and
            0<len(x["backend_start"])<128 and x["backend_start"]!=old["backendStart"] for x in rows),"f4_old_backend_still_present")
    return rows

def _prior_observation(ctx):
    session=ctx.open_session()
    try:
        identity=ctx.identity(session);_read_only(session)
        result=_prior_tx(ctx,session,identity)
        session.tag("COMMIT","COMMIT");session.close();ctx.assert_current()
        return result
    finally:
        if not session.closed:session.abandon()

def _reconcile(ctx):
    value=ctx.current_plan();p=plan._load(value)
    require(p["status"]=="unknown" and type(p["backend"]) is dict,"f4_extension_unknown_backend_unproved")
    old=p["backend"];binding=p["binding"]
    session=ctx.open_session()
    try:
        identity=ctx.identity(session)
        require(identity["pid"]!=old["pid"] and identity["backendStart"]!=old["backendStart"],"f4_observer_not_independent")
        # Observe old backend absence before taking any repeatable-read
        # snapshot: a backend disappearing only after the snapshot cannot
        # authorize a stale prior-only readback. Recheck within and after.
        _old_absent_fresh(session,old);_read_only(session);_old_absent_fresh(session,old)
        rows=_ordinal_rows(session)
        if same(rows,[binding["ordinal1Row"]]):
            prior,obs,match,ref=_prior_tx(ctx,session,identity)
            require(same(ref,binding["priorAttributeVersionsRef"]),"f4_prior_raw_sidecar_changed")
            projection=ref
        elif type(p["expected"]) is dict and same(rows,[binding["ordinal1Row"],p["expected"]["ordinal2Row"]]):
            rows,obs,match,ref=_common_evolved(ctx,session,identity)
            require(same(ref,p["expected"]["evolvedAttributeVersionsRef"]),"f4_expected_raw_sidecar_changed")
            lineage=qualification.verify_evolved_raw_lineage(obs,binding["priorAttributeVersionsRef"],ref)
            projection=lineage["oldAttributeProjectionRef"]
        else:
            raise f.Blocked("f4_extension_native_outcome_unproved")
        observed=_old_absent_fresh(session,old);ctx.verify_identity(session,identity)
        payload={"attempt":p["attempt"],"bindingDigest":p["bindingDigest"],"oldBackend":old,"observer":identity,
            "oldActivity":observed,"f3Digest":binding["f3Digest"],"nativeTargetDigest":binding["nativeTargetDigest"],
            "ordinalRows":rows,"catalogSha256":match.semantic_sha256,"initialProjectionSha256":match.initial_projection_sha256,
            "qualificationManifestSha256":qualification.MANIFEST_SHA256,"attributeVersionsRef":ref,"oldAttributeProjectionRef":projection}
        session.tag("COMMIT","COMMIT");session.close();ctx.assert_current()
        resolved=plan.classify_readback(value,p["attempt"],payload)
        # A verified durable cursor is produced only here, after the genuine
        # independent actual native readback and old backend absence.
        ctx.persist(resolved)
        return copy(ctx.state["f4Extension"])
    finally:
        if not session.closed:session.abandon()

def _run_reserved(ctx):
    value=ctx.current_plan();p=plan._load(value)
    require(p["status"]=="reserved","f4_extension_not_reserved")
    attempt=p["attempt"];binding=p["binding"];session=None
    try:
        session=ctx.open_session();identity=ctx.identity(session)
        value=plan.record_started(value,attempt,identity)
        ctx.persist(value) # durable native backend before BEGIN or mutating SQL
        session.tag("BEGIN","BEGIN")
        session.tag("LOCK TABLE boardroom_fresh_internal.fresh_schema_migrations IN EXCLUSIVE MODE NOWAIT","LOCK TABLE")
        ordinal1,prior,prior_match,prior_ref=_prior_tx(ctx,session,identity,lock=True)
        require(same(ordinal1,binding["ordinal1Row"]) and same(prior_ref,binding["priorAttributeVersionsRef"]) and
                prior_match.semantic_sha256==binding["predecessorCatalogSha256"],"f4_extension_prior_changed")
        ctx.assert_current();ctx.verify_identity(session,identity)
        require(session.exchange(ctx.static.sql_bytes.decode("utf-8"))==DDL_TAGS,"f4_extension_ddl_tags")
        session.tag("INSERT INTO boardroom_fresh_internal.fresh_schema_migrations (version,name,sql_sha256,applied_at) VALUES (2,"+
            s.quote(ctx.static.name)+","+s.quote(ctx.static.sql_sha256)+",clock_timestamp())","INSERT 0 1")
        rows,obs,match,ref=_common_evolved(ctx,session,identity)
        require(same(rows[0],binding["ordinal1Row"]), "f4_original_ordinal_changed")
        # Exact same allocation old raw values and six new receipt epochs /
        # 21 index attrs, not fixture-specific sidecar values.
        catalog.require_unchanged_ordinal1_attribute_versions(prior,obs)
        lineage=qualification.verify_evolved_raw_lineage(obs,prior_ref,ref)
        expected={"ordinal2Row":rows[1],"catalogSha256":match.semantic_sha256,
            "initialProjectionSha256":match.initial_projection_sha256,
            "qualificationManifestSha256":qualification.MANIFEST_SHA256,
            "evolvedAttributeVersionsRef":ref,"oldAttributeProjectionRef":lineage["oldAttributeProjectionRef"]}
        value=plan.expect_commit(value,attempt,expected)
        ctx.persist(value) # exact expected semantic and raw digest BEFORE native COMMIT
        ctx.assert_current();ctx.verify_identity(session,identity)
        session.tag("COMMIT","COMMIT")
        session.close();session=None
    except s._LedgerUnproved:
        if session is not None and not session.closed:session.abandon()
        raise
    except Exception:
        if session is not None and not session.closed:session.abandon()
        # A missing/failed reply is never presumed a rollback; the actual
        # prior/evolved outcome can be proved only by independent readback.
    current=ctx.current_plan()
    stage=plan._load(current)
    require(stage["status"] in {"reserved","started","commit-pending"},"f4_extension_attempt_changed")
    ctx.persist(plan.mark_unknown(current,attempt))
    result=_reconcile(ctx)
    if result["state"]=="verified":
        return result
    raise f.Blocked("f4_extension_prior_proved_explicit_retry_required")

def extend(ledger,provider,node,request):
    """First explicit owned extension. No automatic retry or ordinary route."""
    ctx=_Context(ledger,provider,node,request)
    require("f4Extension" not in ctx.state,"f4_extension_already_started")
    _capacity(ctx.state)
    ordinal,obs,_,_=_prior_observation(ctx)
    binding=plan.binding_from_f3_values(ctx.state,ordinal,obs)
    value=plan.reserve(plan.initial(binding))
    ctx.persist(value) # immutable prior proof and reserve before any DDL
    return _run_reserved(ctx)

def reconcile(ledger,provider,node,request):
    """Explicit unknown readback only; never runs DDL or COMMIT again."""
    ctx=_Context(ledger,provider,node,request)
    value=ctx.current_plan();p=plan._load(value)
    # Explicit recovery from a durable interrupted stage. A reserved cursor
    # lacking actual native identity cannot prove absence and remains blocked.
    if p["status"] in {"reserved","started","commit-pending"}:
        ctx.persist(plan.mark_unknown(value,p["attempt"]))
    return _reconcile(ctx)

def resume(ledger,provider,node,request):
    """Explicit same-binding retry only after positively proved prior."""
    ctx=_Context(ledger,provider,node,request)
    value=ctx.current_plan();p=plan._load(value)
    require(p["status"]=="prior-candidate","f4_extension_prior_proof_required")
    ordinal,obs,match,ref=_prior_observation(ctx)
    b=p["binding"]
    require(same(ordinal,b["ordinal1Row"]) and match.semantic_sha256==b["predecessorCatalogSha256"] and
            same(ref,b["priorAttributeVersionsRef"]),"f4_extension_prior_changed")
    # Genuine native prior re-observed; existing attempt history preserved.
    ctx.persist(plan.reserve(value))
    return _run_reserved(ctx)
