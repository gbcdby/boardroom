import base64
import hashlib
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_resolver import BASE, REGISTRY_PATH, Response, resolve_preview

C, T, G = "a" * 40, "b" * 40, "c" * 40
APPROVED = {"commit": "d" * 40, "tree": "e" * 40}


class ResolverContracts(unittest.TestCase):
    def setUp(self):
        self.calls = []
        raw = json.dumps({"schema": 1, "candidates": {"choice": APPROVED}}).encode()
        size = len(raw)
        blob = hashlib.sha1(f"blob {size}\0".encode() + raw).hexdigest()
        self.entries = [
            ("", {"id": 1428690613, "full_name": "gbcdby/boardroom", "private": False}),
            ("/git/ref/heads/main", {"ref": "refs/heads/main", "object": {"type": "commit", "sha": C}}),
            ("/git/commits/" + C, {"sha": C, "tree": {"sha": T}}),
            ("/git/trees/" + T, {"sha": T, "truncated": False, "tree": [
                {"path": ".github", "mode": "040000", "type": "tree", "sha": G}]}),
            ("/git/trees/" + G, {"sha": G, "truncated": False, "tree": [
                {"path": REGISTRY_PATH, "mode": "100644", "type": "blob", "sha": blob, "size": size}]}),
            ("/git/blobs/" + blob, {"sha": blob, "size": size, "encoding": "base64",
                                   "content": base64.encodebytes(raw).decode("ascii")}),
        ]

    def get(self, url, limit):
        path, value = self.entries[len(self.calls)]
        self.calls.append(url)
        self.assertEqual(url, BASE + path)
        return Response(url, 200, json.dumps(value).encode())

    def check(self, get=None, name="choice"):
        self.calls.clear()
        return resolve_preview(get or self.get, name, APPROVED)

    def test_fixed_immutable_walk(self):
        out = self.check()
        self.assertEqual(out["registry"], {"commit": C, "tree": T})
        self.assertEqual(out["candidate"], APPROVED)
        self.assertEqual(len(self.calls), 6)

    def test_same_main_uses_fresh_ref_and_measured_original_only(self):
        frozen = json.dumps({"schema": 1, "candidates": {"choice": APPROVED}}).encode()
        self.assertEqual(resolve_preview(self.get, "choice", APPROVED,
                         measured_original=({"commit": C, "tree": T}, frozen))["candidate"], APPROVED)
        self.assertEqual(len(self.calls), 2)
        self.calls.clear()
        removed = b'{"schema":1,"candidates":{}}'
        with self.assertRaisesRegex(ValueError, "withdrawn"):
            resolve_preview(self.get, "choice", APPROVED,
                            measured_original=({"commit": C, "tree": T}, removed))
        self.assertEqual(len(self.calls), 2)

    def test_current_main_changes_still_fetch_exact_full_tree(self):
        self.assertEqual(resolve_preview(self.get, "choice", APPROVED, measured_original=(
                         {"commit": "9" * 40, "tree": "8" * 40},
                         b'{"schema":1,"candidates":{}}'))["candidate"], APPROVED)
        self.assertEqual(len(self.calls), 6)

    def test_wrong_transport_and_bounds(self):
        for response in (Response("https://other.example/", 200, b"{}"),
                         Response(BASE, 302, b"{}"), Response(BASE, 200, b" " * 65537),
                         Response(BASE, 200, b'{"id":1,"id":2}')):
            with self.subTest(status=response.status), self.assertRaises(ValueError):
                self.check(lambda _url, _limit: response)

    def test_disabled_missing_and_nonregular_registry(self):
        entries = self.entries[4][1]["tree"]
        original = entries.pop()
        with self.assertRaisesRegex(ValueError, "missing"):
            self.check()
        entries.append(original)
        for mode in ("120000", "100755"):
            original["mode"] = mode
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "Git mode"):
                self.check()

    def test_inconsistent_identity_or_blob(self):
        for index, key, wrong in ((0, "id", "1428690613"), (2, "sha", "f" * 40),
                                  (3, "truncated", True), (5, "content", "eA==")):
            record = self.entries[index][1]
            original = record[key]
            record[key] = wrong
            try:
                with self.subTest(key=key), self.assertRaises(ValueError):
                    self.check()
            finally:
                record[key] = original

    def test_candidate_is_not_a_lookup_input(self):
        with self.assertRaisesRegex(ValueError, "invalid frozen candidate"):
            self.check(name="https://other.example/ref")
        self.assertEqual(self.calls, [BASE + path for path, _ in self.entries])


if __name__ == "__main__":
    unittest.main(verbosity=2)
