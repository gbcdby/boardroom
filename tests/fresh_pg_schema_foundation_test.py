"""Source-only fresh ordinal 1 structural contract. Never executes SQL."""
import hashlib
import json
from pathlib import Path
import re
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import fresh_pg_schema_foundation as f


class FoundationSourceTests(unittest.TestCase):
    def setUp(self):
        self.source = f.load_foundation_source()
        self.sql = self.source.sql_bytes.decode("utf-8")
        self.manifest = json.loads(self.source.manifest_bytes)

    def test_exact_source_pins_and_no_caller_path(self):
        self.assertEqual(self.source.ordinal,1)
        self.assertEqual(self.source.name,"fresh_installation_foundation")
        self.assertEqual(hashlib.sha256(self.source.sql_bytes).hexdigest(), self.source.sql_sha256)
        self.assertEqual(hashlib.sha256(self.source.manifest_bytes).hexdigest(), self.source.manifest_sha256)
        self.assertEqual(self.manifest["sqlSha256"],self.source.sql_sha256)
        for sql, manifest in [(self.source.sql_bytes+b" ",self.source.manifest_bytes),
                              (self.source.sql_bytes,self.source.manifest_bytes+b" ")]:
            with self.assertRaisesRegex(ValueError,"fresh_foundation_source_mismatch"):
                f._verified(sql,manifest)
        self.assertTrue(self.manifest["expectedOnly"])
        self.assertEqual(self.manifest["nativeQualification"],"NOT_RUN")

    def test_empty_gate_and_transaction_owned_by_caller(self):
        # Static exact SQL shape, not a native PG parser or execution proof.
        self.assertNotRegex(self.sql,r"(?im)^\s*(INSERT\s+INTO|UPDATE\s+[^\n]+\s+SET|DELETE\s+FROM|COMMIT;|BEGIN;|TRUNCATE\s+TABLE|DROP\s+)")
        self.assertNotIn("config_authority",self.sql)
        self.assertNotIn("config_activation_receipts",self.sql)
        self.assertNotIn("legacy_config_captures",self.sql)
        tables={x["name"]:x for x in self.manifest["tables"]}
        self.assertEqual(tables["fresh_installation_gate"]["rowsAfterF2"],0)
        self.assertIn("ledger row",tables["fresh_schema_migrations"]["rowsAfterF2"])
        self.assertIn("REFERENCES boardroom_fresh.storage_maintenance(database_instance_id) ON UPDATE RESTRICT ON DELETE RESTRICT",self.sql)
        self.assertIn("provenance_digest=encode(sha256(convert_to(provenance_payload,'UTF8')),'hex')",self.sql)
        self.assertIn("provenance_bytes=octet_length(provenance_payload)",self.sql)
        for clause in ("state='prepared' AND owner IS NULL", "state='committed' AND owner IS NOT NULL AND owner='fresh-profile'",
                       "state='cancelled' AND owner IS NULL","cancel_fence_digest IS NOT NULL",
                       "IF NEW.state IS DISTINCT FROM 'prepared'","OLD.state IS DISTINCT FROM 'prepared'",
                       "OR NEW.state NOT IN ('committed','cancelled')","IS DISTINCT FROM\n         ROW(OLD.singleton"):
            self.assertIn(clause,self.sql)

    def test_independent_expected_manifest_columns_constraints_indices(self):
        type_of={"INTEGER":"integer","BIGINT":"bigint","TEXT":"text","TIMESTAMPTZ":"timestamp with time zone"}
        tables=re.findall(r"CREATE TABLE boardroom_fresh_internal\.([a-z_]+) \(\n(.+?)\n\);",self.sql,re.S)
        self.assertEqual([n for n,_ in tables],[t["name"] for t in self.manifest["tables"]])
        for (name,body), expected in zip(tables,self.manifest["tables"]):
            actual_columns=[{"name":n,"type":type_of[t],"nullable":not bool(nn)}
                            for n,t,nn in re.findall(r"(?m)^  ([a-z_][a-z_0-9]*) (INTEGER|BIGINT|TEXT|TIMESTAMPTZ)( NOT NULL)?,",body)]
            self.assertEqual(actual_columns,expected["columns"],name)
            actual_names=re.findall(r"CONSTRAINT ([a-z_]+) ",body)
            self.assertEqual(set(actual_names),{c["name"] for c in expected["constraints"]},name)
            self.assertEqual(len(actual_names),len(set(actual_names)))
            for key in expected["indices"]:
                kind="PRIMARY KEY" if key["primary"] else "UNIQUE"
                self.assertIn(f"CONSTRAINT {key['name']} {kind}({','.join(key['columns'])})",body)
            self.assertIn(f"ALTER TABLE boardroom_fresh_internal.{name} OWNER TO boardroom_fresh_internal_owner;",self.sql)

    def test_owner_function_trigger_and_no_public_grants(self):
        role=self.manifest["ownerRole"]
        self.assertIn("CREATE ROLE "+role["name"]+" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS",self.sql)
        self.assertIn("REVOKE ALL ON SCHEMA boardroom_fresh_internal FROM PUBLIC;",self.sql)
        self.assertIn("ALTER DEFAULT PRIVILEGES FOR ROLE boardroom_fresh_internal_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;",self.sql)
        self.assertNotRegex(self.sql,r"(?im)^\s*GRANT\b")
        self.assertNotIn("SECURITY DEFINER",self.sql)
        defs=re.findall(r"CREATE FUNCTION boardroom_fresh_internal\.([a-z_]+)\(\) RETURNS trigger\nLANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS (\$[a-z_]+\$)(.*?)\2;",self.sql,re.S)
        self.assertEqual(len(defs),len(self.manifest["functions"]))
        for (name,_,body), expected in zip(defs,self.manifest["functions"]):
            self.assertEqual(name,expected["name"])
            self.assertEqual(hashlib.sha256(body.encode()).hexdigest(),expected["bodySha256"])
            self.assertIn(f"ALTER FUNCTION boardroom_fresh_internal.{name}() OWNER TO boardroom_fresh_internal_owner;",self.sql)
        for table in self.manifest["tables"]:
            for trigger in table["triggers"]:
                exact=f"CREATE TRIGGER {trigger['name']}\n  BEFORE {' OR '.join(trigger['events'])} ON boardroom_fresh_internal.{table['name']}\n  FOR EACH {trigger['level']} EXECUTE FUNCTION boardroom_fresh_internal.{trigger['functionName']}();"
                self.assertIn(exact,self.sql)


if __name__=="__main__":
    unittest.main()
