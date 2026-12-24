"""Detached fixed PG16.16 catalog observation/source-contract for F4.

This is deliberately not a native admission API. A trusted caller must hold
the real allocation, native transaction and verified identity and execute ALL
queries. A detached dictionary cannot grant authority. Exact reviewed native
baseline/expectation bytes are not yet available: comparison remains BLOCKED.
"""
import hashlib
import json
from dataclasses import dataclass
import re

SCHEMAS = ("boardroom_fresh", "boardroom_fresh_internal", "public")
NS = "('boardroom_fresh','boardroom_fresh_internal','public')"
MAX_ROWS = 32768
MAX_BYTES = 16 * 1024 * 1024

# Query both namespaces, not only newly added objects. Never limit result sets
# in SQL: an oversized or incomplete result must fail closed, not look exact.
# Identifying names are qualified under search_path=pg_catalog.
QUERIES = {
    "context": """SELECT current_setting('server_version_num') AS version,
      current_setting('server_encoding') AS encoding,
      current_setting('search_path') AS search_path,
      current_setting('session_replication_role') AS replication_role,
      current_setting('composite_type_mismatch') AS composite_type_mismatch,
      current_user::text AS current_user,session_user::text AS session_user""",
    "schemas": f"""SELECT oid::text AS oid,nspname AS schema,nspowner::regrole::text AS owner,nspacl::text AS acl
      FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema','pg_toast')""",
    "roles": """SELECT rolname AS name,rolsuper,rolinherit,rolcreaterole,rolcreatedb,
      rolcanlogin,rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil::text,rolconfig
      FROM pg_roles""",
    "memberships": """SELECT roleid::regrole::text AS role,member::regrole::text AS member,
      grantor::regrole::text AS grantor,admin_option,inherit_option,set_option FROM pg_auth_members""",
    "default_acl": """SELECT defaclrole::regrole::text AS owner,
      CASE WHEN defaclnamespace=0 THEN NULL ELSE defaclnamespace::regnamespace::text END AS schema,
      defaclobjtype AS kind,defaclacl::text AS acl FROM pg_default_acl""",
    "relations": f"""SELECT c.oid::text AS oid,n.nspname AS schema,c.relname AS name,c.relkind AS kind,
      c.relowner::regrole::text AS owner,c.relacl::text AS acl,c.relpersistence,c.relispartition,
      c.relrowsecurity,c.relforcerowsecurity,c.relreplident,c.reltablespace::text,c.reloptions,
      c.reloftype::regtype::text,(c.reltoastrelid<>0) AS has_toast,c.reltoastrelid::text AS toast_oid
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN {NS}""",
    # Positive native parent linkage, not generated-name heuristics.
    "toast_relations": f"""SELECT p.oid::text AS parent_oid,t.oid::text AS oid,
      tn.nspname AS schema,t.relname AS name,t.relkind AS kind,t.relowner::regrole::text AS owner,
      t.relacl::text AS acl,t.relpersistence,t.reltablespace::text,t.reloptions,
      t.reltype::text AS type_oid,t.reltoastrelid::text AS toast_oid,a.amname AS access_method
      FROM pg_class p JOIN pg_namespace pn ON pn.oid=p.relnamespace
      LEFT JOIN pg_class t ON t.oid=p.reltoastrelid LEFT JOIN pg_namespace tn ON tn.oid=t.relnamespace
      LEFT JOIN pg_am a ON a.oid=t.relam
      WHERE pn.nspname IN {NS} AND p.reltoastrelid<>0""",
    "toast_indexes": f"""SELECT p.oid::text AS parent_oid,x.indrelid::text AS toast_oid,i.oid::text AS oid,
      ni.nspname AS schema,i.relname AS name,i.relkind AS kind,i.relowner::regrole::text AS owner,
      i.relacl::text AS acl,i.relpersistence,i.reltablespace::text,i.reloptions,i.reltype::text AS type_oid,
      i.reltoastrelid::text AS nested_toast_oid,a.amname AS access_method,
      x.indisunique,x.indnullsnotdistinct,x.indisprimary,x.indisexclusion,x.indimmediate,
      x.indisclustered,x.indisvalid,x.indcheckxmin,x.indisready,x.indislive,x.indisreplident,
      x.indnatts,x.indnkeyatts,x.indkey::text,x.indoption::text,
      ARRAY(SELECT v::regcollation::text FROM unnest(x.indcollation) AS v) AS collations,
      ARRAY(SELECT (SELECT quote_ident(n.nspname)||'.'||quote_ident(o.opcname) FROM pg_opclass o
          JOIN pg_namespace n ON n.oid=o.opcnamespace WHERE o.oid=v) FROM unnest(x.indclass) AS v) AS opclasses,
      pg_get_expr(x.indexprs,x.indrelid,true) AS expressions,pg_get_expr(x.indpred,x.indrelid,true) AS predicate,
      pg_get_indexdef(x.indexrelid) AS definition
      FROM pg_class p JOIN pg_namespace pn ON pn.oid=p.relnamespace JOIN pg_index x ON x.indrelid=p.reltoastrelid
      JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_namespace ni ON ni.oid=i.relnamespace
      LEFT JOIN pg_am a ON a.oid=i.relam WHERE pn.nspname IN {NS} AND p.reltoastrelid<>0""",
    "toast_columns": f"""WITH toast_ids AS (SELECT p.reltoastrelid AS oid FROM pg_class p JOIN pg_namespace pn
      ON pn.oid=p.relnamespace WHERE pn.nspname IN {NS} AND p.reltoastrelid<>0),
      ids AS (SELECT oid FROM toast_ids UNION SELECT indexrelid FROM pg_index WHERE indrelid IN (SELECT oid FROM toast_ids))
      SELECT a.attrelid::text AS relation_oid,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) AS type,
      CASE WHEN a.attcollation=0 THEN NULL ELSE a.attcollation::regcollation::text END AS collation,
      a.attnotnull,a.attislocal,a.attinhcount,a.attisdropped,a.attidentity,a.attgenerated,a.atthasdef,
      a.atthasmissing,a.attstattarget,a.attstorage,a.attcompression,a.attacl::text,a.attoptions,
      pg_get_expr(d.adbin,d.adrelid,true) AS default_expr
      FROM pg_attribute a JOIN ids ON ids.oid=a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attnum>0""",
    # TOAST tables and indexes normally have no composite relation type.
    # Observe the actual type roster; unsupported namespace types are not
    # normalized or silently ignored.
    "toast_types": """SELECT t.oid::text AS oid,t.typname AS name,t.typtype,t.typcategory,
      t.typrelid::text AS relation_oid,t.typowner::regrole::text AS owner
      FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='pg_toast'""",
    # Exclude system TOAST only by positively linked native parent; any
    # unowned pg_toast relation or index remains an explicit rejection.
    "toast_extras": f"""WITH linked AS (
      SELECT p.reltoastrelid AS oid FROM pg_class p JOIN pg_namespace pn ON pn.oid=p.relnamespace
      WHERE (pn.nspname IN {NS} OR pn.nspname IN ('pg_catalog','information_schema')) AND p.reltoastrelid<>0),
      linked_all AS (SELECT oid FROM linked UNION SELECT indexrelid FROM pg_index WHERE indrelid IN (SELECT oid FROM linked))
      SELECT c.oid::text AS oid,c.relname AS name,c.relkind AS kind FROM pg_class c JOIN pg_namespace cn
      ON cn.oid=c.relnamespace WHERE cn.nspname='pg_toast' AND c.oid NOT IN (SELECT oid FROM linked_all)""",
    "columns": f"""SELECT c.oid::text AS relation_oid,n.nspname AS schema,c.relname AS relation,
      a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) AS type,
      CASE WHEN a.attcollation=0 THEN NULL ELSE a.attcollation::regcollation::text END AS collation,
      a.attnotnull,a.attislocal,a.attinhcount,a.attisdropped,a.attidentity,a.attgenerated,
      a.atthasdef,a.atthasmissing,a.attstattarget,a.attstorage,a.attcompression,a.attacl::text,a.attoptions,
      pg_get_expr(d.adbin,d.adrelid,true) AS default_expr
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE n.nspname IN {NS} AND a.attnum>0""",
    "constraints": f"""SELECT k.oid::text AS oid,n.nspname AS schema,k.conname AS name,
      k.conrelid::text AS relation_oid,k.confrelid::text AS reference_oid,k.conindid::text AS index_oid,
      k.contypid::regtype::text AS type,k.contype,k.convalidated,k.condeferrable,k.condeferred,
      k.conkey,k.confkey,k.confupdtype,k.confdeltype,k.confmatchtype,
      k.conislocal,k.coninhcount,k.connoinherit,(k.conparentid<>0) AS has_parent,
      pg_get_constraintdef(k.oid,true) AS definition
      FROM pg_constraint k JOIN pg_namespace n ON n.oid=k.connamespace WHERE n.nspname IN {NS}""",
    "indexes": f"""SELECT x.indexrelid::text AS index_oid,x.indrelid::text AS relation_oid,
      x.indisunique,x.indnullsnotdistinct,x.indisprimary,x.indisexclusion,x.indimmediate,
      x.indisclustered,x.indisvalid,x.indcheckxmin,x.indisready,x.indislive,x.indisreplident,
      x.indnatts,x.indnkeyatts,x.indkey::text,x.indoption::text,
      ARRAY(SELECT v::regcollation::text FROM unnest(x.indcollation) AS v) AS collations,
      ARRAY(SELECT (SELECT quote_ident(n.nspname)||'.'||quote_ident(o.opcname) FROM pg_opclass o
          JOIN pg_namespace n ON n.oid=o.opcnamespace WHERE o.oid=v) FROM unnest(x.indclass) AS v) AS opclasses,
      pg_get_indexdef(x.indexrelid) AS definition
      FROM pg_index x JOIN pg_class c ON c.oid=x.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN {NS}""",
    "functions": f"""SELECT p.oid::text AS oid,n.nspname AS schema,p.proname AS name,
      pg_get_function_identity_arguments(p.oid) AS arguments,p.proowner::regrole::text AS owner,
      p.proacl::text AS acl,p.prokind,p.provolatile,p.proisstrict,p.prosecdef,p.proleakproof,p.proparallel,
      p.proretset,p.prorettype::regtype::text,p.proconfig,l.lanname,p.prosrc,
      CASE WHEN p.prokind<>'a' THEN pg_get_functiondef(p.oid) ELSE NULL END AS definition
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
      WHERE n.nspname IN {NS}""",
    "types": f"""SELECT t.oid::text AS oid,n.nspname AS schema,t.typname AS name,t.typtype,t.typcategory,
      t.typowner::regrole::text AS owner,t.typacl::text AS acl,t.typrelid::text AS relation_oid,
      t.typelem::regtype::text,t.typbasetype::regtype::text,t.typnotnull,t.typdefault,
      CASE WHEN t.typcollation=0 THEN NULL ELSE t.typcollation::regcollation::text END AS collation
      FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname IN {NS}""",
    "triggers": f"""SELECT t.oid::text AS oid,c.oid::text AS relation_oid,t.tgname AS name,t.tgtype,
      t.tgenabled,t.tgisinternal,t.tgconstraint::text AS constraint_oid,
      t.tgfoid::text AS function_oid,t.tgfoid::regprocedure::text AS function,
      pg_get_triggerdef(t.oid,true) AS definition
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN {NS}""",
    "inheritance": f"""SELECT i.inhrelid::text AS child_oid,i.inhparent::text AS parent_oid,i.inhseqno,i.inhdetachpending
      FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid OR c.oid=i.inhparent
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN {NS}""",
    # Include exact native sequence semantics, but not mutable current values.
    "sequences": f"""SELECT c.oid::text AS relation_oid,s.seqtypid::regtype::text,s.seqstart::text,s.seqincrement::text,
      s.seqmax::text,s.seqmin::text,s.seqcache::text,s.seqcycle
      FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN {NS}""",
    # Namespace extras, policies, rules and dependency closure are separate
    # explicit query groups below; they cannot be silently projected out.
    "namespace_members": f"""SELECT n.nspname AS schema,d.classid::regclass::text AS class,
      d.objid::text AS oid,d.objsubid,d.refobjsubid,d.deptype,
      i.type,i.schema AS identified_schema,i.name AS identified_name,i.identity
      FROM pg_depend d JOIN pg_namespace n ON d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid
      CROSS JOIN LATERAL pg_identify_object(d.classid,d.objid,d.objsubid) i WHERE n.nspname IN {NS}""",
    "dependencies": f"""WITH ns AS (SELECT oid FROM pg_namespace WHERE nspname IN {NS}),
      toast_ids AS (SELECT reltoastrelid AS oid FROM pg_class WHERE relnamespace IN (SELECT oid FROM ns) AND reltoastrelid<>0),
      toast_all AS (SELECT oid FROM toast_ids UNION SELECT indexrelid FROM pg_index WHERE indrelid IN (SELECT oid FROM toast_ids)),
      addresses AS (
        SELECT 'pg_namespace'::regclass AS classid,oid AS objid FROM ns
        UNION SELECT 'pg_class'::regclass,oid FROM toast_all
        UNION SELECT 'pg_attrdef'::regclass,oid FROM pg_attrdef WHERE adrelid IN (SELECT oid FROM toast_all)
        UNION SELECT 'pg_class'::regclass,oid FROM pg_class WHERE relnamespace IN (SELECT oid FROM ns)
        UNION SELECT 'pg_type'::regclass,oid FROM pg_type WHERE typnamespace IN (SELECT oid FROM ns)
        UNION SELECT 'pg_proc'::regclass,oid FROM pg_proc WHERE pronamespace IN (SELECT oid FROM ns)
        UNION SELECT 'pg_constraint'::regclass,oid FROM pg_constraint WHERE connamespace IN (SELECT oid FROM ns)
        UNION SELECT 'pg_trigger'::regclass,t.oid FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace IN (SELECT oid FROM ns)
        UNION SELECT 'pg_attrdef'::regclass,a.oid FROM pg_attrdef a JOIN pg_class c ON c.oid=a.adrelid WHERE c.relnamespace IN (SELECT oid FROM ns)
        UNION SELECT 'pg_rewrite'::regclass,r.oid FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class WHERE c.relnamespace IN (SELECT oid FROM ns)
        UNION SELECT 'pg_policy'::regclass,p.oid FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid WHERE c.relnamespace IN (SELECT oid FROM ns)
        UNION SELECT d.classid,d.objid FROM pg_depend d WHERE d.refclassid='pg_namespace'::regclass AND d.refobjid IN (SELECT oid FROM ns)
      )
      SELECT d.classid::regclass::text AS object_class,d.objid::text AS object_oid,d.objsubid AS object_subid,
        a.type AS object_type,a.identity AS object_identity,
        d.refclassid::regclass::text AS reference_class,d.refobjid::text AS reference_oid,d.refobjsubid AS reference_subid,
        b.type AS reference_type,b.identity AS reference_identity,d.deptype
      FROM pg_depend d CROSS JOIN LATERAL pg_identify_object(d.classid,d.objid,d.objsubid) a
      CROSS JOIN LATERAL pg_identify_object(d.refclassid,d.refobjid,d.refobjsubid) b
      WHERE EXISTS (SELECT 1 FROM addresses x WHERE (x.classid,x.objid) IN ((d.classid,d.objid),(d.refclassid,d.refobjid)))""",
    "effective_acl": f"""SELECT 'schema' AS kind,n.nspname AS schema,n.nspname AS name,'' AS arguments,
      CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee,
      a.grantor::regrole::text AS grantor,a.privilege_type,a.is_grantable
      FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a
      WHERE n.nspname IN {NS}
      UNION ALL SELECT 'relation',n.nspname,c.relname,'',
      CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
      a.grantor::regrole::text,a.privilege_type,a.is_grantable
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner))) a
      WHERE n.nspname IN {NS} AND c.relkind IN ('r','p','v','m','f','S')
      UNION ALL SELECT 'function',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),
      CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
      a.grantor::regrole::text,a.privilege_type,a.is_grantable
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname IN {NS}""",
    "rules": f"""SELECT r.oid::text AS oid,r.ev_class::text AS relation_oid,r.rulename AS name,
      r.ev_type,r.ev_enabled,r.is_instead,pg_get_ruledef(r.oid,true) AS definition
      FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN {NS}""",
    "policies": f"""SELECT p.oid::text AS oid,p.polrelid::text AS relation_oid,p.polname AS name,
      p.polcmd,p.polpermissive,ARRAY(SELECT CASE WHEN v=0 THEN 'PUBLIC' ELSE v::regrole::text END FROM unnest(p.polroles) v) AS roles,
      pg_get_expr(p.polqual,p.polrelid,true) AS qual,pg_get_expr(p.polwithcheck,p.polrelid,true) AS withcheck
      FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN {NS}""",
}

# No current source-approved full evolved expected bytes. In particular neither
# an observed first run nor caller-provided digest may authorize comparison.
REVIEWED_EXPECTED_CATALOG_SHA256 = None

def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")

def require(ok):
    if not ok:
        raise ValueError("fresh_config_catalog_observation_mismatch")

def oid(raw, allow_zero=False):
    require(type(raw) is str and re.fullmatch(r"(0|[1-9][0-9]*)", raw) is not None
            and len(raw) <= 10 and int(raw) < 2**32 and (allow_zero or raw != "0"))
    return raw

# Strict group/row projection validation. Exact semantic comparison with
# independent expected bytes is a later gate; unlike a caller-provided
# expected digest, detached observations never certify native source.
FIELDS = {
    "context": "version encoding search_path replication_role composite_type_mismatch current_user session_user",
    "schemas": "oid schema owner acl",
    "roles": "name rolsuper rolinherit rolcreaterole rolcreatedb rolcanlogin rolreplication rolbypassrls rolconnlimit rolvaliduntil rolconfig",
    "memberships": "role member grantor admin_option inherit_option set_option",
    "default_acl": "owner schema kind acl",
    "relations": "oid schema name kind owner acl relpersistence relispartition relrowsecurity relforcerowsecurity relreplident reltablespace reloptions reloftype has_toast toast_oid",
    "toast_relations": "parent_oid oid schema name kind owner acl relpersistence reltablespace reloptions type_oid toast_oid access_method",
    "toast_indexes": "parent_oid toast_oid oid schema name kind owner acl relpersistence reltablespace reloptions type_oid nested_toast_oid access_method indisunique indnullsnotdistinct indisprimary indisexclusion indimmediate indisclustered indisvalid indcheckxmin indisready indislive indisreplident indnatts indnkeyatts indkey indoption collations opclasses expressions predicate definition",
    "toast_columns": "relation_oid attnum attname type collation attnotnull attislocal attinhcount attisdropped attidentity attgenerated atthasdef atthasmissing attstattarget attstorage attcompression attacl attoptions default_expr",
    "toast_types": "oid name typtype typcategory relation_oid owner",
    "toast_extras": "oid name kind",
    "columns": "relation_oid schema relation attnum attname type collation attnotnull attislocal attinhcount attisdropped attidentity attgenerated atthasdef atthasmissing attstattarget attstorage attcompression attacl attoptions default_expr",
    "constraints": "oid schema name relation_oid reference_oid index_oid type contype convalidated condeferrable condeferred conkey confkey confupdtype confdeltype confmatchtype conislocal coninhcount connoinherit has_parent definition",
    "indexes": "index_oid relation_oid indisunique indnullsnotdistinct indisprimary indisexclusion indimmediate indisclustered indisvalid indcheckxmin indisready indislive indisreplident indnatts indnkeyatts indkey indoption collations opclasses definition",
    "functions": "oid schema name arguments owner acl prokind provolatile proisstrict prosecdef proleakproof proparallel proretset prorettype proconfig lanname prosrc definition",
    "types": "oid schema name typtype typcategory owner acl relation_oid typelem typbasetype typnotnull typdefault collation",
    "triggers": "oid relation_oid name tgtype tgenabled tgisinternal constraint_oid function_oid function definition",
    "inheritance": "child_oid parent_oid inhseqno inhdetachpending",
    "sequences": "relation_oid seqtypid seqstart seqincrement seqmax seqmin seqcache seqcycle",
    "namespace_members": "schema class oid objsubid refobjsubid deptype type identified_schema identified_name identity",
    "dependencies": "object_class object_oid object_subid object_type object_identity reference_class reference_oid reference_subid reference_type reference_identity deptype",
    "effective_acl": "kind schema name arguments grantee grantor privilege_type is_grantable",
    "rules": "oid relation_oid name ev_type ev_enabled is_instead definition",
    "policies": "oid relation_oid name polcmd polpermissive roles qual withcheck",
}
FIELDS = {name: frozenset(fields.split()) for name, fields in FIELDS.items()}


@dataclass(frozen=True)
class DetachedCatalogObservation:
    raw_bytes: bytes
    normalized_bytes: bytes
    sha256: str
    attribute_versions_bytes: bytes
    attribute_versions_sha256: str
    native_qualified: bool = False


def _normalize_attribute_versions(value):
    """PG16.16-only allocation-independent semantic rank, never live proof.

    Official exact tag REL_16_16 README.attver.md (Git blob
    fca1ab950aff1f65d841fee9b073a1843aee72c6): internal reserved pg_attver
    records a WAL LSN, monotonically nondecreasing per named rowtype's
    attribute number. Keep native presence, equality/order classes and
    exact physical tokens in a separate per-allocation sidecar. Do not
    treat a user option, another PG version, or a missing token as equivalent.
    """
    relations={oid(r["oid"]):r for r in value["relations"]}
    named={}
    for t in value["types"]:
        physical=oid(t["relation_oid"],True)
        if physical!="0":
            require(physical in relations and physical not in named)
            base=relations[physical]
            require(t["typtype"]=="c" and t["schema"]==base["schema"] and t["name"]==base["name"] and base["kind"]=="r")
            named[physical]=t
    columns={}
    for row in value["columns"]:
        physical=oid(row["relation_oid"])
        require(physical in relations and type(row["attnum"]) is int and row["attnum"]>0 and
                row["attisdropped"] is False and type(row["attname"]) is str and bool(row["attname"]))
        base=relations[physical]
        require(row["schema"]==base["schema"] and row["relation"]==base["name"])
        bucket=columns.setdefault(physical,{})
        require(row["attnum"] not in bucket)
        bucket[row["attnum"]]=row
    require(set(named)=={p for p,r in relations.items() if r["kind"]=="r"})
    require(set(named)<=set(columns))
    sidecar=[]
    for physical,bucket in columns.items():
        base=relations[physical];prior=0;rank=0
        for attnum,row in sorted(bucket.items()):
            opts=row["attoptions"];token=None
            if physical in named:
                require(type(opts) is list and len(opts)==1 and type(opts[0]) is str and
                        re.fullmatch(r"pg_attver=[1-9][0-9]{0,19}",opts[0]) is not None)
                token=opts[0];lsn=int(token.split("=",1)[1])
                require(prior<=lsn<2**64)
                if lsn!=prior:rank+=1
                prior=lsn
                row["attoptions"]=[{"kind":"pg_attver","lsnRank":rank}]
            else:
                # Narrow fresh owned catalog: index/sequence columns carry
                # no named composite version or other user option.
                require(base["kind"] in {"i","S"} and opts is None)
            sidecar.append({"schema":base["schema"],"relation":base["name"],"relationOid":physical,
                            "relkind":base["kind"],"attnum":attnum,"attname":row["attname"],"pgAttver":token})
    for row in value["toast_columns"]:
        require(row["attoptions"] is None)
    return sorted(sidecar,key=canonical)


def normalize(raw, *, return_details=False):
    require(type(raw) is dict and set(raw) == set(QUERIES) == set(FIELDS))
    for name, rows in raw.items():
        require(type(rows) is list and len(rows) <= MAX_ROWS)
        for row in rows:
            require(type(row) is dict and set(row) == FIELDS[name])
    # Bounded snapshots, clone before transformation. No caller mutation.
    all_rows = sum(len(x) for x in raw.values())
    require(all_rows <= MAX_ROWS)
    # Charge escaped compact UTF-8/JSON size BEFORE the first whole-document
    # allocation, using bounded cells and structural delimiters. A flat 6x
    # multiplier incorrectly rejects normal native dependency/trigger output.
    # Native transport must separately cap each raw result and cumulative bytes.
    budget = 0
    def charge(n):
        nonlocal budget
        budget += n
        require(budget <= MAX_BYTES)
    def bounded(cell, depth=0):
        require(depth <= 8)
        if cell is None:
            charge(4)
            return
        if type(cell) is bool:
            charge(4 if cell else 5)
            return
        if type(cell) is int:
            require(-(2**63)<=cell<2**63)
            charge(len(str(cell)))
            return
        if type(cell) is str:
            require(len(cell) <= 262144)
            raw=cell.encode("utf-8")
            require(len(raw) <= 262144)
            # json.dumps(..., ensure_ascii=False) emits UTF-8 directly;
            # quote/backslash and five short control escapes add one byte,
            # remaining U+0000..001F use six-byte unicode escapes.
            short=cell.count('"')+cell.count(chr(92))
            short+=sum(cell.count(chr(i)) for i in (8,9,10,12,13))
            long=sum(cell.count(chr(i)) for i in range(32) if i not in (8,9,10,12,13))
            charge(2+len(raw)+short+5*long)
            return
        if type(cell) is list:
            require(len(cell) <= MAX_ROWS)
            charge(2+max(0,len(cell)-1))
            for child in cell: bounded(child, depth+1)
            return
        if type(cell) is dict:
            require(len(cell) <= 128 and all(type(k) is str for k in cell))
            charge(2+len(cell)+max(0,len(cell)-1))
            for key,child in cell.items():
                bounded(key,depth+1);bounded(child,depth+1)
            return
        require(False)
    bounded(raw)
    encoded = canonical(raw)
    require(len(encoded) <= MAX_BYTES)
    value = json.loads(encoded)
    # pg_depend is a physical-edge multiset: PostgreSQL may emit an
    # identical automatic dependency twice (e.g. index key and predicate).
    # Retain exact detached pre-projection bytes, never caller aliases.
    raw_dependency_edges = [canonical(row) for row in value["dependencies"]]

    require(len(value["context"]) == 1 and
            value["context"][0]["version"] == "160016" and
            value["context"][0]["encoding"] == "UTF8" and
            value["context"][0]["search_path"] == "pg_catalog" and
            value["context"][0]["replication_role"] == "origin" and
            value["context"][0]["composite_type_mismatch"] == "error" and
            value["context"][0]["current_user"] == value["context"][0]["session_user"])
    require(sorted(row["schema"] for row in value["schemas"]) == list(SCHEMAS))
    public=next(row for row in value["schemas"] if row["schema"]=="public")
    require(public["owner"]=="pg_database_owner")
    # Fresh provider creates no public application object. Query all members
    # including unknown object classes and reject before building projections.
    for group in ("relations","functions","types","constraints","namespace_members"):
        require(not any(row["schema"]=="public" for row in value[group]))

    attribute_versions=_normalize_attribute_versions(value)
    # The sidecar is additionally bounded before its complete encoding.
    # Charge against its own fixed cap; semantic normalized output below
    # has a separate cumulative unchanged 16MiB cap.
    budget=0
    bounded(attribute_versions)
    attribute_version_bytes=canonical(attribute_versions)
    require(len(attribute_version_bytes)<=MAX_BYTES)
    objects = {}
    all_ids = set()
    stable_ids = set()
    def register(group, catalog, identity):
        for row in value[group]:
            original = oid(row["oid"])
            key = (catalog, original)
            require(key not in objects and original not in all_ids)
            stable = identity(row)
            require(type(stable) is list and all(type(v) is str and v for v in stable))
            skey = (catalog, tuple(stable))
            require(skey not in stable_ids)
            stable_ids.add(skey)
            objects[key] = stable
            all_ids.add(original)
    register("schemas", "pg_namespace", lambda r: [r["schema"]])
    register("relations", "pg_class", lambda r: [r["schema"], r["name"]])
    # Bind exact parent.reltoastrelid, actual TOAST table and pg_index
    # relation linkage before any generated identity is normalized.
    require(not value["toast_types"] and not value["toast_extras"])
    parents={}
    for row in value["relations"]:
        toast=oid(row["toast_oid"],True)
        require(type(row["has_toast"]) is bool and row["has_toast"]==(toast!="0"))
        if toast!="0":
            require(row["kind"]=="r" and row["schema"] in SCHEMAS[:2])
            require(row["oid"] not in parents)
            parents[row["oid"]]=row
    require(len({r["toast_oid"] for r in parents.values()})==len(parents))
    toast_parents={};toast_names={};toast_indexes={}
    for row in value["toast_relations"]:
        parent=oid(row["parent_oid"]);physical=oid(row["oid"])
        require(parent in parents and parent not in toast_parents and parents[parent]["toast_oid"]==physical)
        original=parents[parent]
        require(row["schema"]=="pg_toast" and row["kind"]=="t" and row["name"]=="pg_toast_"+parent and
                row["owner"]==original["owner"] and row["type_oid"]=="0" and row["toast_oid"]=="0" and
                row["access_method"]=="heap")
        toast_parents[parent]=physical
        require(physical not in toast_names)
        toast_names[physical]=row["name"]
    require(set(toast_parents)==set(parents))
    register("toast_relations","pg_class",lambda r: [parents[r["parent_oid"]]["schema"],parents[r["parent_oid"]]["name"],"TOAST_TABLE"])
    for row in value["toast_indexes"]:
        parent=oid(row["parent_oid"]);physical=oid(row["oid"]);table=oid(row["toast_oid"])
        require(parent in toast_parents and parent not in toast_indexes and toast_parents[parent]==table)
        original=parents[parent]
        require(row["schema"]=="pg_toast" and row["kind"]=="i" and row["name"]==toast_names[table]+"_index" and
                row["owner"]==original["owner"] and row["type_oid"]=="0" and row["nested_toast_oid"]=="0" and
                row["access_method"]=="btree" and row["indisunique"] is True and row["indisvalid"] is True and
                row["indisready"] is True and row["indislive"] is True and row["expressions"] is None and row["predicate"] is None)
        # Verify exact generated identifiers at the native deparser's known
        # token positions. Retain the entire remaining SQL, never strip an
        # arbitrary numeric suffix or erase index semantics.
        prefix="CREATE UNIQUE INDEX "+row["name"]+" ON pg_toast."+toast_names[table]+" "
        require(type(row["definition"]) is str and row["definition"].startswith(prefix))
        row["definition"]=row["definition"][len(prefix):]
        require(bool(row["definition"]))
        toast_indexes[parent]=physical
        require(physical not in toast_names)
        toast_names[physical]=row["name"]
    require(set(toast_indexes)==set(parents))
    register("toast_indexes","pg_class",lambda r: [parents[r["parent_oid"]]["schema"],parents[r["parent_oid"]]["name"],"TOAST_INDEX"])
    columns_by_toast={physical:{} for physical in toast_names}
    for row in value["toast_columns"]:
        physical=oid(row["relation_oid"]);attnum=row["attnum"]
        require(physical in columns_by_toast and type(attnum) is int and attnum>0 and
                attnum not in columns_by_toast[physical] and row["attisdropped"] is False)
        require(type(row["attname"]) is str and type(row["type"]) is str)
        columns_by_toast[physical][attnum]=(row["attname"],row["type"])
    for physical in toast_parents.values():
        require(columns_by_toast[physical]=={1:("chunk_id","oid"),2:("chunk_seq","integer"),3:("chunk_data","bytea")})
    for physical in toast_indexes.values():
        require(columns_by_toast[physical]=={1:("chunk_id","oid"),2:("chunk_seq","integer")})
    # Check exact pg_depend internal parent edge, once per table. The
    # index association itself is proved via pg_index (all adjacent
    # dependency edges are still retained as a multiset below).
    parent_edges={}
    toast_table_set=set(toast_parents.values())
    for row in value["dependencies"]:
        if row["object_class"]=="pg_class" and row["object_oid"] in toast_table_set and row["deptype"]=="i":
            parent=oid(row["reference_oid"])
            require(parent in toast_parents and toast_parents[parent]==row["object_oid"] and
                    row["reference_class"]=="pg_class" and row["object_subid"]==row["reference_subid"]==0 and
                    type(row["object_subid"]) is int and type(row["reference_subid"]) is int and
                    row["object_type"]=="toast table" and row["reference_type"]=="table" and
                    row["object_identity"]=="pg_toast."+toast_names[row["object_oid"]] and
                    row["reference_identity"]==parents[parent]["schema"]+"."+parents[parent]["name"] and
                    parent not in parent_edges)
            parent_edges[parent]=row["object_oid"]
    require(parent_edges==toast_parents)
    register("functions", "pg_proc", lambda r: [r["schema"], r["name"], "(" + r["arguments"] + ")"])
    register("types", "pg_type", lambda r: [r["schema"], r["name"]])
    def link(catalog, raw_oid, zero=False):
        x = oid(raw_oid, zero)
        if x == "0": return None
        require((catalog, x) in objects)
        return objects[catalog, x]
    register("constraints", "pg_constraint", lambda r: [r["schema"], r["name"]] +
             (link("pg_class", r["relation_oid"], True) or ["TYPE", r["type"]]))
    register("rules", "pg_rewrite", lambda r: link("pg_class", r["relation_oid"]) + [r["name"]])
    register("policies", "pg_policy", lambda r: link("pg_class", r["relation_oid"]) + [r["name"]])
    # Native RI trigger names carry allocation OIDs. Bind exact physical
    # constraint/relationship first, normalize only the generated suffix.
    for row in value["triggers"]:
        require(type(row["tgisinternal"]) is bool)
        constraint = link("pg_constraint", row["constraint_oid"], True)
        if row["tgisinternal"]:
            require(constraint is not None and re.fullmatch(r"RI_ConstraintTrigger_[ac]_[1-9][0-9]*", row["name"]) is not None)
            old = row["name"]
            new = re.sub(r"_[0-9]+$", "_OID", old)
            require('TRIGGER "' + old + '"' in row["definition"])
            row["definition"] = row["definition"].replace('TRIGGER "' + old + '"', 'TRIGGER "' + new + '"', 1)
            row["name"] = new
        else:
            require(constraint is None)
    register("triggers", "pg_trigger", lambda r: link("pg_class", r["relation_oid"]) + [r["name"], str(r["tgtype"])] +
             (link("pg_constraint", r["constraint_oid"], True) or []))
    # Replacing compact OIDs with stable identities can expand the JSON.
    # Reset cumulative charge for normalized output and enforce incrementally
    # BEFORE each group sort serializes rows or the final body is encoded.
    budget=0
    charge(2+len(value)+max(0,len(value)-1))
    for group, rows in value.items():
        for row in rows:
            if group == "dependencies":
                for side in ("object", "reference"):
                    typ, physical = row[side+"_class"], oid(row[side+"_oid"])
                    stable = objects.get((typ, physical))
                    identity=row[side+"_identity"]
                    if typ=="pg_class" and physical in toast_names:
                        subid=row[side+"_subid"]
                        require(type(subid) is int and subid>=0 and (subid==0 or subid in columns_by_toast[physical]))
                        expected="pg_toast."+toast_names[physical]
                        if subid: expected+="."+columns_by_toast[physical][subid][0]
                        require(identity==expected)
                    elif type(identity) is str and identity.startswith("pg_toast."):
                        require(False)
                    row[side+"_oid"] = stable if stable is not None else [
                        "EXTERNAL_OR_UNRECOGNIZED", row[side+"_type"], row[side+"_identity"]]
                    # Generated RI identity includes a physical trigger suffix;
                    # exact function/constraint/relation binding above is retained.
                    if stable is not None:
                        row[side+"_identity"] = stable
                continue
            if group == "namespace_members":
                stable = objects.get((row["class"], oid(row["oid"])))
                # Unknown namespace member remains explicit, never dropped.
                row["oid"] = stable if stable is not None else ["UNRECOGNIZED", row["identity"]]
                continue
            if group == "columns":
                require(link("pg_class",row["relation_oid"])==[row["schema"],row["relation"]])
                require(type(row["attnum"]) is int and row["attnum"]>0)
            if group == "indexes":
                require(link("pg_class",row["index_oid"]) is not None and link("pg_class",row["relation_oid"]) is not None)
            if group in {"rules","policies","sequences","triggers"}:
                require(link("pg_class",row["relation_oid"]) is not None)
            if group=="relations":
                row["toast_oid"]=link("pg_class",row["toast_oid"],True)
            if group in {"toast_relations","toast_indexes"}:
                # Dynamic catalog name becomes parent-bound identity only
                # after exact link/name checks above.
                row["name"]=link("pg_class",row["oid"])
                if group=="toast_relations":
                    row["toast_oid"]=None # native zero, proved above
                else:
                    row["toast_oid"]=link("pg_class",row["toast_oid"])
                    row["nested_toast_oid"]=None # native zero, proved above
            if group=="toast_columns":
                require(row["relation_oid"] in toast_names)
            if "oid" in row: row.pop("oid")
            for field in ("relation_oid","reference_oid","index_oid","child_oid","parent_oid"):
                if field in row:row[field] = link("pg_class", row[field], (field in {"reference_oid","index_oid"} and group=="constraints") or (field=="relation_oid" and group in {"constraints","types"}))
            if "constraint_oid" in row:row["constraint_oid"] = link("pg_constraint", row["constraint_oid"], True)
            if "function_oid" in row:
                x = oid(row["function_oid"])
                if ("pg_proc", x) not in objects:
                    require(row["tgisinternal"] and re.fullmatch(r'"?RI_FKey_[a-z_]+"?\(\)',row["function"]) is not None)
                row["function_oid"] = objects.get(("pg_proc", x), ["EXTERNAL_FUNCTION", row["function"]])
        bounded(group);bounded(rows)
        normalized = [canonical(row) for row in rows]
        if group == "dependencies":
            # Preserve every occurrence in sorted normalized output. A
            # duplicate is permitted only when its *physical source edge*
            # bytes were identical too. Distinct native edges collapsing to
            # the same semantic row remain an unsupported projection and
            # fail closed (including conflicting object identities/OIDs).
            require(len(normalized)==len(raw_dependency_edges))
            physical_by_normalized = {}
            for semantic, physical in zip(normalized,raw_dependency_edges,strict=True):
                if semantic in physical_by_normalized:
                    require(physical_by_normalized[semantic]==physical)
                else:
                    physical_by_normalized[semantic]=physical
        else:
            require(len(normalized) == len(set(normalized)))
        value[group] = sorted(rows, key=canonical)
    if return_details:
        return value,encoded,attribute_version_bytes
    return value


def observe_detached(raw):
    result,raw_bytes,attribute_versions=normalize(raw,return_details=True)
    body=canonical(result)
    return DetachedCatalogObservation(raw_bytes,body,hashlib.sha256(body).hexdigest(),
        attribute_versions,hashlib.sha256(attribute_versions).hexdigest())


def require_unchanged_ordinal1_attribute_versions(prior, evolved):
    """Detached exact same-allocation ancestry/ordinal2 addition check.

    Semantic rank equivalence across independent allocations is not an
    identity proof. Within one verified allocation keep each old physical
    token and relation OID exact. This source-only helper cannot issue
    authority or prove its detached arguments came from one native target.
    """
    def rows(observation):
        require(type(observation) is DetachedCatalogObservation and not observation.native_qualified and
                hashlib.sha256(observation.attribute_versions_bytes).hexdigest()==observation.attribute_versions_sha256)
        # Revalidate against exact captured raw, never trust a caller-edited
        # detached sidecar or replace it with the cross-allocation rank.
        verified=observe_detached(json.loads(observation.raw_bytes))
        require(verified==observation)
        values=json.loads(observation.attribute_versions_bytes)
        result={}
        for row in values:
            key=(row["schema"],row["relation"],row["attnum"])
            require(key not in result)
            result[key]=row
        return result
    old,new=rows(prior),rows(evolved)
    require(all(k in new and new[k]==v for k,v in old.items()))
    added={k:v for k,v in new.items() if k not in old}
    # Exact reviewed ordinal2 new receipt columns and UNIQUE-index attributes.
    receipt="config_mutation_receipts"
    receipt_names=("installation_id","intent_json","actor_kind","actor_id","target_kind","target_id")
    index_names={"f4_group_project_unique":("id","project_id"),
                 "f4_member_project_agent_unique":("id","project_id","agent_id"),
                 "f4_receipt_pair_unique":("mutation_id","audit_id","operation","command_digest","actor_kind","actor_id","target_kind","target_id"),
                 "f4_audit_pair_unique":("mutation_id","id","operation","command_digest","actor_kind","actor_id","target_kind","target_id")}
    expected={("boardroom_fresh",receipt,n):(name,"r") for n,name in enumerate(receipt_names,15)}
    expected.update({("boardroom_fresh",index,n):(name,"i") for index,names in index_names.items() for n,name in enumerate(names,1)})
    require(set(added)==set(expected))
    old_receipt=[r for k,r in old.items() if k[:2]==("boardroom_fresh",receipt)]
    require(len(old_receipt)==14 and {r["attnum"] for r in old_receipt}==set(range(1,15)))
    last=max(old_receipt,key=lambda r:r["attnum"]);physical=last["relationOid"]
    require(last["pgAttver"] is not None)
    prev=int(last["pgAttver"].split("=",1)[1])
    for key in sorted(added):
        row=added[key];name,kind=expected[key]
        require(row["attname"]==name and row["relkind"]==kind)
        if kind=="r":
            require(row["relationOid"]==physical and row["pgAttver"] is not None)
            current=int(row["pgAttver"].split("=",1)[1]);require(current>prev);prev=current
        else:
            require(row["pgAttver"] is None)
    return {"oldColumns":len(old),"addedColumns":len(added),
            "oldAttributeVersionsSha256":prior.attribute_versions_sha256,
            "evolvedAttributeVersionsSha256":evolved.attribute_versions_sha256}


def require_reviewed_evolved_catalog(_observation):
    """No runtime positive path before independent expected catalog freeze."""
    raise ValueError("fresh_config_native_catalog_unqualified")
