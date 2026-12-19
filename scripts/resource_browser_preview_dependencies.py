"""Unwired v2 evidence check. Never unpacks node_modules.tar.gz."""
from contextlib import contextmanager
import hashlib
import json
import re

from resource_browser_binding import ARTIFACT_NAMES, MAX_METADATA_BYTES, _decode_json, _environment, _hash, _id
from resource_browser_preview_provenance import verify_browser_preview
from resource_browser_raw_artifact import LIMITS, stage_raw_browser_artifact

PURPOSE = "BROWSER_PREVIEW_DEPENDENCIES"
_RUNTIME = ("node", "abi", "platform", "arch", "libc")
_COMMON = {"schema", "purpose", "controller", "candidate"}
_SUM = re.compile(rb"([0-9a-f]{64})  (environment\.json|producer\.json|node_modules\.tar\.gz)\n")


def _read_small(open_member, name):
    with open_member(name) as value:
        data = value.read(MAX_METADATA_BYTES + 1)
    if not 0 < len(data) <= MAX_METADATA_BYTES:
        raise ValueError("preview metadata exceeds byte budget")
    return data


def _sums(raw):
    offset, output = 0, {}
    while offset < len(raw):
        match = _SUM.match(raw, offset)
        if match is None:
            raise ValueError("invalid preview SHA256SUMS")
        digest, name = (part.decode("ascii") for part in match.groups())
        if name in output:
            raise ValueError("duplicate preview checksum")
        output[name] = digest
        offset = match.end()
    if output.keys() != ARTIFACT_NAMES:
        raise ValueError("incomplete preview checksums")
    return output


def _verify_members(open_member, controller, candidate, producer, runtime, lock_sha256):
    expected = _sums(_read_small(open_member, "SHA256SUMS"))
    payloads = {name: _read_small(open_member, name) for name in ("environment.json", "producer.json")}
    actual = {name: hashlib.sha256(data).hexdigest() for name, data in payloads.items()}
    name = "node_modules.tar.gz"
    sha, size = hashlib.sha256(), 0
    with open_member(name) as archive:
        while chunk := archive.read(1024**2):
            size += len(chunk)
            if size > LIMITS[name]:
                raise ValueError("preview tar exceeds byte budget")
            sha.update(chunk)
    actual[name] = sha.hexdigest()
    if not size or actual != expected:
        raise ValueError("preview SHA256SUMS mismatch")
    env = _decode_json(payloads["environment.json"], "preview environment")
    meta = _decode_json(payloads["producer.json"], "preview producer")
    for name, obj, extra in (
        ("environment.json", env, set(_RUNTIME) | {"lockSha256"}),
        ("producer.json", meta, {"runId", "attempt"}),
    ):
        if (type(obj) is not dict or obj.keys() != _COMMON | extra or type(obj["schema"]) is not int
                or obj["schema"] != 2 or obj["purpose"] != PURPOSE
                or obj["controller"] != controller["checkout"] or obj["candidate"] != candidate["checkout"]
                or payloads[name] != (json.dumps(obj, sort_keys=True) + "\n").encode("utf-8")):
            raise ValueError("preview metadata schema or source mismatch")
    _id(meta["runId"], "preview run")
    _id(meta["attempt"], "preview producer attempt")
    if meta["runId"] != producer["run_id"] or meta["attempt"] != producer["attempt"]:
        raise ValueError("preview metadata run or producer attempt mismatch")
    _hash(lock_sha256, 64, "measured candidate lock")
    if type(runtime) is not dict or runtime.keys() != set(_RUNTIME):
        raise ValueError("invalid measured preview runtime")
    candidate_sha = candidate["checkout"]["commit"]
    _environment({"candidate": candidate_sha, "lockSha256": env["lockSha256"],
                  **{field: env[field] for field in _RUNTIME}})
    _environment({"candidate": candidate_sha, "lockSha256": lock_sha256, **runtime})
    if (runtime["node"] != "v24.22.3" or env["lockSha256"] != lock_sha256
            or any(env[field] != runtime[field] for field in _RUNTIME)):
        raise ValueError("preview environment or lock mismatch")
    return actual


@contextmanager
def verified_preview_dependencies(downloaded_zip, *, owned_parent, registry, name, controller,
                                  candidate, producer, consumer, runtime, lock_sha256):
    """Stage and verify only within this scope, against authenticated caller measurements.

    Only trusted caller observations may supply run/artifact metadata, checkout
    identity, runtime and lock hash. This does not execute or unpack the nested tar.
    The caller must supply an exclusively owned staging parent.
    """
    verify_browser_preview(registry, name, controller, candidate, producer, consumer)
    with stage_raw_browser_artifact(downloaded_zip, producer["sha256"], owned_parent=owned_parent) as stage:
        verified = _verify_members(lambda filename: (stage / filename).open("rb"),
                                   controller, candidate, producer, runtime, lock_sha256)
        yield stage, verified
