import hashlib
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_registry import MAX_BYTES, REPOSITORY_ID, admit_registered_candidate

FROZEN = {"commit": "a" * 40, "tree": "b" * 40}
MAIN = {"commit": "c" * 40, "tree": "d" * 40}


class RegistryContracts(unittest.TestCase):
    def check(self, raw, **overrides):
        args = dict(repository_id=REPOSITORY_ID, current_ref="refs/heads/main",
                    current_main=MAIN, fetched_commit=MAIN["commit"], candidate_id="preview",
                    frozen_candidate=FROZEN)
        return admit_registered_candidate(raw, **(args | overrides))

    def raw(self, records=None, schema=1):
        return json.dumps({"schema": schema, "candidates": {"preview": FROZEN}
                           if records is None else records}).encode()

    def test_frozen_pair_on_newer_main(self):
        raw = self.raw()
        out = self.check(raw)
        self.assertEqual(out["registry"], MAIN)
        self.assertEqual(out["candidate"], FROZEN)
        self.assertEqual(out["registry_sha256"], hashlib.sha256(raw).hexdigest())

    def test_wrong_repository_ref_or_immutable_read(self):
        for override in (dict(repository_id=str(REPOSITORY_ID)), dict(repository_id=1),
                         dict(current_ref="refs/heads/other"), dict(fetched_commit="e" * 40)):
            with self.subTest(override=override), self.assertRaises(ValueError):
                self.check(self.raw(), **override)

    def test_withdrawn_and_changed_pair(self):
        with self.assertRaisesRegex(ValueError, "withdrawn"):
            self.check(self.raw({}))
        with self.assertRaisesRegex(ValueError, "pair changed"):
            self.check(self.raw({"preview": {**FROZEN, "tree": "e" * 40}}))

    def test_duplicate_keys_at_all_levels(self):
        pair = json.dumps(FROZEN)
        for raw in ('{"schema":1,"schema":1,"candidates":{}}',
                    '{"schema":1,"candidates":{"preview":'+pair+',"preview":'+pair+'}}',
                    '{"schema":1,"candidates":{"preview":{"commit":1,"commit":2}}}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "duplicate"):
                self.check(raw.encode())

    def test_types_size_and_fields(self):
        for bad in (b"", b" " * (MAX_BYTES + 1), bytes([255]), self.raw(schema=True),
                    b'{"schema":1,"candidates":{},"extra":false}',
                    self.raw({"preview": {**FROZEN, "extra": True}}), self.raw({"preview": []}),
                    self.raw({"refs/heads/main": FROZEN}), b'{"schema":NaN,"candidates":{}}'):
            with self.subTest(size=len(bad)), self.assertRaises(ValueError):
                self.check(bad)


if __name__ == "__main__":
    unittest.main(verbosity=2)
