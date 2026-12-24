"""Deterministic unit checks; no real database, network, or artifact extraction."""
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile
import zlib

spec = importlib.util.spec_from_file_location("c1archive", Path(__file__).with_name("verify-c1-archived-receipts.py"))
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)


class OfflineArchiveContracts(unittest.TestCase):
    def test_trusted_anchor_fixed_mode_and_per_archive_pins(self):
        a = ci.load_anchor()
        self.assertEqual(a["run_id"], "51556477905")
        self.assertEqual(a["head"], "5a72552a3a862bed1fb09fd75dc7e3593781859a")
        self.assertEqual(len(a["source_pins"]), 42)
        self.assertEqual(list(a["entries"]), list(ci.ENTRIES))
        self.assertEqual([s["tests"] for s in a["entries"].values()], [5, 5, 9])
        for key in ("artifact_id", "job_id", "zip_sha256", "tap_sha256"):
            self.assertEqual(len({s[key] for s in a["entries"].values()}), 3)
        with tempfile.TemporaryDirectory() as directory:
            forged = Path(directory) / "anchor.json"
            forged.write_text(json.dumps(a | {"run_id": "1"}))
            with patch.object(ci, "ANCHOR", forged), self.assertRaisesRegex(ci.VerificationError, "anchor identity"):
                ci.load_anchor()

    def test_zip_identity_and_no_extraction(self):
        mode = ci.ENTRIES[0]
        prefix = "linux-ci-isolation/" + mode + "/"
        names = [prefix + name for name in ci.MEMBERS] + [
            "linux-ci-isolation/final-cleanup.json", "maintenance-native-diagnostics/pg-fixture/receipt.json"]
        def make(items):
            out = io.BytesIO()
            with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
                for name, data in items:
                    z.writestr(name, data)
            return out.getvalue()
        raw = make([(n, b"synthetic") for n in names])
        with tempfile.TemporaryDirectory() as d:
            directory = Path(d); p = directory / "raw.zip"; p.write_bytes(raw)
            s = {"filename": p.name, "zip_bytes": len(raw), "zip_sha256": ci.sha(raw)}
            self.assertEqual(ci.read_pinned_zip(directory, s), raw)
            p.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
            with self.assertRaisesRegex(ci.VerificationError, "digest mismatch"):
                ci.read_pinned_zip(directory, s)
            p.write_bytes(raw[:-1])
            with self.assertRaisesRegex(ci.VerificationError, "size"):
                ci.read_pinned_zip(directory, s)
            self.assertEqual(len(ci.read_members(raw, mode)), 11)
            with self.assertRaisesRegex(ci.VerificationError, "member set"):
                ci.read_members(make([(n, b"x") for n in names] + [("../outside", b"x")]), mode)
            with self.assertRaisesRegex(ci.VerificationError, "expansion"):
                ci.read_members(make([(n, b"x" * 130 * 1024 if n == names[0] else b"x") for n in names]), mode)
            self.assertEqual(list(directory.iterdir()), [p])

    def test_per_mode_tap_and_guard_reject_synthetic_inconsistent_evidence(self):
        raw = b"TAP version 13\n# Subtest: fixture\nok 1 - fixture\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n"
        s = {"tap_sha256": ci.sha(raw), "tests": 1, "titles": ["fixture"]}
        self.assertEqual(ci.exact_tap(raw, s)["pass"], 1)
        for bad in (raw.replace(b"# skipped 0", b"# skipped 1"),
                    raw.replace(b"ok 1 - fixture", b"ok 1 - fixture # SKIP"),
                    raw.replace(b"# Subtest: fixture", b"# Subtest: other")):
            with self.assertRaises(ci.VerificationError):
                ci.exact_tap(bad, s | {"tap_sha256": ci.sha(bad)})
        with self.assertRaisesRegex(ci.VerificationError, "digest"):
            ci.exact_tap(raw + b" ", s)
        canary, guard = b"startup:1\nattempt:1\n", b"startup:2\nstartup:3\nchild:3\n"
        self.assertEqual(ci.guard_receipt(canary, guard)["guard"]["attempts"], 0)
        for c, g in ((b"startup:1\nattempt:2\n", guard), (canary, guard + b"attempt:3\n"),
                     (canary, b"startup:2\nchild:3\n"), (canary, b"startup:2\n")):
            with self.assertRaises(ci.VerificationError):
                ci.guard_receipt(c, g)

    def test_offline_git_exact_tree_and_current_blob_pins(self):
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d)
            def git(*args):
                return subprocess.check_output(["git", "-C", str(repo), *args], text=True, stderr=subprocess.DEVNULL).strip()
            git("init", "-q")
            pins = {}
            for n in range(42):
                f = repo / f"source-{n}.txt"; f.write_text(f"synthetic {n}")
                pins[f.name] = git("hash-object", str(f))
            git("add", ".")
            git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture")
            head, tree = git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")
            a = {"head": head, "tree": tree, "source_pins": pins}
            self.assertEqual(ci.verify_pins(repo, head, a)["bounded_pins"], 42)
            with self.assertRaisesRegex(ci.VerificationError, "exact commit"):
                ci.verify_pins(repo, "HEAD", a)
            with self.assertRaisesRegex(ci.VerificationError, "commit object"):
                ci.verify_pins(repo, tree, a)
            # Same ls-tree blob IDs cannot prove actual object availability or integrity.
            obj = repo / ".git" / "objects" / pins["source-0.txt"][:2] / pins["source-0.txt"][2:]
            saved = obj.read_bytes()
            obj.unlink()
            try:
                with self.assertRaisesRegex(ci.VerificationError, "offline Git object read failed"):
                    ci.verify_pins(repo, head, a)
            finally:
                obj.write_bytes(saved)
            forged = b"forged content"
            obj.write_bytes(zlib.compress(b"blob " + str(len(forged)).encode() + b"\0" + forged))
            try:
                with self.assertRaisesRegex(ci.VerificationError, "Git object digest mismatch|offline Git object read failed"):
                    ci.verify_pins(repo, head, a)
            finally:
                obj.write_bytes(saved)
            git("update-index", "--chmod=+x", "source-0.txt")
            git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "mode only")
            with self.assertRaisesRegex(ci.VerificationError, "source pin mode changed"):
                ci.verify_pins(repo, git("rev-parse", "HEAD"), a)
            git("update-index", "--chmod=-x", "source-0.txt")
            (repo / "source-0.txt").write_text("changed")
            git("add", ".")
            git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "changed")
            with self.assertRaisesRegex(ci.VerificationError, "pin mismatch"):
                ci.verify_pins(repo, git("rev-parse", "HEAD"), a)

    def test_successful_raw_verification_never_manufactures_ledger_receipt(self):
        a = ci.load_anchor()
        results = {mode: {"boot_id":str(i), "service_id":str(i), "artifact_id":s["artifact_id"],
                          "zip_sha256":s["zip_sha256"], "tap":{"sha256":s["tap_sha256"]}}
                   for i,(mode,s) in enumerate(a["entries"].items())}
        with patch.object(ci, "verify_pins", return_value={"status":"PASS"}), \
             patch.object(ci, "read_pinned_zip", return_value=b"synthetic"), \
             patch.object(ci, "verify_members", side_effect=lambda raw, anchor, mode, spec: results[mode]):
            result = ci.verify(Path("."), Path("."), a["head"])
            self.assertEqual(result["status"], "VERIFIED_RAW_NOT_QUALIFIED")
            self.assertEqual(result["execution"], "NOT_RUN")
            self.assertIsNone(result["ledger_receipts"])
            self.assertTrue(result["qualification_blockers"])
            results[ci.ENTRIES[1]]["tap"] = results[ci.ENTRIES[0]]["tap"]
            with self.assertRaisesRegex(ci.VerificationError, "distinct"):
                ci.verify(Path("."), Path("."), a["head"])


if __name__ == "__main__":
    unittest.main()
