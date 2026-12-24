"""Source-bound fresh ordinal-2 contract, without executing native commands.

Only the exact checked-in reviewed bytes are returned. The manifest is an
expected-only structural plan, not a native catalog baseline, live witness,
authority receipt, or eligibility decision. The evolved native catalog remains
unqualified until actual independently reviewed expectation bytes are pinned.
"""
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path

CONTRACT = "FreshPgConfigExtensionManifest/r1"
ORDINAL = 2
NAME = "fresh_config_authority_constraints"
SQL_SHA256 = "20af1735dee244c4f0c9a22f2f079d4cab6e9fec07079dd284babc4516fa9ec9"
MANIFEST_SHA256 = "da35fb6c30ee5a477ea12a500d394c31409434aa6899e3d3cc0bebbd6560ef7c"


@dataclass(frozen=True)
class ExtensionSource:
    ordinal: int
    name: str
    sql_sha256: str
    manifest_sha256: str
    sql_bytes: bytes
    manifest_bytes: bytes


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False).encode("utf-8")


def _require(ok):
    if not ok:
        raise ValueError("fresh_config_extension_source_mismatch")


def _verify(sql, manifest, predecessor_bytes):
    _require(type(sql) is bytes and type(manifest) is bytes and
             _sha(sql) == SQL_SHA256 and _sha(manifest) == MANIFEST_SHA256)
    value = json.loads(manifest)
    _require(_canonical(value) == manifest and
             (value["contract"], value["ordinal"], value["name"],
              value["sqlSha256"], value["expectedOnly"],
              value["nativeQualification"], value["catalogQualification"],
              value["catalogProof"]["reviewedExpectedNativeBytesSha256"]) ==
             (CONTRACT, ORDINAL, NAME, SQL_SHA256, True, "NOT_RUN",
              "PENDING_INDEPENDENT_NATIVE_EXPECTED", None))
    expected = value["predecessor"]["sourcePins"]
    _require(type(predecessor_bytes) is dict and set(predecessor_bytes) == set(expected)
             and all(type(raw) is bytes and _sha(raw) == expected[path]
                     for path, raw in predecessor_bytes.items()))
    _require(value["predecessor"]["commonOrdinal"] == 25 and
             value["predecessor"]["freshOrdinal"] == 1)
    return ExtensionSource(ORDINAL, NAME, SQL_SHA256, MANIFEST_SHA256, sql, manifest)


def load_extension_source():
    """Fixed package-relative sources, no caller paths or unpinned intent."""
    here = Path(__file__).resolve().parent
    manifest = (here / "fresh_pg_config_extension_manifest.json").read_bytes()
    # Do not interpret even candidate paths before exact manifest hash check.
    _require(_sha(manifest) == MANIFEST_SHA256)
    expected = json.loads(manifest)["predecessor"]["sourcePins"]
    predecessor = {k: (here.parent / k).read_bytes() for k in expected}
    return _verify((here / "fresh_pg_config_extension.sql").read_bytes(),
                   manifest, predecessor)
