"""Unwired byte and ZIP schema verification, not hosted producer provenance."""
import hashlib
import os
from pathlib import Path
import re
import stat
import tempfile
import zipfile
from contextlib import contextmanager

TAR_MAX = 2 * 1024**3
ZIP_MAX = TAR_MAX + 1024**2
LIMITS = {
    "SHA256SUMS": 8192,
    "environment.json": 8192,
    "producer.json": 8192,
    "node_modules.tar.gz": TAR_MAX,
}
CHUNK = 1024**2


def _copy_verified(raw, expected, snapshot=None):
    if type(expected) is not str or re.fullmatch(r"[0-9a-f]{64}", expected) is None:
        raise ValueError("invalid uploader digest")
    sha = hashlib.sha256()
    size = 0
    while chunk := raw.read(CHUNK):
        size += len(chunk)
        if size > ZIP_MAX:
            raise ValueError("raw artifact exceeds budget")
        sha.update(chunk)
        if snapshot is not None:
            snapshot.write(chunk)
    if sha.hexdigest() != expected:
        raise ValueError("raw artifact digest mismatch")
    return size


@contextmanager
def _stage_member(stage, name):
    if stage is None:
        yield None
        return
    fd = os.open(stage / name,
                 os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as output:
        yield output


def _zip_receipt(raw, expected, size, stage=None):
    raw.seek(0)
    with zipfile.ZipFile(raw) as archive:
        items = archive.infolist()
        if len(items) != len(LIMITS) or {i.filename for i in items} != LIMITS.keys():
            raise ValueError("unexpected artifact member inventory")
        for item in items:
            mode_type = stat.S_IFMT(item.external_attr >> 16)
            if (item.orig_filename != item.filename or item.is_dir() or item.external_attr & 0x10
                    or mode_type not in (0, stat.S_IFREG) or item.flag_bits & 1
                    or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    or not 0 < item.file_size <= LIMITS[item.filename]):
                raise ValueError("invalid artifact member")
        for item in items:
            total = 0
            with archive.open(item) as content, _stage_member(stage, item.filename) as output:
                while chunk := content.read(CHUNK):
                    total += len(chunk)
                    if total > item.file_size:
                        raise ValueError("artifact member exceeds declared size")
                    if output is not None:
                        output.write(chunk)
            if total != item.file_size:
                raise ValueError("artifact member size mismatch")
        return {
            "sha256": expected,
            "bytes": size,
            "members": {i.filename: i.file_size for i in sorted(items, key=lambda i: i.filename)},
        }


def _receipt(raw, expected):
    size = _copy_verified(raw, expected)
    return _zip_receipt(raw, expected, size)


@contextmanager
def _owned_raw(downloaded_zip):
    fd = os.open(downloaded_zip, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as raw:
        before = os.fstat(raw.fileno())
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid()
                or before.st_nlink != 1 or not 0 < before.st_size <= ZIP_MAX):
            raise ValueError("not one owned regular ZIP")
        yield raw
        after = os.fstat(raw.fileno())
        fields = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns", "st_uid", "st_nlink")
        if any(getattr(before, f) != getattr(after, f) for f in fields):
            raise ValueError("raw artifact changed during verification")


def verify_raw_browser_artifact(downloaded_zip, uploader_digest):
    """Receipt only; the path must be in an exclusively owned download directory."""
    with _owned_raw(downloaded_zip) as raw:
        return _receipt(raw, uploader_digest)


@contextmanager
def stage_raw_browser_artifact(downloaded_zip, uploader_digest, *, owned_parent):
    """Yield verified files only within the scope, never unpack the nested tar.

    Caller must provide an exclusively owned parent and separately establish the
    digest's Actions provenance. Bytes are copied into a private snapshot before
    ZIP parsing; this never reopens the raw download pathname.
    """
    with tempfile.TemporaryDirectory(prefix="browser-stage-", dir=owned_parent) as folder:
        stage = Path(folder)
        with tempfile.TemporaryFile(mode="w+b", dir=stage) as snapshot:
            with _owned_raw(downloaded_zip) as raw:
                size = _copy_verified(raw, uploader_digest, snapshot)
            _zip_receipt(snapshot, uploader_digest, size, stage)
        yield stage
