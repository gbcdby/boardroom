"""Extract only ordinary npm files and contained links from a verified preview tar."""
from contextlib import contextmanager
import gzip
from pathlib import Path, PurePosixPath
import posixpath
import tarfile
import tempfile

_MAX_UNCOMPRESSED = 4 * 1024**3
_MAX_MEMBER = 256 * 1024**2
_MAX_ENTRIES = 150_000


class _Bounded:
    def __init__(self, source, limit):
        self.source, self.remaining = source, limit

    def read(self, size):
        data = self.source.read(min(size, self.remaining + 1))
        self.remaining -= len(data)
        if self.remaining < 0:
            raise ValueError("preview tar expands beyond its byte budget")
        return data


def _name(value):
    if len(value) > 1024 or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise ValueError("invalid preview path")
    parts = value.split("/")
    if len(parts) > 45 or parts[0] != "node_modules" or any(p in ("", ".", "..") for p in parts):
        raise ValueError("only normalized node_modules paths are accepted")
    return PurePosixPath(value)


def _link_target(path, target):
    if not target or target.startswith("/") or len(target) > 1024 or any(ord(c) < 32 or ord(c) == 127 for c in target):
        raise ValueError("invalid preview link")
    return _name(posixpath.normpath(str(path.parent / target)))


def _extract(source, root, *, expanded_limit=_MAX_UNCOMPRESSED):
    entries, links = {}, []
    with gzip.open(source, "rb") as raw:
        bounded = _Bounded(raw, expanded_limit)
        with tarfile.open(fileobj=bounded, mode="r|") as tar:
            for entry in tar:
                relative = _name(entry.name)
                key = str(relative)
                if key in entries or len(entries) >= _MAX_ENTRIES:
                    raise ValueError("duplicate or excessive preview members")
                if key != "node_modules" and entries.get(str(relative.parent)) != "directory":
                    raise ValueError("missing or non-directory preview parent")
                output = root / relative
                if entry.issparse() or entry.size < 0 or entry.size > _MAX_MEMBER:
                    raise ValueError("invalid preview member size")
                if entry.isdir() and not entry.size:
                    output.mkdir(mode=0o700)
                    entries[key] = "directory"
                elif key == "node_modules":
                    raise ValueError("preview npm root must be a directory")
                elif entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
                    with tar.extractfile(entry) as src, output.open("xb") as dst:
                        remaining = entry.size
                        while remaining:
                            chunk = src.read(min(remaining, 1024**2))
                            if not chunk:
                                raise ValueError("truncated preview member")
                            dst.write(chunk)
                            remaining -= len(chunk)
                    output.chmod(0o700 if entry.mode & 0o111 else 0o600)
                    entries[key] = "file"
                elif entry.issym() and not entry.size:
                    resolved = _link_target(relative, entry.linkname)
                    entries[key] = "link"
                    links.append((output, posixpath.relpath(str(resolved), str(relative.parent)), resolved))
                else:
                    raise ValueError("unsupported preview tar entry type")
        # Consume the remaining bounded gzip stream and validate its trailer.
        while padding := bounded.read(1024**2):
            if any(padding):
                raise ValueError("unexpected trailing preview bytes")
    if entries.get("node_modules") != "directory":
        raise ValueError("missing preview npm root")
    for output, raw_link, resolved in links:
        # Bin symlinks may use ../ inside node_modules. Do not allow chains or dangling links.
        if entries.get(str(resolved)) not in ("file", "directory"):
            raise ValueError("unknown or indirect preview link")
        output.symlink_to(raw_link)


@contextmanager
def unpack_preview_dependencies(verified_tar, *, private_parent):
    """Call inside the verified v2 receipt scope; discard all partial output on failure."""
    with tempfile.TemporaryDirectory(prefix="browser-npm-", dir=private_parent) as directory:
        root = Path(directory)
        _extract(verified_tar, root)
        yield root / "node_modules"
