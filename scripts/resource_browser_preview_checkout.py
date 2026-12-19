"""Unwired preview checkout verifier. Does not fetch, checkout, or execute a candidate."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from resource_browser_preview_preflight import Denied, _EXPECT, _id
from resource_browser_preview_http import AUTH_MODE_ENV, AUTH_TOKEN_ENV
from resource_browser_preview_registry import FIXED_REF, REPOSITORY_ID, _object, _pair

CONTROLLER_DIR = "browser-preview-controller"
CANDIDATE_DIR = "browser-preview-candidate"
_MAX_RECEIPT = 4096
_GIT_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"}
_SCRIPT = """import runpy, sys
from pathlib import Path
path = Path.cwd() / 'scripts'
sys.path.insert(0, str(path))
sys.argv = [str(path / 'resource_browser_preview_preflight.py')]
runpy.run_path(sys.argv[0], run_name='__main__')
"""


def _shape(value, keys):
    return type(value) is dict and value.keys() == set(keys.split())


def _run_git(path, *argv):
    return subprocess.check_output(
        ["/usr/bin/git", "--no-replace-objects", "-c", "core.fsmonitor=false",
         "-c", "core.untrackedCache=false", *argv], cwd=path, env=_GIT_ENV,
        stderr=subprocess.DEVNULL, timeout=5,
    )


def checked_git_pair(path, *, require_clean=False):
    root = _run_git(path, "rev-parse", "--show-toplevel").decode("utf-8").rstrip("\n")
    if root != str(path):
        raise Denied("wrong_checkout_root")
    values = _run_git(path, "rev-parse", "HEAD^{commit}", "HEAD^{tree}").decode("ascii").splitlines()
    pair = dict(zip(("commit", "tree"), values))
    if len(values) != 2 or not _pair(pair):
        raise Denied("invalid_checkout_pair")
    if require_clean:
        flags = _run_git(path, "ls-files", "-v", "-z").split(b"\0")
        if any(entry and not entry.startswith(b"H ") for entry in flags):
            raise Denied("checkout_index_not_plain")
        if _run_git(path, "status", "--porcelain=v1", "--untracked-files=all",
                    "--ignored=matching", "--ignore-submodules=none"):
            raise Denied("checkout_not_clean")
    return pair


def _trusted_subdir(parent, name):
    path = parent / name
    if path.is_symlink() or not path.is_dir() or path.stat().st_uid != os.geteuid():
        raise Denied("invalid_workspace_layout")
    return path


def fresh_preflight(controller, env):
    child_env = _GIT_ENV | {k: env[k] for k in (
        *_EXPECT, "GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "PREVIEW_CANDIDATE_ID",
    )}
    child_env.update({key: env[key] for key in (AUTH_MODE_ENV, AUTH_TOKEN_ENV) if key in env})
    return subprocess.run([sys.executable, "-I", "-B", "-c", _SCRIPT], cwd=controller,
                          env=child_env, capture_output=True, timeout=40, check=False)


_PREFLIGHT_DENIAL_CODES = frozenset({
    "invalid_invocation", "wrong_controller_checkout", "frozen_registry_absent",
    "invalid_frozen_registry", "not_frozen_approved", "controller_git_unavailable",
    "github_rate_limited", "github_denied", "github_unavailable", "github_auth_required",
    "withdrawn_from_verified_registry", "github_dns_failure", "github_tls_failure",
    "github_no_response", "current_registry_rejected",
})
_MAX_DENIAL_BYTES = 256


def denied_preflight_reason(result):
    """Decode one known denial code, never echo stdout/stderr or other values."""
    code = getattr(result, "returncode", None)
    raw = getattr(result, "stdout", None)
    if type(code) is not int or code != 1 or type(raw) is not bytes or not 0 < len(raw) <= _MAX_DENIAL_BYTES:
        return "fresh_preflight_denied"
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_object)
    except (ValueError, RecursionError):
        return "fresh_preflight_denied"
    if (_shape(data, "status reason") and data["status"] == "denied"
            and type(data["reason"]) is str and data["reason"] in _PREFLIGHT_DENIAL_CODES):
        return data["reason"]
    return "fresh_preflight_denied"


def public_preflight_exception_reason(error, *, fallback):
    """Expose only a fixed trusted denial code at the final CLI boundary."""
    if type(error) is Denied and len(error.args) == 1 and type(error.args[0]) is str:
        reason = error.args[0]
        if reason in _PREFLIGHT_DENIAL_CODES or reason == "fresh_preflight_denied":
            return reason
    return fallback


def verified_admission(raw, expected, env):
    if type(raw) is not bytes or not 0 < len(raw) <= _MAX_RECEIPT:
        raise Denied("invalid_admission_receipt")
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_object)
    except (ValueError, RecursionError) as error:
        raise Denied("invalid_admission_receipt") from error
    if (not _shape(data, "status run_id attempt controller admission")
            or data["status"] != "admitted_data_only"
            or data["controller"] != expected
            or type(data["run_id"]) is not int or data["run_id"] != _id(env["GITHUB_RUN_ID"])
            or type(data["attempt"]) is not int or data["attempt"] != _id(env["GITHUB_RUN_ATTEMPT"])):
        raise Denied("invalid_admission_receipt")
    entry = data["admission"]
    if (not _shape(entry, "repository_id ref registry registry_sha256 candidate_id candidate")
            or type(entry["repository_id"]) is not int or entry["repository_id"] != REPOSITORY_ID
            or entry["ref"] != FIXED_REF or entry["candidate_id"] != env["PREVIEW_CANDIDATE_ID"]
            or not _pair(entry["registry"]) or not _pair(entry["candidate"])
            or type(entry["registry_sha256"]) is not str
            or not re.fullmatch(r"[0-9a-f]{64}", entry["registry_sha256"])):
        raise Denied("invalid_admission_receipt")
    return data


def verify_checkout(env, cwd, invoke=fresh_preflight):
    """Validate a fresh invocation and an already-staged, trusted-runner checkout."""
    if (any(env.get(k) != v for k, v in _EXPECT.items())
            or not re.fullmatch(r"[0-9a-f]{40}", env.get("GITHUB_SHA", ""))
            or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", env.get("PREVIEW_CANDIDATE_ID", ""))):
        raise Denied("invalid_invocation")
    _id(env.get("GITHUB_RUN_ID"))
    _id(env.get("GITHUB_RUN_ATTEMPT"))
    try:
        workspace = Path(env.get("GITHUB_WORKSPACE", ""))
        if not workspace.is_absolute() or workspace.resolve(strict=True) != workspace:
            raise Denied("invalid_workspace_layout")
        # A GitHub job container can have a different UID from the owning host runner.
        # The platform assigns this mount; both actual checkout roots must still be ours.
        if not workspace.is_dir():
            raise Denied("invalid_workspace_layout")
        controller = _trusted_subdir(workspace, CONTROLLER_DIR)
        if cwd != controller:
            raise Denied("wrong_controller_checkout")
        candidate = _trusted_subdir(workspace, CANDIDATE_DIR)
        if os.path.samefile(controller, candidate):
            raise Denied("candidate_not_separate")
        trusted_pair = checked_git_pair(controller, require_clean=True)
        if trusted_pair["commit"] != env["GITHUB_SHA"]:
            raise Denied("wrong_controller_checkout")
        receipt = invoke(controller, env)
        if receipt.returncode != 0:
            raise Denied(denied_preflight_reason(receipt))
        data = verified_admission(receipt.stdout, trusted_pair, env)
        if checked_git_pair(candidate, require_clean=True) != data["admission"]["candidate"]:
            raise Denied("wrong_candidate_checkout")
        return {"status": "verified_checkout_data_only", "run_id": data["run_id"],
                "attempt": data["attempt"], "controller": trusted_pair, "admission": data["admission"]}
    except (OSError, subprocess.SubprocessError, UnicodeError) as error:
        raise Denied("checkout_verification_unavailable") from error


def main():
    try:
        if len(sys.argv) != 1:
            raise Denied("invalid_invocation")
        receipt = verify_checkout(os.environ, Path.cwd())
    except Denied as error:
        print(json.dumps({"status": "denied", "reason": str(error)}, separators=(",", ":")))
        return 1
    print(json.dumps(receipt, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
