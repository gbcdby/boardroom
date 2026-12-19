"""Resolve public registry data; never execute candidate content."""
import base64
import binascii
import hashlib
import json
import re
from typing import Callable, NamedTuple

from resource_browser_preview_registry import (
    MAX_BYTES, REPOSITORY_ID, FIXED_REF, _constant, _object, _pair, admit_registered_candidate,
)

BASE = "https://api.github.com/repos/gbcdby/boardroom"
REGISTRY_PATH = "browser-preview-candidates.json"


class Response(NamedTuple):
    url: str
    status: int
    body: bytes


# Implementations must enforce TLS, no credentials/redirects and read at most limit+1 bytes.
Get = Callable[[str, int], Response]


def _read(get, url, limit):
    result = get(url, limit)
    if (type(result) is not Response or result.url != url or type(result.status) is not int
            or result.status != 200 or type(result.body) is not bytes
            or not 0 < len(result.body) <= limit):
        raise ValueError("unexpected GitHub response")
    try:
        value = json.loads(result.body.decode("utf-8"), object_pairs_hook=_object,
                           parse_constant=_constant)
    except RecursionError as error:
        raise ValueError("response nesting exceeds parser limit") from error
    if type(value) is not dict:
        raise ValueError("expected GitHub object")
    return value


def _sha(value):
    if type(value) is not str or not re.fullmatch(r"[0-9a-f]{40}", value):
        raise ValueError("invalid Git object identity")
    return value


def _tree_item(get, oid, name, mode, kind):
    value = _read(get, BASE + "/git/trees/" + oid, 1024**2)
    nodes = value.get("tree")
    if (value.get("sha") != oid or value.get("truncated") is not False or type(nodes) is not list
            or any(type(item) is not dict or type(item.get("path")) is not str for item in nodes)):
        raise ValueError("invalid immutable tree")
    matching = [item for item in nodes if item["path"] == name]
    if len(matching) != 1 or matching[0].get("mode") != mode or matching[0].get("type") != kind:
        raise ValueError("registry path missing or wrong Git mode")
    item = matching[0]
    _sha(item.get("sha"))
    if kind == "blob" and (type(item.get("size")) is not int or not 0 < item["size"] <= MAX_BYTES):
        raise ValueError("registry tree blob size exceeds budget")
    return item


def resolve_preview(get: Get, candidate_id, frozen_candidate, *, measured_original=None):
    """Return registry admission data only; owner/retry/provenance gates remain upstream."""
    repo = _read(get, BASE, 65536)
    if (type(repo.get("id")) is not int or repo["id"] != REPOSITORY_ID
            or repo.get("full_name") != "gbcdby/boardroom" or repo.get("private") is not False):
        raise ValueError("wrong public repository")
    ref = _read(get, BASE + "/git/ref/heads/main", 8192)
    obj = ref.get("object")
    if ref.get("ref") != FIXED_REF or type(obj) is not dict or obj.get("type") != "commit":
        raise ValueError("wrong main ref")
    commit = _sha(obj.get("sha"))
    # Reuse only this invocation's locally measured Git object after fresh API repository/ref checks.
    # A newer (or older) current main still takes the full immutable remote walk.
    if measured_original is not None:
        original, raw = measured_original
        if not _pair(original) or type(raw) is not bytes or not 0 < len(raw) <= MAX_BYTES:
            raise ValueError("invalid measured original registry")
        if original["commit"] == commit:
            return admit_registered_candidate(raw, repository_id=REPOSITORY_ID, current_ref=FIXED_REF,
                                              current_main=original, fetched_commit=commit,
                                              candidate_id=candidate_id, frozen_candidate=frozen_candidate)
    info = _read(get, BASE + "/git/commits/" + commit, 131072)
    tree = info.get("tree")
    if info.get("sha") != commit or type(tree) is not dict:
        raise ValueError("wrong immutable commit")
    main = {"commit": commit, "tree": _sha(tree.get("sha"))}
    directory = _tree_item(get, main["tree"], ".github", "040000", "tree")
    entry = _tree_item(get, directory["sha"], REGISTRY_PATH, "100644", "blob")
    file = _read(get, BASE + "/git/blobs/" + entry["sha"], 4 * MAX_BYTES)
    size, content = file.get("size"), file.get("content")
    if (file.get("sha") != entry["sha"] or size != entry.get("size")
            or file.get("encoding") != "base64" or type(size) is not int
            or type(entry.get("size")) is not int or not 0 < size <= MAX_BYTES
            or type(content) is not str):
        raise ValueError("unexpected registry file")
    try:
        raw = base64.b64decode(content.replace("\n", ""), validate=True)
    except (ValueError, binascii.Error) as error:
        raise ValueError("invalid registry base64") from error
    blob = hashlib.sha1(f"blob {len(raw)}\0".encode("ascii") + raw).hexdigest()
    if len(raw) != size or blob != _sha(file.get("sha")):
        raise ValueError("registry blob mismatch")
    return admit_registered_candidate(raw, repository_id=REPOSITORY_ID, current_ref=FIXED_REF,
                                      current_main=main, fetched_commit=commit,
                                      candidate_id=candidate_id, frozen_candidate=frozen_candidate)
