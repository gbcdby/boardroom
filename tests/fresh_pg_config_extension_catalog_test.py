"""Pure detached catalog controls, deliberately no native qualification."""
import copy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_config_extension_catalog as c


def fixture():
    value = {kind: [] for kind in c.QUERIES}
    value["context"] = [{"version":"160016","encoding":"UTF8","search_path":"pg_catalog",
                         "replication_role":"origin","composite_type_mismatch":"error","current_user":"owner","session_user":"owner"}]
    value["schemas"] = [{"oid":str(n),"schema":name,"owner":"pg_database_owner" if name=="public" else "owner","acl":None}
                        for n,name in enumerate(c.SCHEMAS,11000)]
    return value


def append_relation(raw,physical,name,kind,columns,token=None):
    relation={key:"x" for key in c.FIELDS["relations"]}
    relation.update(oid=physical,schema=c.SCHEMAS[0],name=name,kind=kind,owner="owner",has_toast=False,toast_oid="0")
    raw["relations"].append(relation)
    if kind=="r":
        typ={key:"x" for key in c.FIELDS["types"]}
        typ.update(oid=str(int(physical)+10000),schema=c.SCHEMAS[0],name=name,typtype="c",typcategory="C",relation_oid=physical)
        raw["types"].append(typ)
    for attnum,attname in enumerate(columns,1):
        column={key:None for key in c.FIELDS["columns"]}
        column.update(relation_oid=physical,schema=c.SCHEMAS[0],relation=name,attnum=attnum,attname=attname,
                      type="text",attisdropped=False,attoptions=None if token is None else ["pg_attver="+str(token)])
        raw["columns"].append(column)
    return relation


def attribute_fixture(token=1000,evolved=False):
    raw=fixture();physical="12400";name="config_mutation_receipts"
    append_relation(raw,physical,name,"r",["old_"+str(i) for i in range(1,15)],token)
    if evolved:
        for attnum,column_name in enumerate(("installation_id","intent_json","actor_kind","actor_id","target_kind","target_id"),15):
            row=copy.deepcopy(raw["columns"][0])
            row.update(attnum=attnum,attname=column_name,attoptions=["pg_attver="+str(token+attnum)])
            raw["columns"].append(row)
        for n,(index,names) in enumerate({"f4_group_project_unique":("id","project_id"),
                "f4_member_project_agent_unique":("id","project_id","agent_id"),
                "f4_receipt_pair_unique":("mutation_id","audit_id","operation","command_digest","actor_kind","actor_id","target_kind","target_id"),
                "f4_audit_pair_unique":("mutation_id","id","operation","command_digest","actor_kind","actor_id","target_kind","target_id")}.items(),1):
            append_relation(raw,str(int(physical)+n),index,"i",names)
    return raw


def toast_fixture(parent="12400",toast="12401",index="12402"):
    raw=fixture()
    relation=append_relation(raw,parent,"table_a","r",["value"],int(parent)+10)
    relation.update(has_toast=True,toast_oid=toast)
    toast_name="pg_toast_"+parent
    raw["toast_relations"]=[{"parent_oid":parent,"oid":toast,"schema":"pg_toast","name":toast_name,
        "kind":"t","owner":"owner","acl":None,"relpersistence":"p","reltablespace":"0","reloptions":None,
        "type_oid":"0","toast_oid":"0","access_method":"heap"}]
    row={key:False for key in c.FIELDS["toast_indexes"]}
    row.update(parent_oid=parent,toast_oid=toast,oid=index,schema="pg_toast",name=toast_name+"_index",
        kind="i",owner="owner",acl=None,relpersistence="p",reltablespace="0",reloptions=None,
        type_oid="0",nested_toast_oid="0",access_method="btree",indisunique=True,indisvalid=True,
        indisready=True,indislive=True,expressions=None,predicate=None,
        definition="CREATE UNIQUE INDEX "+toast_name+"_index ON pg_toast."+toast_name+" USING btree (chunk_id, chunk_seq)")
    raw["toast_indexes"]=[row]
    for physical,names in ((toast,[("chunk_id","oid"),("chunk_seq","integer"),("chunk_data","bytea")]),
                           (index,[("chunk_id","oid"),("chunk_seq","integer")])):
        for attnum,(name,kind) in enumerate(names,1):
            col={key:None for key in c.FIELDS["toast_columns"]}
            col.update(relation_oid=physical,attnum=attnum,attname=name,type=kind,attisdropped=False)
            raw["toast_columns"].append(col)
    raw["dependencies"]=[
        {"object_class":"pg_class","object_oid":toast,"object_subid":0,"object_type":"toast table",
         "object_identity":"pg_toast."+toast_name,"reference_class":"pg_class","reference_oid":parent,
         "reference_subid":0,"reference_type":"table","reference_identity":"boardroom_fresh.table_a","deptype":"i"},
        {"object_class":"pg_class","object_oid":index,"object_subid":0,"object_type":"index",
         "object_identity":"pg_toast."+toast_name+"_index","reference_class":"pg_class","reference_oid":toast,
         "reference_subid":1,"reference_type":"table column","reference_identity":"pg_toast."+toast_name+".chunk_id","deptype":"a"}
    ]
    return raw


class DetachedTests(unittest.TestCase):
    def test_fixed_complete_queries_and_no_positive_issuer(self):
        self.assertEqual(set(c.QUERIES),set(c.FIELDS))
        self.assertTrue(all(sql.lstrip().startswith(("SELECT","WITH")) for sql in c.QUERIES.values()))
        raw = fixture() # synthetic intentionally incomplete actual PG catalog
        snapshot = c.observe_detached(raw)
        self.assertFalse(snapshot.native_qualified)
        self.assertEqual(snapshot, c.observe_detached(copy.deepcopy(raw)))
        with self.assertRaisesRegex(ValueError,"fresh_config_native_catalog_unqualified"):
            c.require_reviewed_evolved_catalog(snapshot)

    def test_physical_oid_normalization_keeps_identity(self):
        raw = fixture()
        changed = copy.deepcopy(raw)
        changed["schemas"][0]["oid"]="12000"
        original, other = c.observe_detached(raw), c.observe_detached(changed)
        self.assertEqual(original.sha256,other.sha256)
        self.assertNotEqual(original.raw_bytes,other.raw_bytes)
        changed["schemas"][0]["owner"]="other"
        self.assertNotEqual(original.sha256,c.observe_detached(changed).sha256)

    def test_bad_scope_shape_duplicate_and_external_links(self):
        controls=[]
        raw=fixture();raw.pop("dependencies");controls.append(raw)
        raw=fixture();raw["context"][0]["replication_role"]="replica";controls.append(raw)
        raw=fixture();raw["schemas"][1]["oid"]=raw["schemas"][0]["oid"];controls.append(raw)
        raw=fixture();raw["schemas"][0]["unexpected"]=True;controls.append(raw)
        raw=fixture();raw["inheritance"]=[{"child_oid":"777","parent_oid":"888","inhseqno":1,"inhdetachpending":False}];controls.append(raw)
        for raw in controls:
            with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
                c.observe_detached(raw)

    def test_unrelated_namespace_public_objects_and_preallocation_budget(self):
        raw=fixture()
        raw["schemas"].append({"oid":"777","schema":"shadow","owner":"owner","acl":None})
        with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
            c.observe_detached(raw)
        raw=fixture()
        raw["namespace_members"].append({"schema":"public","class":"pg_collation","oid":"777","objsubid":0,
            "refobjsubid":0,"deptype":"n","type":"collation","identified_schema":"public",
            "identified_name":"extra","identity":"public.extra"})
        with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
            c.observe_detached(raw)
        raw=fixture()
        # Repeated aliases keep test input allocation tiny; the encoded
        # aggregate would exceed the limit. No canonical encoder may run.
        row={key:"x" for key in c.FIELDS["roles"]};row["rolconfig"]="x"*262144
        raw["roles"]=[row]*70
        with patch.object(c,"canonical",side_effect=AssertionError("full encoder called")):
            with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
                c.observe_detached(raw)

    def test_json_escape_expansion_budget(self):
        raw=fixture()
        row={key:"x" for key in c.FIELDS["roles"]}
        row["rolconfig"]=chr(0)*262144
        raw["roles"]=[row]*12
        # Raw scalar UTF-8 bytes are under the per-cell bound, but JSON
        # escapes make the aggregate exceed the fixed encoded-byte bound.
        with patch.object(c,"canonical",side_effect=AssertionError("full encoder called")):
            with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
                c.observe_detached(raw)

    def test_compact_oid_reference_expansion_bounded_before_sort(self):
        raw=fixture()
        relation={key:"x" for key in c.FIELDS["relations"]}
        relation.update(oid="12345",schema=c.SCHEMAS[0],name="x"*262144,has_toast=False,toast_oid="0")
        raw["relations"].append(relation)
        raw["inheritance"]=[{"child_oid":"12345","parent_oid":"12345","inhseqno":i,
                             "inhdetachpending":False} for i in range(40)]
        actual=c.canonical
        calls=[]
        def monitor(value):
            if type(value) is dict and "child_oid" in value:
                raise AssertionError("expanded row encoded before budget")
            calls.append(True)
            return actual(value)
        with patch.object(c,"canonical",side_effect=monitor):
            with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
                c.observe_detached(raw)
        self.assertTrue(calls)

    def test_pg_attver_rank_presence_safe_setting_and_nonsemantic_token(self):
        raw=attribute_fixture(1000,True);other=attribute_fixture(9000,True)
        a,b=c.observe_detached(raw),c.observe_detached(other)
        self.assertEqual(a.sha256,b.sha256)
        self.assertNotEqual(a.attribute_versions_sha256,b.attribute_versions_sha256)
        values=json.loads(a.normalized_bytes)["columns"]
        receipt=sorted([v for v in values if v["relation"]=="config_mutation_receipts"],key=lambda v:v["attnum"])
        self.assertEqual([v["attoptions"][0]["lsnRank"] for v in receipt],[1]*14+[2,3,4,5,6,7])
        for mode,mutate in (
            ("missing",lambda r:r["columns"][0].update(attoptions=None)),
            ("negative",lambda r:r["columns"][0].update(attoptions=["pg_attver=-1"])),
            ("zero",lambda r:r["columns"][0].update(attoptions=["pg_attver=0"])),
            ("leading_zero",lambda r:r["columns"][0].update(attoptions=["pg_attver=01000"])),
            ("overflow",lambda r:r["columns"][0].update(attoptions=["pg_attver=18446744073709551616"])),
            ("duplicate",lambda r:r["columns"][0].update(attoptions=["pg_attver=1000","pg_attver=1000"])),
            ("mixed",lambda r:r["columns"][0].update(attoptions=["pg_attver=1000","n_distinct=-1"])),
            ("real_option",lambda r:r["columns"][0].update(attoptions=["n_distinct=-1"])),
            ("nonmonotonic",lambda r:r["columns"][1].update(attoptions=["pg_attver=999"])),
            ("foreign_rowtype",lambda r:r["types"][0].update(name="other")),
            ("missing_guc",lambda r:r["context"][0].pop("composite_type_mismatch")),
            ("warn",lambda r:r["context"][0].update(composite_type_mismatch="warn")),
            ("disabled",lambda r:r["context"][0].update(composite_type_mismatch="disabled"))
        ):
            bad=copy.deepcopy(raw);mutate(bad)
            with self.subTest(mode=mode),self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
                c.observe_detached(bad)
        # Valid monotonic but changed epoch partition is semantic drift.
        changed=copy.deepcopy(raw)
        changed["columns"][13]["attoptions"]=["pg_attver=1001"]
        self.assertNotEqual(c.observe_detached(changed).sha256,a.sha256)

    def test_same_allocation_old_tokens_exact_and_receipt_additions(self):
        old=c.observe_detached(attribute_fixture(1000))
        new=c.observe_detached(attribute_fixture(1000,True))
        result=c.require_unchanged_ordinal1_attribute_versions(old,new)
        self.assertEqual((result["oldColumns"],result["addedColumns"]),(14,27))
        other=c.observe_detached(attribute_fixture(9000,True))
        self.assertEqual(other.sha256,new.sha256)
        with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
            c.require_unchanged_ordinal1_attribute_versions(old,other)
        raw=attribute_fixture(1000,True)
        raw["columns"][14]["attoptions"]=["pg_attver=1000"] # not strictly newer
        with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
            c.require_unchanged_ordinal1_attribute_versions(old,c.observe_detached(raw))

    def test_toast_parent_linked_catalog_stable_and_multiplicity(self):
        left=toast_fixture()
        right=toast_fixture("12500","12501","12502")
        a,b=c.observe_detached(left),c.observe_detached(right)
        self.assertNotEqual(a.raw_bytes,b.raw_bytes)
        self.assertEqual(a.sha256,b.sha256)
        norm=json.loads(a.normalized_bytes)
        self.assertEqual(norm["toast_relations"][0]["name"],["boardroom_fresh","table_a","TOAST_TABLE"])
        self.assertEqual(norm["toast_indexes"][0]["name"],["boardroom_fresh","table_a","TOAST_INDEX"])
        self.assertEqual(norm["toast_indexes"][0]["definition"],"USING btree (chunk_id, chunk_seq)")
        left["dependencies"].append(copy.deepcopy(left["dependencies"][1]))
        more=c.observe_detached(left)
        self.assertNotEqual(a.sha256,more.sha256)
        self.assertEqual(len(json.loads(more.normalized_bytes)["dependencies"]),3)
        self.assertFalse(more.native_qualified)

    def test_toast_orphan_multiparent_wrong_link_and_unknown_denied(self):
        variants=[
            ("missing_table",lambda r:r["toast_relations"].clear()),
            ("missing_index",lambda r:r["toast_indexes"].clear()),
            ("wrong_reltoastrelid",lambda r:r["relations"][0].update(toast_oid="777")),
            ("wrong_parent",lambda r:r["toast_relations"][0].update(parent_oid="777")),
            ("wrong_name",lambda r:r["toast_relations"][0].update(name="pg_toast_777")),
            ("wrong_index_table",lambda r:r["toast_indexes"][0].update(toast_oid="777")),
            ("wrong_index_definition",lambda r:r["toast_indexes"][0].update(definition="CREATE UNIQUE INDEX wrong ON pg_toast.pg_toast_12400 USING btree (chunk_id, chunk_seq)")),
            ("unexpected_type",lambda r:r["toast_relations"][0].update(type_oid="777")),
            ("extra_type",lambda r:r["toast_types"].append({"oid":"777","name":"extra","typtype":"c","typcategory":"C","relation_oid":"12401","owner":"owner"})),
            ("orphan_extra",lambda r:r["toast_extras"].append({"oid":"777","name":"orphan","kind":"t"})),
            ("missing_parent_edge",lambda r:r["dependencies"].pop(0)),
            ("wrong_parent_edge",lambda r:r["dependencies"][0].update(reference_oid="777")),
            ("conflicting_parent_identity",lambda r:r["dependencies"][0].update(reference_identity="boardroom_fresh.other")),
            ("duplicate_parent_edge",lambda r:r["dependencies"].append(copy.deepcopy(r["dependencies"][0]))),
            ("unknown_toast_edge",lambda r:r["dependencies"][1].update(reference_oid="777")),
            ("wrong_chunk_link",lambda r:r["dependencies"][1].update(reference_identity="pg_toast.pg_toast_12400.chunk_data")),
            ("orphan_column",lambda r:r["toast_columns"][0].update(relation_oid="777"))
        ]
        for label,mutate in variants:
            raw=toast_fixture();mutate(raw)
            with self.subTest(label=label),self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
                c.observe_detached(raw)
        raw=toast_fixture()
        other={**raw["relations"][0],"oid":"12600","name":"table_b"}
        raw["relations"].append(other)
        with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
            c.observe_detached(raw)

    def test_dependency_physical_multiset_preserved_not_deduplicated(self):
        raw=fixture()
        row={"object_class":"pg_namespace","object_oid":raw["schemas"][0]["oid"],"object_subid":0,
             "object_type":"schema","object_identity":c.SCHEMAS[0],
             "reference_class":"pg_namespace","reference_oid":raw["schemas"][1]["oid"],"reference_subid":0,
             "reference_type":"schema","reference_identity":c.SCHEMAS[1],"deptype":"a"}
        raw["dependencies"]=[row]
        single=c.observe_detached(raw)
        raw["dependencies"].append(copy.deepcopy(row))
        repeated=c.observe_detached(raw)
        self.assertNotEqual(single.sha256,repeated.sha256)
        rows=json.loads(repeated.normalized_bytes)["dependencies"]
        self.assertEqual(len(rows),2);self.assertEqual(rows[0],rows[1])
        raw["dependencies"].append(copy.deepcopy(row))
        triple=c.observe_detached(raw)
        self.assertNotEqual(repeated.sha256,triple.sha256)
        self.assertEqual(len(json.loads(triple.normalized_bytes)["dependencies"]),3)
        # Same semantic projection but conflicting physical edge identity
        # is NOT an actual identical raw duplicate.
        raw["dependencies"][1]["object_identity"]="shadow_conflicting_identity"
        with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
            c.observe_detached(raw)

    def test_namespace_extra_and_dependency_preserved(self):
        raw=fixture()
        row={"schema":c.SCHEMAS[0],"class":"pg_collation","oid":"12345","objsubid":0,
             "refobjsubid":0,"deptype":"n","type":"collation","identified_schema":c.SCHEMAS[0],
             "identified_name":"fake_extra","identity":"boardroom_fresh.fake_extra"}
        extra=copy.deepcopy(raw);extra["namespace_members"].append(row)
        self.assertNotEqual(c.observe_detached(raw).sha256,c.observe_detached(extra).sha256)
        extra["namespace_members"].append(copy.deepcopy(row))
        with self.assertRaisesRegex(ValueError,"fresh_config_catalog_observation_mismatch"):
            c.observe_detached(extra)


if __name__=="__main__":
    unittest.main()
