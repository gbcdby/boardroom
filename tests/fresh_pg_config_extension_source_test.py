"""Pure source contract tests. No PostgreSQL service, driver, SQL execution."""
import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import fresh_pg_config_extension_source as extension


class ExtensionSourceTests(unittest.TestCase):
    def setUp(self):
        self.src = extension.load_extension_source()
        self.manifest = json.loads(self.src.manifest_bytes)
        self.predecessor = {
            key: (ROOT / key).read_bytes()
            for key in self.manifest["predecessor"]["sourcePins"]
        }
        self.sql = self.src.sql_bytes.decode()

    def test_exact_source_and_explicit_unqualified_catalog(self):
        self.assertEqual(self.src.ordinal, 2)
        self.assertEqual(self.manifest["predecessor"]["freshOrdinal"], 1)
        self.assertEqual(self.manifest["predecessor"]["commonOrdinal"], 25)
        self.assertEqual(self.manifest["nativeQualification"], "NOT_RUN")
        self.assertIsNone(self.manifest["catalogProof"]["reviewedExpectedNativeBytesSha256"])
        self.assertEqual(self.src, extension._verify(self.src.sql_bytes,
                         self.src.manifest_bytes, self.predecessor))

    def test_sql_manifest_roster_exact(self):
        adds = self.manifest["additions"]
        self.assertEqual(sorted(re.findall(r"ADD CONSTRAINT (f4_[a-z_]+)", self.sql)), adds["constraints"])
        self.assertEqual(sorted(re.findall(r"CREATE TRIGGER (f4_[a-z_]+)", self.sql)), adds["triggers"])
        self.assertEqual(re.findall(r"ADD COLUMN ([a-z_]+) TEXT NOT NULL", self.sql), adds["receiptColumns"])
        self.assertEqual(adds["newTables"], [])
        self.assertEqual(adds["newRoles"], [])
        self.assertEqual(adds["newGrants"], [])
        self.assertEqual(len(adds["constraints"]), len(set(adds["constraints"])))
        self.assertEqual(len(adds["triggers"]), len(set(adds["triggers"])))

    def test_no_runtime_entry_or_schema_history_mutation(self):
        self.assertNotRegex(re.sub(r"\$f4_guard\$[\s\S]*?\$f4_guard\$", "", self.sql), r"(?im)^\s*(BEGIN|COMMIT|ROLLBACK|INSERT INTO|DELETE FROM|UPDATE|DROP|GRANT|CREATE ROLE|CREATE TABLE)\b(?!;)")
        # PL/pgSQL guard body is not a SQL transaction. Generic BEGIN above
        # is separately exempted by matching only statements outside dollar quote.
        self.assertNotIn("ALTER TABLE boardroom_fresh_internal.fresh_installation_gate", self.sql)
        self.assertNotIn("ALTER TABLE boardroom_fresh_internal.fresh_schema_migrations", self.sql)

    def test_reciprocal_pair_existing_tables_and_result_refs(self):
        for name, target in (("f4_receipt_audit_pair_fk", "config_mutation_audit"),
                             ("f4_audit_receipt_pair_fk", "config_mutation_receipts")):
            clause = self.sql.split("ADD CONSTRAINT " + name, 1)[1].split(";", 1)[0]
            self.assertIn("REFERENCES boardroom_fresh." + target, clause)
            self.assertIn("DEFERRABLE INITIALLY DEFERRED", clause)
            for key in ("mutation_id", "operation", "command_digest", "actor_kind", "actor_id", "target_kind", "target_id"):
                self.assertEqual(clause.count(key), 2)
        for name in ("f4_receipt_profile_result_fk", "f4_receipt_binding_result_fk"):
            clause = self.sql.split("ADD CONSTRAINT " + name, 1)[1].split(",", 3)[-1]
            self.assertIn("MATCH FULL", clause)
        self.assertIn("AND result_binding_id IS NULL AND result_binding_revision IS NULL AND result_binding_digest IS NULL", self.sql)
        self.assertIn("AND result_profile_agent_id IS NULL AND result_profile_revision IS NULL AND result_profile_digest IS NULL", self.sql)

    def test_source_and_predecessor_drift(self):
        def verify(sql=self.src.sql_bytes, manifest=self.src.manifest_bytes, predecessor=self.predecessor):
            return extension._verify(sql, manifest, predecessor)
        for sql, manifest, pred in (
            (self.src.sql_bytes + b" ", self.src.manifest_bytes, self.predecessor),
            (self.src.sql_bytes, b"\xef\xbb\xbf" + self.src.manifest_bytes, self.predecessor),
            (self.src.sql_bytes, self.src.manifest_bytes + b"\n", self.predecessor),
            (self.src.sql_bytes, self.src.manifest_bytes, {}),
            (self.src.sql_bytes, self.src.manifest_bytes, {**self.predecessor, "extra": b""}),
        ):
            with self.subTest(sql=sql[:20], manifest=manifest[:20], pred=len(pred)):
                with self.assertRaisesRegex(ValueError, "fresh_config_extension_source_mismatch"):
                    verify(sql, manifest, pred)
        for key in self.predecessor:
            with self.subTest(path=key):
                with self.assertRaisesRegex(ValueError, "fresh_config_extension_source_mismatch"):
                    verify(predecessor={**self.predecessor, key: self.predecessor[key] + b" "})


if __name__ == "__main__":
    unittest.main()
