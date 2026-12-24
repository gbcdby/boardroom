"""Private F2 schema preparation prototype for reviewed native test profile.

No CLI, arbitrary DSN, public SQL API, root marker, gate row, authority, or
startup. Ledger is the already-held F1 ledger. Unknown commits are read back
only, never re-executed automatically. Native test profile is not production.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import stat
import subprocess
import time

import fresh_pg_allocator as f
from fresh_pg_schema_foundation import load_foundation_source
from fresh_pg_foundation_catalog import QUERIES, compare

HERE = Path(__file__).resolve().parent
COMMON_ROSTER_SHA = "1f11d73def54332c3777f5d6bbc7c69c7ee07fb2d64ce4d958e4a88e0e73ea85"
COMMON_EXPORT_SHA = "1e706e728066360fffff80fcfccca52d57c56fef6b234860e492abb1db321c61"
GUARDS_SHA = "6c350be0422ecaca8583ebb0d25aea199b4d1fffc33b4571eee790d48f428205"
MAX_FRAME = 2 * 1024 * 1024
COMMON = "boardroom_fresh"
FRESH = "boardroom_fresh_internal"
PROFILE = "native-linux-amd64-pg16.16-test-r1"

def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def need(ok, reason="fresh_schema_blocked"):
    f.need(ok, reason)

def quote(value):
    need(type(value) is str and "\0" not in value)
    return "'" + value.replace("'", "''") + "'"

def _json(raw):
    def pairs(items):
        out={}
        for k,v in items:
            need(k not in out,"duplicate_json_field")
            out[k]=v
        return out
    try:
        return json.loads(raw,object_pairs_hook=pairs,parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except (ValueError,UnicodeError,TypeError):
        raise f.Blocked("schema_frame_invalid") from None

NODE_SHA256="a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01"
NODE_SOURCE_PINS_SHA="6716fe246d916cb3a85df0eb9e728aea0e639d2c85ced8e8ab7d624c5f39c026"
NODE_VERSION=b"v24.22.3\n"

def _regular_fingerprint(path,mode=None):
    need(path.is_absolute() and path.resolve()==path,"source_path_unproved")
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,"rb") as stream:
        st=os.fstat(stream.fileno())
        need(stat.S_ISREG(st.st_mode) and st.st_nlink==1 and st.st_uid==os.getuid() and
            st.st_gid==os.getgid() and not stat.S_IMODE(st.st_mode)&0o022 and
            (mode is None or stat.S_IMODE(st.st_mode)==mode),"source_file_unproved")
        fingerprint=(st.st_dev,st.st_ino,st.st_uid,st.st_gid,stat.S_IMODE(st.st_mode),st.st_nlink,st.st_size)
        digest=hashlib.file_digest(stream,"sha256").hexdigest()
        after=os.fstat(stream.fileno())
        named=path.stat(follow_symlinks=False)
        need((after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns)==
             (st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns) and
             (named.st_dev,named.st_ino)==(after.st_dev,after.st_ino),"source_file_changed")
        return fingerprint,digest

class _VerifiedNodeTool:
    """Internal exact reviewed runtime, never a user-supplied executable."""
    __slots__=("path","identity")
    def __init__(self,path):
        self.path=Path(path)
        need(self.path.parts[-3:]==("node-v24.22.3-linux-x64","bin","node"),"node_pin_required")
        self.identity,digest=_regular_fingerprint(self.path,0o755)
        need(digest==NODE_SHA256,"node_pin_changed")
        r=subprocess.run([str(self.path),"--version"],capture_output=True,timeout=5,
            env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","LC_ALL":"C.UTF-8","HOME":str(HERE)})
        need(r.returncode==0 and not r.stderr and r.stdout==NODE_VERSION,"node_version_mismatch")
        self.check()
    def check(self):
        need(_regular_fingerprint(self.path,0o755)==(self.identity,NODE_SHA256),"node_pin_changed")

def _source_fingerprints():
    pins=(HERE/"fresh_pg_node_source_pins.json").read_bytes()
    need(sha(pins)==NODE_SOURCE_PINS_SHA,"node_source_pin_manifest")
    expected=_json(pins)
    root=HERE.parent
    result={}
    for name,digest in expected.items():
        path=root/name
        actual=_regular_fingerprint(path)
        need(actual[1]==digest,"node_source_changed")
        result[name]=actual[0]
    return result

def _node(tool,filename,arguments=(),raw=None):
    need(type(tool) is _VerifiedNodeTool and filename in ("fresh_pg_common_source.ts","fresh_pg_guard_plan.ts","fresh_pg_guard_trigger.ts"),"node_pin_required")
    tool.check()
    before=_source_fingerprints()
    try:
        r=subprocess.run([str(tool.path),str(HERE/filename),*arguments],input=raw,
            capture_output=True,cwd=HERE.parent,env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","LC_ALL":"C.UTF-8",
            "HOME":str(HERE)},timeout=15)
    except (OSError,subprocess.TimeoutExpired):
        raise f.Blocked("pure_source_unavailable") from None
    finally:
        tool.check()
        need(_source_fingerprints()==before,"node_source_changed")
    need(r.returncode==0 and not r.stderr and len(r.stdout)<=MAX_FRAME,"pure_source_failed")
    return r.stdout

def _source(node):
    roster=(HERE/"fresh_pg_common_roster.json").read_bytes()
    guards=(HERE/"fresh_pg_common_guard_expected.json").read_bytes()
    export=_node(node,"fresh_pg_common_source.ts")
    need((sha(roster),sha(guards),sha(export))==(COMMON_ROSTER_SHA,GUARDS_SHA,COMMON_EXPORT_SHA),"common_source_changed")
    result=_json(export)
    rows=result["migrations"]
    need([r["version"] for r in rows]==list(range(1,26)))
    need([{k:v for k,v in r.items() if k!="sql"} for r in rows]==_json(roster),"common_roster_changed")
    for row in rows:
        need(sha(row["sql"].encode())==row["sha256"] and row["checksum"]==row["sha256"][:16])
    return result,_json(guards),load_foundation_source()

class _Session:
    # This is a private source executor, not a user-supplied SQL API. All call
    # sites below are fixed literals, exact pinned source SQL or validated
    # deterministic guard SQL emitted by the pure shared helper.
    def __init__(self, provider,ledger,state):
        need(type(ledger) is f.Ledger,"native_ledger_required")
        self.ledger=ledger
        self.acquisition=ledger.acquisition_token
        argv,env=provider.private_psql_invocation(ledger,state)
        ledger.assert_acquisition(self.acquisition)
        # Provider holds exact same F1 scope before providing these args.
        self.p=subprocess.Popen(argv,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,bufsize=0)
        for pipe in (self.p.stdin,self.p.stdout,self.p.stderr):
            os.set_blocking(pipe.fileno(),False)
        self.stdout=b""
        self.closed=False

    def exchange(self,sql):
        _assert_acquisition(self.ledger,self.acquisition)
        need(not self.closed and not self.stdout and type(sql) is str)
        nonce=("BR_F2_"+secrets.token_hex(24)).encode()
        data=sql.rstrip().encode()+b";\n\\echo "+nonce+b"\n"
        need(len(data)<=MAX_FRAME)
        end=time.monotonic()+35
        try:
            with selectors.DefaultSelector() as select:
                select.register(self.p.stdout,selectors.EVENT_READ,"out")
                select.register(self.p.stderr,selectors.EVENT_READ,"err")
                select.register(self.p.stdin,selectors.EVENT_WRITE,"in")
                while True:
                    remaining=end-time.monotonic()
                    need(remaining>0,"schema_frame_timeout")
                    events=select.select(remaining)
                    need(bool(events),"schema_frame_timeout")
                    for key,_ in events:
                        if key.data=="in":
                            n=os.write(key.fd,data); data=data[n:]
                            if not data:select.unregister(self.p.stdin)
                        else:
                            chunk=os.read(key.fd,65536)
                            need(bool(chunk),"schema_frame_eof")
                            need(key.data=="out","schema_psql_stderr")
                            self.stdout+=chunk
                            need(len(self.stdout)<=MAX_FRAME,"schema_frame_budget")
                    marker=b"\n"+nonce+b"\n"
                    if self.stdout==nonce+b"\n":
                        need(not data,"schema_frame_truncated")
                        self.stdout=b""
                        _assert_acquisition(self.ledger,self.acquisition)
                        return []
                    if marker in self.stdout:
                        raw,tail=self.stdout.split(marker,1)
                        need(not tail and not data and b"\r" not in raw,"schema_frame_trailing")
                        self.stdout=b""
                        _assert_acquisition(self.ledger,self.acquisition)
                        return raw.decode("utf-8","strict").split("\n")
        except (OSError,UnicodeError,ValueError):
            raise f.Blocked("schema_frame_unknown") from None

    def tag(self,sql,tag):
        need(self.exchange(sql)==[tag],"schema_command_tag")

    def value(self,sql):
        rows=self.exchange(sql)
        need(len(rows)==1,"schema_typed_frame")
        return _json(rows[0])

    def rows(self,sql):
        val=self.value("SELECT coalesce(jsonb_agg(q),'[]'::jsonb) FROM ("+sql+") q")
        need(type(val) is list and len(val)<=16384,"schema_rows_invalid")
        return val

    def close(self):
        _assert_acquisition(self.ledger,self.acquisition)
        need(not self.closed)
        try:
            os.write(self.p.stdin.fileno(),b"\\q\n")
            self.p.stdin.close()
            end=time.monotonic()+10
            with selectors.DefaultSelector() as select:
                for pipe in (self.p.stdout,self.p.stderr):select.register(pipe,selectors.EVENT_READ)
                while select.get_map():
                    remaining=end-time.monotonic()
                    need(remaining>0,"schema_exit_timeout")
                    events=select.select(remaining)
                    need(bool(events),"schema_exit_timeout")
                    for key,_ in events:
                        need(os.read(key.fd,65536)==b"","schema_exit_trailing")
                        select.unregister(key.fd)
            need(self.p.wait(timeout=max(.1,end-time.monotonic()))==0,"schema_exit_failed")
            self.closed=True
            _assert_acquisition(self.ledger,self.acquisition)
        except (OSError,subprocess.TimeoutExpired):
            raise f.Blocked("schema_exit_unknown") from None
        finally:
            if self.closed:
                self.p.stdout.close(); self.p.stderr.close()

    def abandon(self):
        # Stop only own psql process; never assume server transaction outcome.
        if self.p.poll() is None:
            self.p.kill();self.p.wait(timeout=10)
        for pipe in (self.p.stdin,self.p.stdout,self.p.stderr):pipe.close()
        self.closed=True

IDENTITY_SQL="""SELECT jsonb_build_object('pid',pg_backend_pid(),'backendStart',(SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid()),'systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),'database',current_database(),'databaseOid',(SELECT oid FROM pg_database WHERE datname=current_database()),'databaseOwner',(SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()),'currentUser',current_user,'sessionUser',session_user,'serverVersionNum',current_setting('server_version_num')::int,'dataDirectory',current_setting('data_directory'),'listenAddresses',current_setting('listen_addresses'),'socket',current_setting('unix_socket_directories'),'fsync',current_setting('fsync'),'address',host(inet_server_addr()),'port',inet_server_port(),'encoding',current_setting('server_encoding'),'replicationRole',current_setting('session_replication_role'))"""
def _identity(session,state):
    value=session.value(IDENTITY_SQL)
    expected=state["reservation"]["facts"]["pg"]["native"]
    fields=("systemIdentifier","database","databaseOid","databaseOwner","currentUser","sessionUser","serverVersionNum",
            "dataDirectory","listenAddresses","socket","fsync","address","port")
    need(type(value) is dict and set(value)==set(fields)|{"pid","backendStart","encoding","replicationRole"} and
        all(value[k]==expected[k] for k in fields) and value["encoding"]=="UTF8" and value["replicationRole"]=="origin" and
        type(value["pid"]) is int and 0<value["pid"]<2**31 and type(value["backendStart"]) is str and
        0<len(value["backendStart"])<128,"schema_native_identity")
    return value

def _old_absent(session,previous):
    # Strongly bind old backend PID+start rather than PID alone.
    need(type(previous["pid"]) is int and previous["pid"]>0)
    rows=session.rows("SELECT pid,backend_start::text FROM pg_stat_activity WHERE pid="+str(previous["pid"]))
    need(all(type(x) is dict and set(x)=={"pid","backend_start"} and x["pid"]==previous["pid"] and
        type(x["backend_start"]) is str and bool(x["backend_start"]) and x["backend_start"]!=previous["backendStart"] for x in rows),"old_backend_still_present")

class _LedgerUnproved(f.Blocked):
    pass

def _assert_acquisition(ledger,token):
    try:ledger.assert_acquisition(token)
    except Exception:raise _LedgerUnproved("ledger_acquisition_changed") from None

def _persist(ledger,state,acquisition):
    request=state["intent"]["requestId"]
    try:
        _assert_acquisition(ledger,acquisition)
        ledger.write(request,state)
        _assert_acquisition(ledger,acquisition)
        need(ledger.read(request)==state,"schema_ledger_readback")
    except Exception:
        # A possibly durable write is not overwritten with mutable local
        # state. No later SQL or repair is attempted under this invocation.
        raise _LedgerUnproved("schema_ledger_durability_unproved") from None

def verify_transport(ledger,state,provider):
    # No serialized proof issuance. The caller must own held F1 ledger and
    # exact reviewed provider object. This is only a read-only transport test.
    from fresh_pg_native_test_provider import NativeTestProvider
    need(type(provider) is NativeTestProvider and type(ledger) is f.Ledger and state["provider"]["profile"]==PROFILE and state["provider"]["testOnly"] is True and
        ledger.read(state["intent"]["requestId"])==state and state["state"]=="complete" and
        "f2Transport" not in state and "f2" not in state,"schema_transport_not_fresh")
    acquisition=ledger.acquisition_token
    provider.verify(state)
    _assert_acquisition(ledger,acquisition)
    state["f2Transport"]={"contract":"FreshPgTransport/r1","state":"transport-started","reservationDigest":f.digest(state["reservation"])}
    _persist(ledger,state,acquisition)
    session=None
    try:
        session=_Session(provider,ledger,state); identity=_identity(session,state)
        session.tag("BEGIN READ ONLY","BEGIN")
        need(session.value("SELECT to_jsonb(current_setting('transaction_read_only'))")=="on")
        need(_identity(session,state)==identity)
        session.tag("COMMIT","COMMIT");session.close();session=None
        session=_Session(provider,ledger,state); after=_identity(session,state)
        need(after!=identity);_old_absent(session,identity);session.close();session=None
        state["f2Transport"].update(state="transport-verified",identity=identity,readback=after)
        _persist(ledger,state,acquisition)
        provider.verify_live_for_f2(ledger,state)
        _assert_acquisition(ledger,acquisition)
    except _LedgerUnproved:
        if session is not None:session.abandon()
        raise
    except Exception:
        if session is not None:session.abandon()
        state["f2Transport"]["state"]="transport-unknown"
        _persist(ledger,state,acquisition)
        raise f.Blocked("schema_transport_unknown") from None

def _ledger_shape(session):
    rows=session.rows("""SELECT attnum,attname,format_type(atttypid,atttypmod) AS type,attnotnull,
        attidentity,attgenerated,atthasdef FROM pg_attribute
        WHERE attrelid='boardroom_fresh.schema_migrations'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum""")
    expected=[
        {"attnum":1,"attname":"version","type":"integer","attnotnull":True,"attidentity":"d","attgenerated":"","atthasdef":False},
        {"attnum":2,"attname":"name","type":"text","attnotnull":True,"attidentity":"","attgenerated":"","atthasdef":False},
        {"attnum":3,"attname":"checksum","type":"text","attnotnull":True,"attidentity":"","attgenerated":"","atthasdef":False},
        {"attnum":4,"attname":"applied_at","type":"timestamp with time zone","attnotnull":True,"attidentity":"","attgenerated":"","atthasdef":False}]
    need(rows==expected,"common_ledger_shape")
    need(session.rows("""SELECT contype,conkey,convalidated,condeferrable,condeferred
        FROM pg_constraint WHERE conrelid='boardroom_fresh.schema_migrations'::regclass""")==
        [{"contype":"p","conkey":[1],"convalidated":True,"condeferrable":False,"condeferred":False}],"common_ledger_primary")
    need(session.value("SELECT to_jsonb(pg_get_serial_sequence('boardroom_fresh.schema_migrations','version'))")==
        "boardroom_fresh.schema_migrations_version_seq","common_ledger_identity_sequence")

def _prefix(session,rows,n):
    _ledger_shape(session)
    expected=[{k:r[k] for k in ("version","name","checksum")} for r in rows[:n]]
    observed=session.rows("SELECT version,name,checksum FROM boardroom_fresh.schema_migrations ORDER BY version")
    need(observed==expected,"schema_prefix_mismatch")
    return observed

def _guard(session,source,guards,node,version,install):
    expected=guards[str(version)]
    rows=[session.rows(q) for q in source["guardQueries"]]
    need(rows[0]==expected["tableRows"],"schema_guard_roster")
    input={"contract":"FreshPgGuardCatalog/r1","schema":COMMON,"protocol":1,"install":install,
           "tableRows":rows[0],"functionRows":rows[1],"triggerRows":rows[2]}
    plan=_json(_node(node,"fresh_pg_guard_plan.ts",raw=json.dumps(input,separators=(",",":"),ensure_ascii=False).encode()))
    need(type(plan) is dict and set(plan)=={"contract","createFunction","missingTables","manifestDigest"} and
        plan["contract"]=="FreshPgGuardPlan/r1" and type(plan["createFunction"]) is bool and
        type(plan["missingTables"]) is list and plan["manifestDigest"]==expected["manifestDigest"],"schema_guard_plan")
    table_names=[r["name"] for r in rows[0] if r["name"] not in ("storage_maintenance","storage_source_clients")]
    expected_missing=[t for t in table_names if
        "br_storage_"+hashlib.sha256(t.encode()).hexdigest()[:24]+"_write" not in {r["tgname"] for r in rows[2]}]
    need(plan["createFunction"]==(len(rows[1])==0 and install) and
        plan["missingTables"]==(expected_missing if install else []),"schema_guard_output_mismatch")
    if install:
        if plan["createFunction"]: session.tag(source["guardFunction"],"CREATE FUNCTION")
        for table in plan["missingTables"]:
            need(table in {r["name"] for r in rows[0]},"schema_guard_target")
            sql=_node(node,"fresh_pg_guard_trigger.ts",(table,)).decode().rstrip("\n")
            trigger="br_storage_"+hashlib.sha256(table.encode()).hexdigest()[:24]+"_write"
            ident='"'+table.replace('"','""')+'"'
            exact='CREATE TRIGGER "'+trigger+'" BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON '+ident+' FOR EACH STATEMENT EXECUTE FUNCTION boardroom_storage_write_guard()'
            need(sql==exact,"schema_guard_sql_mismatch")
            session.tag(sql,"CREATE TRIGGER")
        _guard(session,source,guards,node,version,False)
        session.tag("UPDATE storage_maintenance SET guard_manifest_digest="+quote(plan["manifestDigest"])+" WHERE singleton=1","UPDATE 1")
    else:
        need(not plan["createFunction"] and not plan["missingTables"],"schema_guard_incomplete")
    return plan["manifestDigest"]

def _v18(session,guard_digest):
    rows=session.rows("SELECT * FROM boardroom_fresh.storage_maintenance WHERE singleton=1")
    need(len(rows)==1 and type(rows[0].get("database_instance_id")) is str and
         re.fullmatch(r"[0-9a-f]{32}",rows[0]["database_instance_id"]) is not None,"native_v18_mismatch")
    expected={"singleton":1,"database_instance_id":rows[0]["database_instance_id"],
              "control_root_json":None,"mutex_identity_json":None,"fence_epoch":0,"admission":"open",
              "active_migration_id":None,"plan_digest":None,"owner_generation":0,"journal_record_ref":None,
              "journal_digest":None,"journal_sequence":0,"protocol_version":1,"guard_manifest_digest":guard_digest}
    need(rows[0]==expected,"native_v18_mismatch")
    need(session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh.storage_maintenance")==1 and
        session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh.storage_source_clients")==0)
    return rows[0]["database_instance_id"]

def _fresh_structure(session,foundation):
    session.tag("SET LOCAL search_path=pg_catalog","SET")
    raw={name:session.rows(sql) for name,sql in QUERIES.items()}
    semantic=compare(raw)
    # Source-defined supplementary invariants: no hidden extra types, RLS,
    # reloptions, partition/inheritance, generated/default/identity or collation
    # drift. Complete exact native result must be zero unexpected rows.
    need(session.value("""SELECT to_jsonb(count(*)) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='boardroom_fresh_internal' AND (c.relpersistence<>'p' OR c.relrowsecurity OR c.relforcerowsecurity
      OR c.relispartition OR c.reltablespace<>0 OR c.reloptions IS NOT NULL OR c.reloftype<>0)""")==0)
    need(session.value("""SELECT to_jsonb(count(*)) FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid OR c.oid=i.inhparent
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='boardroom_fresh_internal'""")==0)
    need(session.value("""SELECT to_jsonb(count(*)) FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_collation co ON co.oid=a.attcollation
      LEFT JOIN pg_namespace cn ON cn.oid=co.collnamespace WHERE n.nspname='boardroom_fresh_internal'
      AND c.relkind='r' AND a.attnum>0 AND (a.attisdropped OR a.attgenerated<>'' OR a.attidentity<>'' OR
      a.atthasmissing OR a.attstattarget<>-1 OR (a.atttypid='text'::regtype AND (co.collname,cn.nspname) IS DISTINCT FROM ('default','pg_catalog'))
      OR (a.atttypid<>'text'::regtype AND a.attcollation<>0))""")==0)
    types=session.rows("""SELECT t.typname,t.typtype,t.typcategory FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
        WHERE n.nspname='boardroom_fresh_internal' ORDER BY t.typname""")
    expected_types=[{"typname":prefix+name,"typtype":kind,"typcategory":cat}
        for name in ("fresh_installation_gate","fresh_schema_migrations")
        for prefix,kind,cat in (("","c","C"),("_","b","A"))]
    need(sorted(types,key=lambda x:x["typname"])==sorted(expected_types,key=lambda x:x["typname"]),"fresh_types_roster")
    # Namespace membership is not exhausted by pg_class/pg_type/pg_proc.
    # Explicitly reject every namespace-scoped auxiliary object class and
    # unrecognized dependency edge to this namespace. Known physical OIDs
    # are selected from the exact namespace, then validated by comparator.
    for catalog,field in (("pg_collation","collnamespace"),("pg_operator","oprnamespace"),
        ("pg_conversion","connamespace"),("pg_ts_config","cfgnamespace"),("pg_ts_dict","dictnamespace"),
        ("pg_ts_parser","prsnamespace"),("pg_ts_template","tmplnamespace"),("pg_extension","extnamespace"),
        ("pg_opclass","opcnamespace"),("pg_opfamily","opfnamespace"),("pg_statistic_ext","stxnamespace")):
        need(session.value("SELECT to_jsonb(count(*)) FROM "+catalog+" WHERE "+field+
             "=(SELECT oid FROM pg_namespace WHERE nspname='boardroom_fresh_internal')")==0,"fresh_namespace_extra")
    need(session.value("""SELECT to_jsonb(count(*)) FROM pg_depend d WHERE d.refclassid='pg_namespace'::regclass
      AND d.refobjid=(SELECT oid FROM pg_namespace WHERE nspname='boardroom_fresh_internal')
      AND NOT (d.refobjsubid=0 AND d.objsubid=0 AND d.deptype='n' AND (
          (d.classid='pg_class'::regclass AND d.objid IN (SELECT oid FROM pg_class WHERE relnamespace=d.refobjid))
       OR (d.classid='pg_type'::regclass AND d.objid IN (SELECT oid FROM pg_type WHERE typnamespace=d.refobjid))
       OR (d.classid='pg_proc'::regclass AND d.objid IN (SELECT oid FROM pg_proc WHERE pronamespace=d.refobjid))
       OR (d.classid='pg_constraint'::regclass AND d.objid IN (SELECT oid FROM pg_constraint WHERE connamespace=d.refobjid))
      ))""")==0,"fresh_namespace_dependency_unknown")
    rows=session.rows("SELECT version,name,sql_sha256,applied_at::text FROM boardroom_fresh_internal.fresh_schema_migrations")
    need(len(rows)==1 and rows[0]["version"]==1 and rows[0]["name"]==foundation.name and
        rows[0]["sql_sha256"]==foundation.sql_sha256 and type(rows[0]["applied_at"]) is str and
        bool(rows[0]["applied_at"]),"fresh_ordinal_mismatch")
    return f.digest({"contract":"FreshNativeSchemaManifest/r1","ordinal":foundation.ordinal,"sqlSha256":foundation.sql_sha256,
                     "sourceManifestSha256":foundation.manifest_sha256,"catalogSha256":semantic})

def _fresh(session,foundation):
    # F2 gate-empty contract is unchanged. F3 has its own explicit gate
    # state/provenance validation after the same structural observation.
    digest=_fresh_structure(session,foundation)
    need(session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh_internal.fresh_installation_gate")==0,"fresh_gate_not_empty")
    return digest

def _namespace(session):
    rows=session.rows("SELECT oid::text AS oid,pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname='boardroom_fresh'")
    need(len(rows)==1 and re.fullmatch(r"[1-9][0-9]*",rows[0]["oid"]),"common_namespace_missing")
    return rows[0]

def _schema_absent(session):
    need(session.value("""SELECT to_jsonb(count(*)) FROM pg_namespace WHERE nspname IN ('boardroom_fresh','boardroom_fresh_internal')""")==0)
    need(session.value("""SELECT to_jsonb(count(*)) FROM pg_roles WHERE rolname='boardroom_fresh_internal_owner'""")==0)

def _bind_target(state,identity,ns,dbid,common_digest,fresh_digest):
    receipt=state["reservation"]
    need(ns["owner"]==identity["currentUser"],"common_namespace_owner")
    return {"contract":"FreshInstallTargetRef/r1","installationId":receipt["installationId"],
            "requestId":receipt["requestId"],"requestDigest":receipt["requestDigest"],
            "allocationGeneration":receipt["allocationGeneration"],"allocationProofDigest":receipt["allocationProofDigest"],
            "reservationDigest":f.digest(receipt),"provider":receipt["provider"],
            "native":{"systemIdentifier":identity["systemIdentifier"],"database":identity["database"],
                "databaseOid":identity["databaseOid"],"databaseOwner":identity["databaseOwner"],
                "namespace":COMMON,"namespaceOid":ns["oid"],"namespaceOwner":ns["owner"],
                "currentUser":identity["currentUser"],"sessionUser":identity["sessionUser"],
                "serverVersionNum":identity["serverVersionNum"],"databaseInstanceId":dbid},
            "endpoint":{"dataDirectory":identity["dataDirectory"],"address":identity["address"],"port":identity["port"],"socket":identity["socket"]},
            "commonManifestDigest":common_digest,"freshManifestDigest":fresh_digest}

def _target_tx(session,state,source,guards,foundation,node,identity,*,require_empty=True):
    # Caller owns native transaction. F2 requires empty gate, always;
    # F3 separately observes and validates exact native gate row.
    need(type(require_empty) is bool)
    session.tag("SET LOCAL search_path=boardroom_fresh","SET")
    roster=_prefix(session,source["migrations"],25)
    dg=_guard(session,source,guards,node,25,False)
    dbid=_v18(session,dg); ns=_namespace(session)
    for name in ("config_authority","config_activation_receipts","legacy_config_captures"):
        need(session.value("SELECT to_jsonb(count(*)) FROM boardroom_fresh."+name)==0,"historical_authority_present")
    semantic=(_fresh if require_empty else _fresh_structure)(session,foundation)
    need(_identity(session,state)==identity)
    common_digest=f.digest({"contract":"FreshCommonSchema/r1","roster":roster,"ledgerDdlSha256":sha(source["ledgerDdl"].encode()),"guardDigest":dg})
    return _bind_target(state,identity,ns,dbid,common_digest,semantic)

def _final_readback(session,state,source,guards,foundation,node):
    identity=_identity(session,state); session.tag("BEGIN READ ONLY","BEGIN")
    target=_target_tx(session,state,source,guards,foundation,node,identity,require_empty=True)
    session.tag("COMMIT","COMMIT")
    return identity,target

def _begin_stage(ledger,state,session,identity,ordinal):
    # Record exact backend identity and planned ordinal durably before first
    # native side effect. Commit-pending must be persisted before native COMMIT.
    state["f2"]["pending"]={"ordinal":ordinal,"phase":"started","identity":identity}
    _persist(ledger,state,session.acquisition)
    session.tag("BEGIN","BEGIN")
    need(_identity(session,state)==identity)

def _commit_stage(ledger,state,session,identity,ordinal):
    need(_identity(session,state)==identity and state["f2"]["pending"]==
        {"ordinal":ordinal,"phase":"started","identity":identity})
    state["f2"]["pending"]["phase"]="commit-pending"
    _persist(ledger,state,session.acquisition)
    session.tag("COMMIT","COMMIT")
    state["f2"]["lastCommitted"]=ordinal
    state["f2"]["pending"]=None
    _persist(ledger,state,session.acquisition)

def _foundation_absent(session):
    need(session.value("SELECT to_jsonb(count(*)) FROM pg_namespace WHERE nspname='boardroom_fresh_internal'")==0)
    need(session.value("SELECT to_jsonb(count(*)) FROM pg_roles WHERE rolname='boardroom_fresh_internal_owner'")==0)

def _recover_readback(ledger,state,provider,node,source,guards,foundation,acquisition):
    """Explicit readback only. No automatic new mutation or completion."""
    _assert_acquisition(ledger,acquisition)
    pending=state["f2"]["pending"]
    need(type(pending) is dict and set(pending)=={"ordinal","phase","identity"},"schema_unknown_pending")
    old=pending["identity"]; ordinal=pending["ordinal"]
    session=_Session(provider,ledger,state)
    try:
        identity=_identity(session,state);need(identity!=old)
        _old_absent(session,old)
        session.tag("BEGIN READ ONLY","BEGIN")
        session.tag("SET LOCAL search_path=boardroom_fresh","SET")
        if ordinal==0:
            present=session.value("SELECT to_jsonb(to_regclass('boardroom_fresh.schema_migrations') IS NOT NULL)")
            if present:
                _namespace(session);_prefix(session,source["migrations"],0)
            else:_schema_absent(session)
            committed=present
        elif type(ordinal) is int and 1<=ordinal<=25:
            actual=session.rows("SELECT version,name,checksum FROM boardroom_fresh.schema_migrations ORDER BY version")
            committed=len(actual)==ordinal
            expected_n=ordinal if committed else ordinal-1
            _prefix(session,source["migrations"],expected_n)
            if expected_n>=18:
                dg=_guard(session,source,guards,node,expected_n,False);_v18(session,dg)
        elif ordinal=="fresh-1":
            _prefix(session,source["migrations"],25)
            dg=_guard(session,source,guards,node,25,False);_v18(session,dg)
            committed=session.value("SELECT to_jsonb(to_regclass('boardroom_fresh_internal.fresh_schema_migrations') IS NOT NULL)")
            if committed:_fresh(session,foundation)
            else:_foundation_absent(session)
        else:raise f.Blocked("schema_unknown_ordinal")
        # A committed result after only a durable 'started' intent cannot
        # be attributed to this controller. Never silently adopt.
        need(not committed or pending["phase"]=="commit-pending","schema_unattributed_commit")
        need(_identity(session,state)==identity)
        session.tag("COMMIT","COMMIT");session.close()
        state["f2"]["recovery"]={"result":"observed-committed" if committed else "observed-prior-prefix",
                                  "identity":identity,"ordinal":ordinal,"resumed":False}
        _persist(ledger,state,acquisition)
    finally:
        if not session.closed:session.abandon()

def prepare_schema(ledger,state,provider,node):
    """New exact owned test allocation only; never acts on preexisting DSN."""
    # Require actual installed reviewed test provider implementation, not a
    # serialized caller-supplied capability / arbitrary method implementation.
    from fresh_pg_native_test_provider import NativeTestProvider
    need(type(provider) is NativeTestProvider and type(ledger) is f.Ledger and
        ledger.read(state["intent"]["requestId"])==state and state["provider"]["profile"]==PROFILE and
        state["provider"]["testOnly"] is True and "f2" not in state,"schema_not_fresh")
    acquisition=ledger.acquisition_token
    provider.verify_live_for_f2(ledger,state)
    _assert_acquisition(ledger,acquisition)
    need(type(node) is _VerifiedNodeTool,"node_pin_required")
    source,guards,foundation=_source(node)
    state["f2"]={"contract":"FreshPgSchemaPreparation/r1","source":{"roster":COMMON_ROSTER_SHA,
        "export":COMMON_EXPORT_SHA,"guards":GUARDS_SHA,"foundation":foundation.sql_sha256},
        "state":"preparing","lastCommitted":None,"pending":None}
    _persist(ledger,state,acquisition)
    session=None
    try:
        session=_Session(provider,ledger,state);identity=_identity(session,state)
        _schema_absent(session)
        _begin_stage(ledger,state,session,identity,0)
        session.tag("CREATE SCHEMA boardroom_fresh","CREATE SCHEMA")
        session.tag("SET LOCAL search_path=boardroom_fresh","SET")
        session.tag(source["ledgerDdl"],"CREATE TABLE")
        _prefix(session,source["migrations"],0); _namespace(session)
        _commit_stage(ledger,state,session,identity,0)
        for row in source["migrations"]:
            version=row["version"]
            _begin_stage(ledger,state,session,identity,version)
            session.tag("SET LOCAL search_path=boardroom_fresh","SET")
            _prefix(session,source["migrations"],version-1)
            if version>=19:
                dg=_guard(session,source,guards,node,version-1,False);_v18(session,dg)
            need(bool(session.exchange(row["sql"])),"migration_no_tags")
            if version>=18:
                dg=_guard(session,source,guards,node,version,True);_v18(session,dg)
            session.tag("INSERT INTO schema_migrations VALUES("+str(version)+","+quote(row["name"])+","+quote(row["checksum"])+
                        ",clock_timestamp())","INSERT 0 1")
            _prefix(session,source["migrations"],version)
            _commit_stage(ledger,state,session,identity,version)
        _begin_stage(ledger,state,session,identity,"fresh-1")
        session.tag("SET LOCAL search_path=boardroom_fresh","SET")
        _prefix(session,source["migrations"],25)
        dg=_guard(session,source,guards,node,25,False);_v18(session,dg)
        _foundation_absent(session)
        session.tag("SET LOCAL search_path=pg_catalog","SET")
        need(bool(session.exchange(foundation.sql_bytes.decode("utf-8","strict"))),"fresh_ddl_no_tags")
        session.tag("INSERT INTO boardroom_fresh_internal.fresh_schema_migrations VALUES(1,"+quote(foundation.name)+","+
                    quote(foundation.sql_sha256)+",clock_timestamp())","INSERT 0 1")
        _fresh(session,foundation)
        _commit_stage(ledger,state,session,identity,"fresh-1")
        session.close();session=None
        session=_Session(provider,ledger,state);after,target=_final_readback(session,state,source,guards,foundation,node)
        need(after!=identity);_old_absent(session,identity); session.close();session=None
        provider.verify_live_for_f2(ledger,state)
        _assert_acquisition(ledger,acquisition)
        state["f2"].update(state="schema-verified",nativeTarget=target,nativeTargetDigest=f.digest(target))
        _persist(ledger,state,acquisition)
        _assert_acquisition(ledger,acquisition)
        return LiveNativeTargetProof(_PRIVATE,ledger,provider,node,target)
    except _LedgerUnproved:
        if session is not None:session.abandon()
        raise
    except Exception:
        if session is not None:session.abandon()
        state["f2"]["state"]="schema-unknown"
        _persist(ledger,state,acquisition)
        # This records an observed answer, not resumed execution nor release.
        if state["f2"]["pending"] is not None:
            try:_recover_readback(ledger,state,provider,node,source,guards,foundation,acquisition)
            except Exception:pass
        raise f.Blocked("schema_outcome_unproved") from None


_PRIVATE=object()

class LiveNativeTargetProof:
    """In-process exact held-scope witness; not serializable authority."""
    __slots__=("_ledger","_provider","_node","_target_bytes","_acquisition")
    def __init__(self,key,ledger,provider,node,target):
        need(key is _PRIVATE,"native_target_private")
        self._ledger=ledger
        self._acquisition=ledger.acquisition_token
        self._provider=provider
        self._node=node
        self._target_bytes=f.canonical(target)

    def assert_live(self,ledger,state,provider):
        self._ledger.assert_acquisition(self._acquisition)
        need(type(self) is LiveNativeTargetProof and ledger is self._ledger and provider is self._provider and
            ledger.fd is not None and ledger.lockfd is not None and ledger.read(state["intent"]["requestId"])==state and
            state["f2"]["state"]=="schema-verified" and state["f2"]["pending"] in (None,"root-prepare","root-finalize") and
            f.canonical(state["f2"]["nativeTarget"])==self._target_bytes and
            f.digest(state["f2"]["nativeTarget"])==state["f2"]["nativeTargetDigest"],"native_target_scope_changed")
        source,guards,foundation=_source(self._node)
        ledger.assert_acquisition(self._acquisition)
        provider.verify_live_for_f2(ledger,state)
        ledger.assert_acquisition(self._acquisition)
        session=_Session(provider,ledger,state)
        try:
            _,target=_final_readback(session,state,source,guards,foundation,self._node)
            need(f.canonical(target)==self._target_bytes,"native_target_changed")
            session.close()
        finally:
            if not session.closed:session.abandon()
        provider.verify_live_for_f2(ledger,state)
        ledger.assert_acquisition(self._acquisition)
        return json.loads(self._target_bytes)
