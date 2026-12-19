"""Unwired trusted-controller CLI: data admission only, never candidate execution."""
import hashlib
import http.client
import json
import os
import re
import socket
import ssl
import subprocess
import sys

from resource_browser_preview_http import RunnerAuthError, public_registry_reader, runner_auth_kwargs
from resource_browser_preview_registry import MAX_BYTES, RegistryWithdrawn, parse_registry
from resource_browser_preview_resolver import resolve_preview

_EXPECT = dict(GITHUB_REPOSITORY_ID="1428690613", GITHUB_REPOSITORY="gbcdby/boardroom",
               GITHUB_REF="refs/heads/main", GITHUB_EVENT_NAME="workflow_dispatch",
               GITHUB_ACTOR_ID="137158171", GITHUB_ACTOR="gbcdby",
               GITHUB_TRIGGERING_ACTOR="gbcdby")
_PATH = ".github/browser-preview-candidates.json"


class Denied(ValueError):
    pass


def git(*args):
    return subprocess.check_output(
        ["/usr/bin/git", "--no-replace-objects", *args], timeout=5,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
             "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0"},
        stderr=subprocess.DEVNULL,
    )


def _id(value):
    if type(value) is not str or not re.fullmatch(r"[1-9][0-9]{0,15}", value) or int(value) > 9007199254740991:
        raise Denied("invalid_invocation")
    return int(value)


def preflight(env, read_git=git, reader_factory=public_registry_reader):
    if any(env.get(key) != expected for key, expected in _EXPECT.items()):
        raise Denied("invalid_invocation")
    sha, name = env.get("GITHUB_SHA", ""), env.get("PREVIEW_CANDIDATE_ID", "")
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", name):
        raise Denied("invalid_invocation")
    run, attempt = map(_id, (env.get("GITHUB_RUN_ID"), env.get("GITHUB_RUN_ATTEMPT")))
    try:
        auth = runner_auth_kwargs(env)
    except RunnerAuthError as error:
        raise Denied("github_auth_required") from error
    try:
        # The caller starts in the root of a fresh trusted checkout, before candidate code.
        if read_git("rev-parse", "--show-prefix") != b"\n":
            raise Denied("wrong_controller_checkout")
        identities = read_git("rev-parse", "HEAD^{commit}", "HEAD^{tree}").decode("ascii").splitlines()
        if len(identities) != 2 or identities[0] != sha or not re.fullmatch(r"[0-9a-f]{40}", identities[1]):
            raise Denied("wrong_controller_checkout")
        entry = read_git("ls-tree", "-z", sha, "--", _PATH)
        if not entry:
            raise Denied("frozen_registry_absent")
        match = re.fullmatch(rb"100644 blob ([0-9a-f]{40})\t\.github/browser-preview-candidates\.json\0", entry)
        if not match:
            raise Denied("invalid_frozen_registry")
        oid = match[1].decode("ascii")
        size = read_git("cat-file", "-s", oid).strip()
        if not re.fullmatch(rb"[1-9][0-9]{0,4}", size) or int(size) > MAX_BYTES:
            raise Denied("invalid_frozen_registry")
        raw = read_git("cat-file", "blob", oid)
        if (len(raw) != int(size)
                or hashlib.sha1(f"blob {len(raw)}\0".encode("ascii") + raw).hexdigest() != oid):
            raise Denied("invalid_frozen_registry")
        try:
            frozen = parse_registry(raw).get(name)
        except ValueError as error:
            raise Denied("invalid_frozen_registry") from error
        if frozen is None:
            raise Denied("not_frozen_approved")
    except (OSError, subprocess.SubprocessError, UnicodeError) as error:
        raise Denied("controller_git_unavailable") from error

    def observe(status, limited):
        if status == 429 or (status == 403 and limited):
            raise Denied("github_rate_limited")
        if status == 403:
            raise Denied("github_denied")
        if status != 200:
            raise Denied("github_unavailable")

    try:
        admitted = resolve_preview(reader_factory(on_status=observe, **auth), name, frozen,
                                   measured_original=({"commit": sha, "tree": identities[1]}, raw))
    except Denied:
        raise
    except RegistryWithdrawn as error:
        raise Denied("withdrawn_from_verified_registry") from error
    except socket.gaierror as error:
        raise Denied("github_dns_failure") from error
    except ssl.SSLError as error:
        raise Denied("github_tls_failure") from error
    except (OSError, http.client.HTTPException) as error:
        raise Denied("github_no_response") from error
    except ValueError as error:
        raise Denied("current_registry_rejected") from error
    return {"status": "admitted_data_only", "run_id": run, "attempt": attempt,
            "controller": {"commit": sha, "tree": identities[1]}, "admission": admitted}


def main():
    try:
        if len(sys.argv) != 1:
            raise Denied("invalid_invocation")
        result = preflight(os.environ)
    except Denied as error:
        print(json.dumps({"status": "denied", "reason": str(error)}, separators=(",", ":")))
        return 1
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
