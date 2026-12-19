import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_receipt_zip import read_verified_receipt_zip


class ReceiptZip(unittest.TestCase):
    def test_native_only_exact_verified_member(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            path = root / "one.zip"

            def write(items):
                with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                    for name, value in items:
                        archive.writestr(name, value)
                return hashlib.sha256(path.read_bytes()).hexdigest()

            good = write([("receipt.json", b"{}\n")])
            self.assertEqual(read_verified_receipt_zip(root, good), b"{}\n")
            with self.assertRaisesRegex(ValueError, "digest"):
                read_verified_receipt_zip(root, "0" * 64)
            for bad in ([("receipt.json", b"{}"), ("note.txt", b"other")],
                        [("note.txt", b"{}")], [("receipt.json", b"x" * 8193)]):
                with self.assertRaises(ValueError):
                    read_verified_receipt_zip(root, write(bad))


if __name__ == "__main__":
    unittest.main(verbosity=2)
