"""Source-bound fresh-only ordinal-1 foundation bytes; no execution API.

The F2 private runner must establish F1 owned native identity, actual common
v18 ID/roster and same-transaction structural migration ledger itself.
This detached artifact does not issue activation or prove a native schema.
"""
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path

CONTRACT = "FreshPgSchemaFoundationManifest/r1"
ORDINAL = 1
NAME = "fresh_installation_foundation"
SQL_SHA256 = "d802d55617881c29670bea865f5db8980ba4a6824b613031fda395671faf9897"
MANIFEST_SHA256 = "1f9266f9f1085f1963b1ad49810842bbd97d6c0241d77308236c731ce767a537"


@dataclass(frozen=True)
class FoundationSource:
    ordinal: int
    name: str
    sql_sha256: str
    manifest_sha256: str
    sql_bytes: bytes
    manifest_bytes: bytes


def _sha(value):
    return hashlib.sha256(value).hexdigest()


def _verified(sql, manifest):
    if type(sql) is not bytes or type(manifest) is not bytes or _sha(sql) != SQL_SHA256 or _sha(manifest) != MANIFEST_SHA256:
        raise ValueError("fresh_foundation_source_mismatch")
    value = json.loads(manifest)
    if (value["contract"],value["ordinal"],value["name"],value["sqlSha256"],
            value["expectedOnly"],value["nativeQualification"]) != (
            CONTRACT,ORDINAL,NAME,SQL_SHA256,True,"NOT_RUN"):
        raise ValueError("fresh_foundation_manifest_mismatch")
    return FoundationSource(ORDINAL,NAME,SQL_SHA256,MANIFEST_SHA256,sql,manifest)


def load_foundation_source():
    """Read exact checked-in bytes only, no caller path, SQL, DSN or runtime."""
    here = Path(__file__).resolve().parent
    return _verified((here / "fresh_pg_schema_foundation.sql").read_bytes(),
                     (here / "fresh_pg_schema_foundation_manifest.json").read_bytes())
