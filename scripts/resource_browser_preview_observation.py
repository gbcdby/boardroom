"""A bounded observation handoff; never a current approval or an acceptance receipt."""
import hashlib
import json
import os
from pathlib import Path
import stat

from resource_browser_preview_provenance import _hex, _shape
from resource_browser_preview_registry import _constant, _object

_DIR = "boardroom-preview-observation"
_NAME = "verified-upstream.json"
_MAX = 8192


def _root(env):
    root = Path(env.get("RUNNER_TEMP", ""))
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise ValueError("invalid runner observation directory")
    return root / _DIR


def _observation(value):
    if (not _shape(value, "status run_id attempt controller admission producer")
            or value["status"] != "producer_metadata_only"):
        raise ValueError("invalid preview upstream observation")
    return value


def save_preview_observation(env, value):
    """Only the pre-code trusted setup calls this with native GET observations."""
    raw = (json.dumps(_observation(value), sort_keys=True, separators=(",", ":")) + "\n").encode()
    if len(raw) > _MAX:
        raise ValueError("preview upstream observation exceeds bound")
    path = _root(env)
    path.mkdir(mode=0o700)
    target = path / _NAME
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as fd:
        fd.write(raw)
    return hashlib.sha256(raw).hexdigest()


def load_preview_observation(env):
    """Offline data only. Separate aggregate must revalidate native/current approval."""
    path = _root(env)
    expected = env.get("PREVIEW_OBSERVATION_SHA256")
    if not _hex(expected, 64) or path.resolve(strict=True) != path or path.stat().st_uid != os.geteuid():
        raise ValueError("invalid preview upstream observation reference")
    with os.fdopen(os.open(path / _NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK), "rb") as fd:
        details = os.fstat(fd.fileno())
        if not stat.S_ISREG(details.st_mode) or details.st_uid != os.geteuid() or details.st_nlink != 1:
            raise ValueError("invalid preview upstream observation file")
        raw = fd.read(_MAX + 1)
    if not 0 < len(raw) <= _MAX or hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("preview upstream observation digest mismatch")
    return _observation(json.loads(raw.decode(), object_pairs_hook=_object, parse_constant=_constant))
