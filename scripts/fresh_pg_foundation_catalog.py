"""Detached, fixed PG16.16 structural catalog comparator. Native provenance is a caller obligation.
Expected deparser text is version-bound from the exact reviewed structural SQL executed
in a task-owned PG16.16 fixture; definitions are compared, not the prose manifest.
No execution or authority issuance here.
"""
import hashlib
import json
from pathlib import Path
import re

QUERIES = {'role': "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='boardroom_fresh_internal_owner'", 'memberships': "SELECT roleid::regrole::text,member::regrole::text,grantor::regrole::text,admin_option,inherit_option,set_option FROM pg_auth_members WHERE roleid='boardroom_fresh_internal_owner'::regrole OR member='boardroom_fresh_internal_owner'::regrole", 'schema': "SELECT oid::text,nspname,nspowner::regrole::text,nspacl::text FROM pg_namespace WHERE nspname='boardroom_fresh_internal'", 'relations': "SELECT c.oid::text,c.relname,c.relkind,c.relowner::regrole::text,c.relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='boardroom_fresh_internal' ORDER BY c.relname", 'columns': "SELECT c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,a.atthasdef,a.attacl::text FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='boardroom_fresh_internal' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum", 'constraints': "SELECT c.relname,k.oid::text,k.conname,k.contype,k.convalidated,k.condeferrable,k.condeferred,k.conkey,k.confkey,k.confrelid::regclass::text,k.confupdtype,k.confdeltype,pg_get_constraintdef(k.oid,true) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='boardroom_fresh_internal' ORDER BY c.relname,k.conname", 'indexes': "SELECT t.relname,i.relname AS name,x.indisunique,x.indisprimary,x.indisvalid,x.indisready,x.indislive,pg_get_indexdef(i.oid) AS definition FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class t ON t.oid=x.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='boardroom_fresh_internal' ORDER BY t.relname,i.relname", 'triggers': "SELECT c.relname,t.tgname,t.tgtype,t.tgenabled,t.tgisinternal,t.tgconstraint::text,t.tgfoid::regprocedure::text,pg_get_triggerdef(t.oid,true) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('boardroom_fresh_internal','boardroom_fresh') AND (n.nspname='boardroom_fresh_internal' OR (t.tgconstraint IN (SELECT oid FROM pg_constraint WHERE conname='fresh_installation_gate_database_fk'))) ORDER BY c.relname,t.tgname", 'functions': "SELECT p.oid::text,p.proname,p.proowner::regrole::text,p.pronargs,p.proretset,p.prorettype::regtype::text,p.provolatile,p.prosecdef,p.proconfig,p.proacl::text,l.lanname, p.prosrc,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='boardroom_fresh_internal' ORDER BY p.proname", 'defaultACL': "SELECT defaclrole::regrole::text,defaclnamespace::text,defaclobjtype,defaclacl::text FROM pg_default_acl WHERE defaclrole='boardroom_fresh_internal_owner'::regrole OR defaclnamespace=(SELECT oid FROM pg_namespace WHERE nspname='boardroom_fresh_internal')", 'acl': "SELECT 'schema' AS kind,nspname AS name,a.grantee::text,a.grantor::text,a.privilege_type,a.is_grantable FROM pg_namespace CROSS JOIN LATERAL aclexplode(coalesce(nspacl,acldefault('n',nspowner))) a WHERE nspname='boardroom_fresh_internal' UNION ALL SELECT 'table',relname,a.grantee::text,a.grantor::text,a.privilege_type,a.is_grantable FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE n.nspname='boardroom_fresh_internal' AND c.relkind='r' UNION ALL SELECT 'function',proname,a.grantee::text,a.grantor::text,a.privilege_type,a.is_grantable FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname='boardroom_fresh_internal'", 'ownerOid': "SELECT oid::text AS oid FROM pg_roles WHERE rolname='boardroom_fresh_internal_owner'"}

def require(ok):
    if not ok:
        raise ValueError("fresh_foundation_catalog_mismatch")

def oid(val):
    require(type(val) is str and re.fullmatch(r"[1-9][0-9]*",val) is not None and int(val)<2**32)
    return val

def canonical(value):
    return json.dumps(value,sort_keys=True,separators=(",",":"),ensure_ascii=False,allow_nan=False).encode()

def normalize(raw):
    require(type(raw) is dict and set(raw)==set(QUERIES) and all(type(v) is list and len(v)<512 for v in raw.values()))
    # JSON roundtrip creates a detached immutable-by-ownership copy.
    r=json.loads(canonical(raw))
    require(len(r["ownerOid"])==1 and set(r["ownerOid"][0])=={"oid"})
    owner=oid(r.pop("ownerOid")[0]["oid"])
    require(len(r["role"])==1 and len(r["schema"])==1)
    # Physical OIDs are independent actual evidence: validate uniqueness and
    # FK native trigger linkage before stripping only allocation-dependent IDs.
    physical=[owner]
    for kind in ("schema","relations","constraints","functions"):
        for row in r[kind]:
            physical.append(oid(row.pop("oid")))
    require(len(physical)==len(set(physical)))
    # Need original FK OID to bind all four true RI triggers; exact names,
    # relation, event, function and structural definitions checked below.
    fk=[x for x in raw["constraints"] if x["conname"]=="fresh_installation_gate_database_fk"]
    require(len(fk)==1)
    fk_oid=oid(fk[0]["oid"])
    for row in r["triggers"]:
        if row["tgisinternal"] is True:
            require(row["tgconstraint"]==fk_oid)
            name=row["tgname"]
            require(re.fullmatch(r"RI_ConstraintTrigger_[ac]_[1-9][0-9]*",name) is not None)
            require("TRIGGER \""+name+"\"" in row["definition"])
            # OID allocation suffix is arbitrary; semantics and relation names
            # remain exact and duplicate normalized rows are rejected.
            generic=re.sub(r"_[0-9]+$","_OID",name)
            row["definition"]=row["definition"].replace('TRIGGER "'+name+'"','TRIGGER "'+generic+'"',1)
            row["tgname"]=generic
            row["tgconstraint"]="FK"
        else:
            require(row["tgisinternal"] is False and row["tgconstraint"]=="0")
    for row in r["acl"]:
        require(row["grantee"]==row["grantor"]==owner)
        row["grantee"]=row["grantor"]="OWNER"
    # Sort for deterministic comparison, preserving exact per-row content
    # including column positions, stored CHECK expressions, FK idx/RI links.
    for k,rows in r.items():
        encoded=[canonical(x) for x in rows]
        require(len(encoded)==len(set(encoded)))
        r[k]=sorted(rows,key=canonical)
    return r

def compare(raw):
    expected=(Path(__file__).resolve().parent/"fresh_pg_foundation_catalog_expected.json").read_bytes()
    require(hashlib.sha256(expected).hexdigest()==EXPECTED_SHA256)
    value=normalize(raw)
    require(canonical(value)==expected)
    return hashlib.sha256(expected).hexdigest()

EXPECTED_SHA256 = "87354f37bf3e9991d8ab5fe3135700a21eed2366bf0b5752e30ece19d7c8a052"
