import io
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_unpack import _extract, unpack_preview_dependencies


def write_tar(path, entries):
    with tarfile.open(path, "w:gz", format=tarfile.GNU_FORMAT) as tar:
        for name, kind, value in entries:
            info = tarfile.TarInfo(name)
            info.type = kind
            info.mode = 0o755
            if kind == tarfile.REGTYPE:
                info.size = len(value)
                tar.addfile(info, io.BytesIO(value))
            else:
                info.linkname = value
                tar.addfile(info)


DIR = tarfile.DIRTYPE
FILE = tarfile.REGTYPE
LINK = tarfile.SYMTYPE
COMMON = [
    ("node_modules", DIR, ""),
    ("node_modules/.bin", DIR, ""),
    ("node_modules/package", DIR, ""),
    ("node_modules/package/cli", FILE, b"#!/usr/bin/env node\n"),
]


class UnpackContracts(unittest.TestCase):
    def test_npm_layout_and_scoped_lifetime(self):
        with tempfile.TemporaryDirectory() as folder:
            parent = Path(folder)
            archive = parent / "deps.tar.gz"
            write_tar(archive, COMMON + [("node_modules/.bin/example", LINK, "../package/cli")])
            with unpack_preview_dependencies(archive, private_parent=parent) as npm:
                self.assertTrue((npm / ".bin/example").is_symlink())
                self.assertEqual((npm / ".bin/example").read_bytes(), COMMON[-1][2])
                self.assertEqual((npm / "package/cli").stat().st_mode & 0o777, 0o700)
            self.assertFalse(npm.exists())

    def test_invalid_layout_is_rejected_and_cleaned(self):
        choices = [
            ("not_node_modules/x", FILE, b"x"),
            ("node_modules/package/cli", FILE, b"x"),
            ("node_modules/missing/file", FILE, b"x"),
            ("node_modules/package/invalid", tarfile.FIFOTYPE, ""),
            ("node_modules/.bin/unknown", LINK, "../package/absent"),
        ]
        with tempfile.TemporaryDirectory() as folder:
            parent = Path(folder)
            archive = parent / "deps.tar.gz"
            for member in choices:
                with self.subTest(member=member):
                    write_tar(archive, COMMON + [member])
                    with self.assertRaises(ValueError):
                        with unpack_preview_dependencies(archive, private_parent=parent):
                            self.fail("invalid archive became visible")
                    self.assertEqual(list(parent.iterdir()), [archive])

    def test_decompressed_size_is_bounded(self):
        with tempfile.TemporaryDirectory() as folder:
            parent = Path(folder)
            output = parent / "output"
            output.mkdir()
            archive = parent / "deps.tar.gz"
            write_tar(archive, COMMON)
            with self.assertRaisesRegex(ValueError, "expands"):
                _extract(archive, output, expanded_limit=2048)


if __name__ == "__main__":
    unittest.main(verbosity=2)
