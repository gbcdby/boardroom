"""Parse trusted immutable main registry data; never fetch or authenticate it."""
import hashlib
import json
import re

MAX_BYTES = 16384
MAX_RECORDS = 64
REPOSITORY_ID = 1428690613
FIXED_REF = "refs/heads/main"


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _symbol(value):
    return type(value) is str and re.fullmatch(r"[a-z][a-z0-9-]{0,31}", value) is not None


def _git(value):
    return type(value) is str and re.fullmatch(r"[0-9a-f]{40}", value) is not None


def _pair(value):
    return type(value) is dict and value.keys() == {"commit", "tree"} and all(map(_git, value.values()))


def _object(items):
    out = {}
    for key, value in items:
        _require(key not in out, "duplicate registry key")
        out[key] = value
    return out


def _constant(_):
    raise ValueError("non-JSON constant")


class RegistryWithdrawn(ValueError):
    pass


def parse_registry(raw):
    _require(type(raw) is bytes and 0 < len(raw) <= MAX_BYTES, "invalid registry byte size")
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_object, parse_constant=_constant)
    except RecursionError as error:
        raise ValueError("registry nesting exceeds parser limit") from error
    _require(type(data) is dict and data.keys() == {"schema", "candidates"}
             and type(data["schema"]) is int and data["schema"] == 1
             and type(data["candidates"]) is dict and len(data["candidates"]) <= MAX_RECORDS,
             "invalid registry schema")
    for name, pair in data["candidates"].items():
        _require(_symbol(name) and _pair(pair), "invalid registry entry")
    return data["candidates"]


def admit_registered_candidate(raw, *, repository_id, current_ref, current_main, fetched_commit,
                               candidate_id, frozen_candidate):
    """Return admission data, not evidence of platform provenance or test success.

    A trusted caller must freshly resolve current_main from the actual fixed repo's
    main ref, fetch raw from the immutable commit as data and independently prove
    fetched_commit. The frozen pair comes from original approval, not this registry.
    Actor, jobs, attempt and positive browser/PG outcome checks remain upstream.
    """
    _require(type(repository_id) is int and repository_id == REPOSITORY_ID and current_ref == FIXED_REF,
             "wrong registry repository or ref")
    _require(_pair(current_main) and _git(fetched_commit)
             and current_main["commit"] == fetched_commit, "registry commit mismatch")
    _require(_symbol(candidate_id) and _pair(frozen_candidate), "invalid frozen candidate")
    current = parse_registry(raw).get(candidate_id)
    if current is None:
        raise RegistryWithdrawn("candidate unregistered or withdrawn")
    _require(current == frozen_candidate, "candidate pair changed since original approval")
    return {"repository_id": REPOSITORY_ID, "ref": FIXED_REF, "registry": dict(current_main),
            "registry_sha256": hashlib.sha256(raw).hexdigest(), "candidate_id": candidate_id,
            "candidate": dict(current)}
