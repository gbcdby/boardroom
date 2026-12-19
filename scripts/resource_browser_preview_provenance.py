"""Unwired same-run identity consistently checks trusted inputs; it authenticates none."""
import re

REPOSITORY_ID = 1428690613
MAX_ID = 9007199254740991


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _shape(value, fields):
    return type(value) is dict and value.keys() == set(fields.split())


def _hex(value, size):
    return type(value) is str and re.fullmatch(f"[0-9a-f]{{{size}}}", value) is not None


def _identity(value):
    return _shape(value, "commit tree") and all(_hex(v, 40) for v in value.values())


def _id(value):
    return type(value) is int and 0 < value <= MAX_ID


def verify_browser_preview(registry, name, controller, candidate, producer, consumer):
    """Compare already-authenticated observations; never treat JSON/env as authority.

    Registry: trusted controller checkout at platform main SHA.
    Controller: platform repo/SHA/ref/run/attempt and independently measured Git pair.
    Candidate: measured same-repo checkout identity. Producer and consumer: native
    successful producer result and observed download identity, not candidate metadata.
    This API cannot establish any of those prerequisites by itself.
    """
    _require(type(name) is str and re.fullmatch(r"[a-z][a-z0-9-]{0,31}", name), "invalid candidate ID")
    _require(type(registry) is dict and name in registry, "unregistered candidate")
    entry = registry[name]
    for label, record in (("registration", entry), ("candidate", candidate)):
        _require(_shape(record, "repository_id checkout") and _id(record["repository_id"])
                 and record["repository_id"] == REPOSITORY_ID and _identity(record["checkout"]),
                 f"invalid {label} identity")
    _require(candidate == entry, "candidate checkout differs from registration")
    _require(_shape(controller, "repository_id ref platform_sha checkout run_id attempt")
             and _id(controller["repository_id"]) and controller["repository_id"] == REPOSITORY_ID
             and controller["ref"] == "refs/heads/main" and _identity(controller["checkout"])
             and _hex(controller["platform_sha"], 40)
             and controller["platform_sha"] == controller["checkout"]["commit"]
             and _id(controller["run_id"]) and _id(controller["attempt"]), "invalid controller identity")
    fields = "controller candidate run_id attempt artifact_id sha256"
    for label, record, keys in (("producer", producer, fields + " conclusion"),
                                ("consumer", consumer, fields)):
        _require(_shape(record, keys)
                 and all(_id(record[k]) for k in ("run_id", "attempt", "artifact_id"))
                 and _hex(record["sha256"], 64), f"invalid {label} evidence")
        _require(record["controller"] == controller["checkout"]
                 and record["candidate"] == candidate["checkout"]
                 and record["run_id"] == controller["run_id"], f"{label} source or run mismatch")
    _require(producer["conclusion"] == "success", "producer not successful")
    _require(producer["attempt"] <= consumer["attempt"] == controller["attempt"], "attempt mismatch")
    _require(all(producer[k] == consumer[k] for k in ("artifact_id", "sha256")), "artifact mismatch")
