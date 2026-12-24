"""Private evolved PG source reobserver, not a management/authority issuer.

Only the exact reviewed F1 native test provider and a held allocator Ledger
can open a fixed internal read-only observer. No caller DSN, SQL, serialized
witness, public route or app/Run capability. The future mutation controller
must integrate the same synchronization and its own authenticated owner /
current attempt / real bound native transport. Until that integration is
qualified the C-facing mutation admission below is explicitly unavailable.
"""
from dataclasses import dataclass
import json
import threading

import fresh_pg_allocator as f
import fresh_pg_schema as s
import fresh_pg_activation as a
from fresh_pg_native_test_provider import NativeTestProvider
import fresh_pg_native_test_provider as native_provider
import fresh_pg_config_extension_plan as plan
import fresh_pg_config_catalog_qualification as qualification
import fresh_pg_config_extension_catalog as catalog

EXTENSION_CONTRACT = "FreshPgConfigExtension/r1"
RECEIPT_REF = "FreshConfigSchemaExtensionReceiptRef/r1"
BASE_KEYS = frozenset(("allocationGeneration","allocationNonce","contract","createReplies","f2",
    "f2Transport","f3","installationId","intent","pending","provider","requestDigest",
    "reservation","state","steps","f4Extension"))
JOURNAL_KEY = "f4MutationAttempts"
CURSOR_KEYS = frozenset(("contract","state","pending","binding","bindingDigest","plan","planDigest","receipt","receiptRef"))

def require(ok,code="fresh_config_evolved_scope_blocked"):
    if not ok: raise f.Blocked(code)

def _same(left,right):
    return f.canonical(left)==f.canonical(right)

def immutable_base_digest(state):
    """All actual F1–F4 source bytes except the one mutable C journal."""
    require(type(state) is dict and set(state) in (BASE_KEYS,BASE_KEYS|{JOURNAL_KEY}),"f4_immutable_base_shape")
    return f.digest({k:v for k,v in state.items() if k!=JOURNAL_KEY})

def _cursor(cursor):
    """Exact durable value contract only; no native origin from serialized data."""
    require(type(cursor) is dict and set(cursor)==CURSOR_KEYS and
            cursor["contract"]==EXTENSION_CONTRACT and cursor["state"]=="verified" and cursor["pending"] is None,
            "f4_verified_cursor_required")
    p=plan.DetachedPlan(plan.canonical(cursor["plan"]))
    checked=plan._load(p)
    require(checked["status"]=="verified-candidate" and
            cursor["planDigest"]==f.digest(cursor["plan"]) and
            _same(cursor["binding"],checked["binding"]) and cursor["bindingDigest"]==checked["bindingDigest"],
            "f4_extension_plan_changed")
    expected=plan.candidate_receipt(p)
    raw=f.canonical(expected)
    ref={"contract":RECEIPT_REF,"sha256":f.digest(expected),"bytes":len(raw)}
    require(_same(cursor["receipt"],expected) and _same(cursor["receiptRef"],ref),"f4_extension_receipt_changed")
    return checked["binding"],expected,ref,checked["readback"]

def _local_state(state):
    require(type(state) is dict and state.get("state")=="complete" and state.get("pending") is None,
            "f4_held_allocation_required")
    base_digest=immutable_base_digest(state)
    binding,receipt,receipt_ref,readback=_cursor(state["f4Extension"])
    base=a._binding(state)
    c=state["f3"]
    require(type(c) is dict and c["contract"]==a.CONTRACT and c["state"]=="committed" and c["pending"] is None and
            _same(c["binding"],base) and c["bindingDigest"]==f.digest(base) and
            not any(k in c for k in ("cancelFence","cancelFenceDigest","cleanup","locatorPending")),
            "f4_original_f3_changed")
    committed=a._validate_gate(state,c["committed"])
    require(committed["state"]=="committed" and committed["owner"]=="fresh-profile","f4_original_gate_changed")
    locator=a._locator(state,committed)
    saved=c["locator"]
    require(type(saved) is dict and set(saved)=={"body","sha256","bytes","marker"} and
            _same(saved["body"],locator) and saved["sha256"]==f.digest(locator) and
            type(saved["bytes"]) is int and saved["bytes"]==len(f.canonical(locator)),
            "f4_original_locator_changed")
    native=state["reservation"]["facts"]["pg"]["native"]
    native_expected={key:native[key] for key in plan.NATIVE_FIELDS if key not in ("encoding","replicationRole")}
    native_expected.update(encoding="UTF8",replicationRole="origin")
    expected={
        "installationId":base["installationId"],"requestId":base["requestId"],
        "allocationGeneration":base["allocationGeneration"],"f3Digest":f.digest(c),
        "provenanceRef":locator["provenanceRef"],"targetRefDigest":base["targetRefDigest"],
        "rootReceiptRef":locator["rootReceiptRef"],"locatorDigest":saved["sha256"],
        "predecessorCommonManifestDigest":base["commonManifestDigest"],
        "predecessorFreshManifestDigest":base["freshManifestDigest"],
        "nativeTargetDigest":state["f2"]["nativeTargetDigest"],"nativeExpected":native_expected}
    require(all(_same(binding[k],v) for k,v in expected.items()),"f4_extension_ancestry_changed")
    require(receipt["qualificationManifestSha256"]==qualification.MANIFEST_SHA256,"f4_qualification_manifest_changed")
    return base_digest,receipt,receipt_ref,readback

class _RootReadback:
    """Use only the released F3 descriptor-relative root/locator primitives."""
    def __init__(self,scope,state):
        self.scope=scope
        self.state=state
        self.provider=scope.provider
    def assert_token(self):
        self.scope.assert_token()

_PRIVATE=object()

@dataclass(frozen=True)
class EvolvedSourceObservation:
    """Private read-only observation result; NOT permission to mutate."""
    body_bytes: bytes
    native_qualified: bool=False

class EvolvedLiveScope:
    def __init__(self,key,ledger,provider,node,request):
        require(key is _PRIVATE and type(ledger) is f.Ledger and type(provider) is NativeTestProvider and
                type(node) is s._VerifiedNodeTool and ledger.root==provider.base/"ledger","f4_exact_held_provider_required")
        self.ledger,self.provider,self.node=ledger,provider,node
        self.request=f.request_id(request)
        self.token=ledger.acquisition_token
        # Standalone source observer only. Future C integration MUST use one
        # shared controller synchronization, not a parallel independent lock.
        # No C-facing issue/admission function is enabled here.
        self._sync=threading.RLock()
        self.base_digest=None
        self.receipt_bytes=None
        self.initial_observation=None
        self.refresh()
    def assert_token(self):
        s._assert_acquisition(self.ledger,self.token)
    def refresh(self):
        # Whole-state equality is required only for the released provider's
        # short actual observation on the freshly read ledger state. Never
        # keep that whole mutable snapshot as a long-lived expected state.
        with self._sync:
            self.assert_token()
            state=self.ledger.read(self.request)
            require(type(state) is dict and state["intent"]["requestId"]==self.request,"f4_held_state_missing")
            try:
                base_digest,receipt,ref,readback=_local_state(state)
            except (KeyError,TypeError,ValueError,AttributeError):
                raise f.Blocked("f4_local_state_unproved") from None
            if self.base_digest is None:
                self.base_digest=base_digest
                self.receipt_bytes=f.canonical(receipt)
            require(base_digest==self.base_digest and f.canonical(receipt)==self.receipt_bytes,
                    "f4_immutable_base_changed")
            self.provider.verify_live_for_f2(self.ledger,state)
            self.assert_token()
            a._root_verify(_RootReadback(self,state))
            require(_same(self.ledger.read(self.request),state),"f4_latest_state_changed_during_provider_proof")
            self.assert_token()
            return state,receipt,ref,readback
    def _connection_facts(self):
        """Private provider-derived endpoint/credential identity, no secret read.

        Future exact C transport can consume this only under the same
        controller lock and its independent owner/attempt admission. It is
        not a general DSN or SQL/password interface.
        """
        with self._sync:
            state,_,_,_=self.refresh()
            path=self.provider.path(state)/"pgpass"
            expected=state["reservation"]["facts"]["credential"]
            require(type(expected) is dict and set(expected)=={"file","sha256"} and
                    _same(native_provider.fact(path,False),expected["file"]) and
                    native_provider.sha(path)==expected["sha256"],"f4_provider_credential_changed")
            self.assert_token()
            return {"host":"127.0.0.1","port":self.provider.port,"database":native_provider.DB,
                    "role":native_provider.ROLE,"privatePassfile":path,
                    "credentialIdentity":f.canonical(expected)}
    def open_session(self):
        # Hold short source synchronization through exact provider invocation.
        # Release it before ANY native transaction or row lock is acquired.
        with self._sync:
            state,_,_,_=self.refresh()
            session=s._Session(self.provider,self.ledger,state)
            self.assert_token()
            return session
    def verify_tx(self,session,identity):
        require(type(session) is s._Session and session.ledger is self.ledger and session.acquisition is self.token,
                "f4_native_session_binding")
        state,receipt,ref,_=self.refresh()
        require(session.value("SELECT to_jsonb(current_setting('transaction_read_only'))")=="on" and
                session.value("SELECT to_jsonb(current_setting('transaction_isolation'))")=="repeatable read",
                "f4_observer_transaction_shape")
        require(_same(s._identity(session,state),identity),"f4_native_identity_changed")
        # Do not call F3 _Context.verify_tx or F2 ordinal1 comparator on an
        # evolved target. Verify their original components separately, plus
        # the independently qualified evolved catalog and raw sidecar.
        frozen,guards,_foundation=s._source(self.node)
        session.tag("SET LOCAL search_path=boardroom_fresh","SET")
        roster=s._prefix(session,frozen["migrations"],25)
        guard=s._guard(session,frozen,guards,self.node,25,False)
        dbid=s._v18(session,guard)
        ns=s._namespace(session)
        for name in ("config_authority","config_activation_receipts","legacy_config_captures"):
            require(session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh."+name)==0,
                    "f4_historical_authority_present")
        common=f.digest({"contract":"FreshCommonSchema/r1","roster":roster,
            "ledgerDdlSha256":s.sha(frozen["ledgerDdl"].encode()),"guardDigest":guard})
        target=state["f2"]["nativeTarget"]
        require(_same(s._bind_target(state,identity,ns,dbid,common,target["freshManifestDigest"]),target),
                "f4_original_native_target_changed")
        require(_same(a._validate_gate(state,a._gate_rows(session,False)),state["f3"]["committed"]),
                "f4_original_native_gate_changed")
        ordinal=session.rows("SELECT version,name,sql_sha256,applied_at::text FROM boardroom_fresh_internal.fresh_schema_migrations ORDER BY version")
        require(_same(ordinal,[receipt["ordinal1Row"],receipt["ordinal2Row"]]),"f4_native_ordinal_rows_changed")
        session.tag("SET LOCAL search_path=pg_catalog","SET")
        raw={};charged=0
        for key,query in catalog.QUERIES.items():
            # _Session's fixed raw frame budget limits every result at the
            # transport. Cumulative compact bytes are additionally bounded.
            rows=session.rows(query)
            charged+=len(catalog.canonical(rows))
            require(charged<=catalog.MAX_BYTES,"f4_catalog_transport_budget")
            raw[key]=rows
        observation=catalog.observe_detached(raw)
        lineage=qualification.verify_evolved_raw_lineage(observation,
                    receipt["priorAttributeVersionsRef"],receipt["evolvedAttributeVersionsRef"])
        require(_same(lineage["oldAttributeProjectionRef"],receipt["oldAttributeProjectionRef"]) and
                lineage["qualificationManifestSha256"]==receipt["qualificationManifestSha256"] and
                observation.sha256==receipt["evolvedCatalogSha256"],"f4_evolved_lineage_changed")
        require(_same(s._identity(session,state),identity),"f4_native_identity_changed")
        self.refresh()
        return {"contract":"FreshConfigEvolvedSourceObservation/r1","nativeIdentity":identity,
            "immutableBaseDigest":self.base_digest,"extensionReceiptRef":ref,
            "qualificationManifestSha256":receipt["qualificationManifestSha256"],
            "evolvedCatalogSha256":observation.sha256,"initialProjectionSha256":receipt["initialProjectionSha256"],
            "priorAttributeVersionsRef":receipt["priorAttributeVersionsRef"],
            "oldAttributeProjectionRef":lineage["oldAttributeProjectionRef"],
            "evolvedAttributeVersionsRef":lineage["evolvedAttributeVersionsRef"],
            "nativeTargetDigest":receipt["nativeTargetDigest"],"nativeQualified":False}
    def observe_current(self):
        """Fresh read-only native source observation, not business permission."""
        session=self.open_session()
        try:
            state,_,_,readback=self.refresh()
            identity=s._identity(session,state)
            # Independently re-establish prior ordinal2 writer absence from
            # the exact persisted plan's native identity. A different C
            # mutation backend is not accepted as an argument here.
            old=readback["oldBackend"]
            require(identity["pid"]!=old["pid"] and identity["backendStart"]!=old["backendStart"],
                    "f4_ordinal_backend_reused")
            session.tag("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY","BEGIN")
            require(session.value("SELECT to_jsonb(current_setting('transaction_read_only'))")=="on" and
                    session.value("SELECT to_jsonb(current_setting('transaction_isolation'))")=="repeatable read",
                    "f4_observer_transaction_shape")
            self._old_absent_fresh(session,old)
            body=self.verify_tx(session,identity)
            self._old_absent_fresh(session,old)
            require(_same(s._identity(session,state),identity),"f4_native_identity_changed")
            session.tag("COMMIT","COMMIT")
            session.close()
            self.refresh()
            return EvolvedSourceObservation(f.canonical(body))
        finally:
            if not session.closed:session.abandon()
    @staticmethod
    def _old_absent_fresh(session,old):
        # Clear statistics observation cache before each absence read.
        require(session.value("WITH cleared AS MATERIALIZED (SELECT pg_stat_clear_snapshot()) SELECT to_jsonb(count(*)) FROM cleared")==1,
                "f4_stats_refresh_unproved")
        s._old_absent(session,old)

def _open_evolved_scope(ledger,provider,node,request):
    """Private exact held allocation source observer, no business issuer."""
    scope=EvolvedLiveScope(_PRIVATE,ledger,provider,node,request)
    # The factory cannot return even a source scope based only on the
    # durable serialized cursor. Require actual full read-only native proof.
    scope.initial_observation=scope.observe_current()
    return scope

def require_live_mutation_scope(*_args,**_kwargs):
    # The actual shared controller/owner/parameter-bound transport proof is
    # not yet composed. Never promote a read-only observation or caller bytes.
    raise f.Blocked("fresh_config_live_management_scope_unqualified")
