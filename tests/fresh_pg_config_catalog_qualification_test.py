"""Pure freeze/qualification value checks. No live source authority."""
import dataclasses
import json
from pathlib import Path
import sys
import unittest
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/"scripts"))
import fresh_pg_config_catalog_qualification as q
import fresh_pg_config_extension_catalog as c
import fresh_pg_config_extension_source as s
from fresh_pg_config_extension_catalog_test import fixture


class QualificationTests(unittest.TestCase):
    def test_exact_frozen_manifest_and_static_source_unchanged(self):
        spec=q.load_reviewed_expectation();m=json.loads(spec.manifest_bytes)
        self.assertEqual(spec.sha256,q.MANIFEST_SHA256)
        self.assertEqual(m["staticSourceManifestSha256"],s.MANIFEST_SHA256)
        self.assertEqual(m["extensionSqlSha256"],s.SQL_SHA256)
        self.assertEqual(m["expected"]["prior"]["sha256"],"77c986e2cbab440690ccced9345aa9ec066862c30af77063fde144c78ff3c65f")
        self.assertEqual(m["expected"]["evolved"]["sha256"],"5d4761f98fef0c9ff2b70180abc28f48b72535434af049a2585611343cb049c5")
        self.assertFalse(m["liveProofIssued"])
        self.assertEqual(sum(x["count"] for group in m["addedMultiset"].values() for x in group),327)
        self.assertFalse(any(m["removedCounts"].values()))
        static=json.loads(s.load_extension_source().manifest_bytes)
        self.assertEqual(sorted(x["row"]["name"] for x in m["addedMultiset"]["constraints"]),static["additions"]["constraints"])
        self.assertEqual(sorted(x["row"]["name"] for x in m["addedMultiset"]["triggers"] if not x["row"]["tgisinternal"]),static["additions"]["triggers"])

    def test_hash_bound_manifest_catalog_sql_and_queries(self):
        exp=q.load_reviewed_expectation()
        catalog_source=(ROOT/"scripts/fresh_pg_config_extension_catalog.py").read_bytes()
        static=s.load_extension_source()
        for raw,src,queries,sql in (
            (exp.manifest_bytes+b" ",catalog_source,c.QUERIES,static),
            (b"{}",catalog_source,c.QUERIES,static),
            (exp.manifest_bytes,catalog_source+b" ",c.QUERIES,static),
            (exp.manifest_bytes,catalog_source,{**c.QUERIES,"context":"SELECT 1"},static),
            (exp.manifest_bytes,catalog_source,c.QUERIES,dataclasses.replace(static,sql_sha256="0"*64))
        ):
            with self.assertRaisesRegex(ValueError,"fresh_config_catalog_qualification_mismatch"):
                q._verify_manifest(raw,src,queries,sql)

    def test_detached_nonmatching_or_fabricated_semantic_not_authority(self):
        obs=c.observe_detached(fixture()) # intentionally not full actual source
        self.assertFalse(obs.native_qualified)
        for phase in ("prior","evolved","unknown"):
            with self.assertRaises(ValueError):
                q.compare_catalog(obs,phase)
        forged=dataclasses.replace(obs,sha256="77c986e2cbab440690ccced9345aa9ec066862c30af77063fde144c78ff3c65f")
        with self.assertRaises(ValueError):q.compare_catalog(forged,"prior")
        raw=fixture();raw["context"][0]["composite_type_mismatch"]="warn"
        with self.assertRaises(ValueError):c.observe_detached(raw)

    def test_per_allocation_ref_shape_only_no_fixture_token_adoption(self):
        ref={"contract":q.ATTRIBUTE_REF,"qualificationManifestSha256":q.MANIFEST_SHA256,
             "phase":"prior","sha256":"1"*64,"bytes":206347,"columns":1247}
        self.assertEqual(q.validate_attribute_ref(ref,"prior"),ref)
        for key,bad in (("qualificationManifestSha256","0"*64),("phase","evolved"),("sha256","not-a-digest"),
                        ("bytes",0),("bytes",True),("bytes",c.MAX_BYTES+1),("columns",True),("columns",1274)):
            changed={**ref,key:bad}
            with self.subTest(key=key,bad=bad),self.assertRaisesRegex(ValueError,"fresh_config_catalog_qualification_mismatch"):
                q.validate_attribute_ref(changed,"prior")
        # Valid shape alone cannot grant source or live proof.
        with self.assertRaises(ValueError):
            q.verify_evolved_raw_lineage(c.observe_detached(fixture()),ref,
                 {**ref,"phase":"evolved","columns":1274})

if __name__=="__main__":unittest.main()
