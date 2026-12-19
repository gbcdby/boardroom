"""Read one bounded canonical receipt from its exact verified native upload ZIP."""
import hashlib
import io
import os
from pathlib import Path
import stat
import zipfile

from resource_browser_preview_acceptance import MAX_RECEIPT
from resource_browser_preview_actions import _digest

ZIP_LIMIT = 32768
MEMBER = "receipt.json"


def read_verified_receipt_zip(owned_dir, digest):
    owned_dir = Path(owned_dir)
    if (not owned_dir.is_absolute() or owned_dir.resolve(strict=True) != owned_dir
            or owned_dir.stat().st_uid != os.geteuid()):
        raise ValueError("receipt directory must be private to the runner")
    with os.scandir(owned_dir) as entries:
        one = next(entries, None)
        if one is None or next(entries, None) is not None or not one.name.endswith(".zip"):
            raise ValueError("expected exactly one raw receipt ZIP")
    with os.fdopen(os.open(one.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK), "rb") as fd:
        actual = os.fstat(fd.fileno())
        if not stat.S_ISREG(actual.st_mode) or actual.st_uid != os.geteuid() or actual.st_nlink != 1:
            raise ValueError("invalid raw receipt ZIP")
        raw = fd.read(ZIP_LIMIT + 1)
    if not 0 < len(raw) <= ZIP_LIMIT or hashlib.sha256(raw).hexdigest() != _digest(digest):
        raise ValueError("receipt ZIP digest or size mismatch")
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        files = archive.infolist()
        if len(files) != 1:
            raise ValueError("expected exactly one receipt member")
        info = files[0]
        if (info.filename != MEMBER or stat.S_IFMT(info.external_attr >> 16) not in (0, stat.S_IFREG)
                or info.flag_bits & 1 or not 0 < info.file_size <= MAX_RECEIPT):
            raise ValueError("invalid receipt ZIP member")
        with archive.open(info) as member:
            data = member.read(MAX_RECEIPT + 1)
        if len(data) != info.file_size:
            raise ValueError("invalid receipt length")
        return data
