"""Pure negative contracts for offline C1 derivation; no database or network."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    "normalizer", Path(__file__).with_name("normalize-c1-archived-evidence.py"))
normalizer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(normalizer)


class NormalizationContract(unittest.TestCase):
    def test_only_leaves_not_aggregate(self):
        tap = b"""TAP version 13
# Subtest: \\#152 C1 postgres: leaf
ok 1 - \\#152 C1 postgres: leaf
# Subtest: aggregate
    # Subtest: child
    ok 1 - child
ok 2 - aggregate
"""
        self.assertEqual(normalizer.tap_leaves(tap), [
            ("#152 C1 postgres: leaf",), ("aggregate", "child")])

    def test_changed_child_or_parent_rejected(self):
        for tap in (
            b"# Subtest: p\n    # Subtest: a\n    ok 1 - b\nok 1 - p\n",
            b"# Subtest: p\nok 1 - xxx\n",
            b"# Subtest: p\n    # Subtest: a\n",
            b"# Subtest: p\nok 1 - p\n# Subtest: p\nok 2 - p\n",
        ):
            with self.subTest(tap=tap), self.assertRaises(normalizer.raw.VerificationError):
                normalizer.tap_leaves(tap)

    def test_unreviewed_map_same_size_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "map.json"
            path.write_bytes(b" " * normalizer.MAP_BYTES)
            with self.assertRaises(normalizer.raw.VerificationError):
                normalizer.read_map(path)

    def test_no_symlink_map_or_bad_size(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "map.json"
            path.write_bytes(b"{}")
            with self.assertRaises(normalizer.raw.VerificationError):
                normalizer.read_map(path)
            link = Path(directory) / "link.json"
            link.symlink_to(path)
            with self.assertRaises(OSError):
                normalizer.read_map(link)


if __name__ == "__main__":
    unittest.main()
