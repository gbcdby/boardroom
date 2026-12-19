import hashlib
import os
import stat
import sys
import tempfile
import unittest
import warnings
import zipfile
from io import BytesIO
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_raw_artifact import (LIMITS, _receipt, stage_raw_browser_artifact,
                                           verify_raw_browser_artifact)


def fixture(names=None, mutate=None):
    f = BytesIO()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        with zipfile.ZipFile(f, "w", zipfile.ZIP_DEFLATED) as archive:
            for name in LIMITS if names is None else names:
                i = zipfile.ZipInfo(name)
                data = b"x" if mutate is None else mutate(i)
                archive.writestr(i, data)
    return f.getvalue()


class Contract(unittest.TestCase):
    def check(self, data):
        return _receipt(BytesIO(data), hashlib.sha256(data).hexdigest())

    def test_normal_root(self):
        self.assertEqual(self.check(fixture())["members"], dict.fromkeys(LIMITS, 1))

    def test_bad_digest_before_zip(self):
        for digest, reason in [("", "invalid"), ("0" * 64, "mismatch")]:
            with self.assertRaisesRegex(ValueError, reason):
                _receipt(BytesIO(b"nonzip"), digest)

    def test_missing_duplicate_root_wrong(self):
        first, *others = LIMITS
        for names in (others, [others[0], *others], ["folder/" + first, *others]):
            with self.assertRaisesRegex(ValueError, "inventory"):
                self.check(fixture(names))

    def test_nonregular_and_metadata_budget(self):
        def link(i):
            i.external_attr = (stat.S_IFLNK | 0o777) << 16
            return b"x"
        for make_data in (link, lambda i: b"x" * 8193 if i.filename == "producer.json" else b"x"):
            with self.assertRaisesRegex(ValueError, "invalid artifact member"):
                self.check(fixture(mutate=make_data))

    def test_file_wrapper_accepts_artifact_but_not_links_or_fifo(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            archive = root / "artifact.zip"
            original = fixture()
            archive.write_bytes(original)
            digest = hashlib.sha256(original).hexdigest()
            self.assertEqual(verify_raw_browser_artifact(archive, digest)["bytes"], len(original))
            sym = root / "link.zip"
            sym.symlink_to(archive)
            with self.assertRaises(OSError):
                verify_raw_browser_artifact(sym, digest)
            hard = root / "hard.zip"
            os.link(archive, hard)
            with self.assertRaisesRegex(ValueError, "not one owned regular ZIP"):
                verify_raw_browser_artifact(archive, digest)
            fifo = root / "not-a-zip"
            os.mkfifo(fifo)
            with self.assertRaisesRegex(ValueError, "not one owned regular ZIP"):
                verify_raw_browser_artifact(fifo, digest)

    def test_staging_uses_only_verified_bytes_and_cleans_private_dirs(self):
        with tempfile.TemporaryDirectory() as folder:
            parent = Path(folder)
            artifact = parent / "artifact.zip"
            original = fixture()
            artifact.write_bytes(original)
            digest = hashlib.sha256(original).hexdigest()
            with stage_raw_browser_artifact(artifact, digest, owned_parent=parent) as stage:
                self.assertEqual(set(p.name for p in stage.iterdir()), set(LIMITS))
                self.assertEqual(stat.S_IMODE(stage.stat().st_mode), 0o700)
                for name in LIMITS:
                    self.assertEqual((stage / name).read_bytes(), b"x")
                    self.assertEqual(stat.S_IMODE((stage / name).stat().st_mode), 0o600)
            self.assertEqual(set(parent.iterdir()), {artifact})
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                with stage_raw_browser_artifact(artifact, "0" * 64, owned_parent=parent):
                    self.fail("unexpected publication of unverified bytes")
            self.assertEqual(set(parent.iterdir()), {artifact})


if __name__ == "__main__":
    unittest.main(verbosity=2)
