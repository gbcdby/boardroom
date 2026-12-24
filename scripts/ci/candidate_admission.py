"""Trusted-main candidate admission: data only, never check out or execute a PR.

Run with python3 -I -B from a clean trusted controller checkout. The caller must
use the exact admitted commit, recheck before candidate execution and at the
terminal receipt, and keep this script/token out of the candidate execution.
"""
import http.client
import json
import os
import re
import ssl
import subprocess
import sys
import time


REPOSITORY = "gbcdby/boardroom"
REPOSITORY_ID = 1428690613
OWNER = "gbcdby"
OWNER_ID = 137158171
PRESETS = frozenset(("maintenance-pg-regressions", "maintenance-ready-readonly"))
_EXPECT = {
    "GITHUB_REPOSITORY": REPOSITORY,
    "GITHUB_REPOSITORY_ID": str(REPOSITORY_ID),
    "GITHUB_ACTOR": OWNER,
    "GITHUB_ACTOR_ID": str(OWNER_ID),
    "GITHUB_TRIGGERING_ACTOR": OWNER,
    "GITHUB_EVENT_NAME": "workflow_dispatch",
    "GITHUB_REF": "refs/heads/main",
}
_REQUIRED = frozenset(("candidate_mode", "candidate_pr", "candidate_head",
                       "candidate_base", "candidate_tree", "candidate_preset"))
_OPTIONAL = frozenset(("browser_preview", "browser_preview_candidate",
                       "full_matrix", "macos_native", "postgres_web_only", "postgres_regressions", "postgres_regression_preset", "mb1_isolation"))
_SHA = re.compile(r"[0-9a-f]{40}")
_ID = re.compile(r"[1-9][0-9]{0,15}")
_TOKEN = re.compile(r"ghs_[A-Za-z0-9_.-]{20,4092}")
_API_SUFFIX = re.compile(
    r"(?:/pulls/[1-9][0-9]{0,15}|/git/ref/heads/main|/git/commits/[0-9a-f]{40}"
    r"|/compare/[0-9a-f]{40}\.\.\.[0-9a-f]{40})"
)
_HOST = "api.github.com"
_ROOT = "/repos/gbcdby/boardroom"
_MAX_EVENT = 1024 * 1024
_MAX_BODY = 4 * 1024 * 1024


class Denied(ValueError):
    """A fail-closed refusal with a constant, non-sensitive reason."""


def _require(condition, reason):
    if not condition:
        raise Denied(reason)


def _sha(value):
    return type(value) is str and _SHA.fullmatch(value) is not None


def _id(value):
    _require(type(value) is str and _ID.fullmatch(value) is not None,
             "invalid_invocation")
    result = int(value)
    _require(result <= 9007199254740991, "invalid_invocation")
    return result


def _integer(value, expected):
    return type(value) is int and value == expected


def _object(value):
    _require(type(value) is dict, "invalid_metadata")
    return value


def _repository(value, reason):
    repo = _object(value)
    _require(_integer(repo.get("id"), REPOSITORY_ID)
             and repo.get("full_name") == REPOSITORY, reason)


def _owner(value, reason):
    user = _object(value)
    _require(_integer(user.get("id"), OWNER_ID) and user.get("login") == OWNER, reason)


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result, "invalid_json")
        result[key] = value
    return result


def _invalid_constant(_value):
    raise Denied("invalid_json")


def _json(raw):
    try:
        return _object(json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_pairs,
                                  parse_constant=_invalid_constant))
    except (UnicodeError, ValueError, RecursionError) as error:
        raise Denied("invalid_json") from error


def event_reader(path):
    with open(path, "rb") as source:
        raw = source.read(_MAX_EVENT + 1)
    _require(len(raw) <= _MAX_EVENT, "event_too_large")
    return _json(raw)


def git(*args):
    return subprocess.check_output(
        ["/usr/bin/git", "--no-replace-objects", *args], timeout=5,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
             "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0",
             "GIT_OPTIONAL_LOCKS": "0"},
        stderr=subprocess.DEVNULL,
    )


def github_reader(token):
    """One bounded TLS reader; no redirects, URL inputs, proxy or retries."""
    _require(type(token) is str and _TOKEN.fullmatch(token) is not None,
             "github_auth_required")
    deadline = time.monotonic() + 30.0
    context = ssl.create_default_context()

    def remaining():
        budget = deadline - time.monotonic()
        _require(budget > 0, "github_budget_exceeded")
        return min(7.0, budget)

    def get(path):
        _require(type(path) is str and _API_SUFFIX.fullmatch(path) is not None,
                 "invalid_api_path")
        connection = http.client.HTTPSConnection(_HOST, timeout=remaining(), context=context)
        try:
            connection.request("GET", _ROOT + path, headers={
                "Accept": "application/vnd.github+json",
                "Accept-Encoding": "identity",
                "Authorization": "Bearer " + token,
                "User-Agent": "Boardroom-Candidate-CI",
                "X-GitHub-Api-Version": "2022-11-28",
            })
            if connection.sock is not None:
                connection.sock.settimeout(remaining())
            response = connection.getresponse()
            _require(response.status == 200, "github_unavailable")
            _require(response.getheader("Content-Encoding", "identity") == "identity",
                     "unsupported_response_encoding")
            length = response.getheader("Content-Length")
            _require(length is None or (length.isascii() and length.isdecimal()
                     and len(length) <= 10 and int(length) <= _MAX_BODY),
                     "invalid_response_length")
            chunks = bytearray()
            while len(chunks) <= _MAX_BODY:
                timeout = remaining()
                if connection.sock is not None:
                    connection.sock.settimeout(timeout)
                chunk = response.read1(min(16384, _MAX_BODY + 1 - len(chunks)))
                if not chunk:
                    break
                chunks.extend(chunk)
            _require(len(chunks) <= _MAX_BODY
                     and (length is None or len(chunks) == int(length)),
                     "invalid_response_length")
            return _json(bytes(chunks))
        finally:
            connection.close()

    return get


def _inputs(event, controller):
    _repository(event.get("repository"), "invalid_event_repository")
    _owner(event.get("sender"), "invalid_event_sender")
    inputs = _object(event.get("inputs"))
    _require(_REQUIRED <= inputs.keys() <= _REQUIRED | _OPTIONAL
             and inputs["candidate_mode"] == "true", "invalid_inputs")
    _require(all(type(inputs[key]) is str for key in inputs), "invalid_inputs")
    _require(inputs.get("browser_preview", "false") == "false"
             and inputs.get("browser_preview_candidate", "") == ""
             and inputs.get("macos_native", "false") == "false"
             and inputs.get("postgres_web_only", "false") == "false"
             and inputs.get("postgres_regressions", "false") == "false"
             and inputs.get("postgres_regression_preset", "c1-private") == "c1-private"
             and inputs.get("mb1_isolation", "false") == "false"
             and inputs.get("full_matrix", "false") == "false", "conflicting_inputs")
    # The retired historical full matrix cannot be selected with a candidate.
    # The caller must select only this candidate's fixed preset.
    pr = _id(inputs["candidate_pr"])
    head, base, tree = (inputs[key] for key in (
        "candidate_head", "candidate_base", "candidate_tree"))
    _require(all(_sha(value) for value in (head, base, tree))
             and base == controller and head != base, "invalid_subject")
    preset = inputs["candidate_preset"]
    _require(preset in PRESETS, "invalid_preset")
    return pr, head, base, tree, preset


def _check_pr(response, pr, head, base):
    item = _object(response)
    _require(_integer(item.get("number"), pr) and item.get("state") == "open"
             and item.get("merged") is False and type(item.get("draft")) is bool,
             "invalid_pr")
    _owner(item.get("user"), "invalid_pr_author")
    subject, target = _object(item.get("head")), _object(item.get("base"))
    _repository(subject.get("repo"), "invalid_head_repository")
    _repository(target.get("repo"), "invalid_base_repository")
    _require(target.get("ref") == "main" and target.get("sha") == base
             and subject.get("sha") == head, "stale_pr")


def _check_main(response, base):
    ref = _object(response)
    commit = _object(ref.get("object"))
    _require(ref.get("ref") == "refs/heads/main" and commit.get("type") == "commit"
             and commit.get("sha") == base, "stale_main")


def _check_subject(response, head, tree):
    commit = _object(response)
    _require(commit.get("sha") == head and _object(commit.get("tree")).get("sha") == tree,
             "invalid_commit_tree")


def _check_ancestor(response, base):
    compare = _object(response)
    ahead = compare.get("ahead_by")
    _require(compare.get("status") == "ahead"
             and _object(compare.get("base_commit")).get("sha") == base
             and _object(compare.get("merge_base_commit")).get("sha") == base
             and type(ahead) is int and ahead > 0
             and _integer(compare.get("behind_by"), 0), "not_descendant_of_main")


def preflight(env, *, read_event=event_reader, read_git=git, reader_factory=github_reader):
    """Revalidate this one immutable subject using the trusted runner context."""
    _require(all(env.get(key) == value for key, value in _EXPECT.items()),
             "invalid_invocation")
    controller = env.get("GITHUB_SHA")
    _require(_sha(controller), "invalid_invocation")
    run, attempt = map(_id, (env.get("GITHUB_RUN_ID"), env.get("GITHUB_RUN_ATTEMPT")))
    token = env.get("GITHUB_TOKEN")
    _require(type(token) is str and _TOKEN.fullmatch(token) is not None,
             "github_auth_required")
    path = env.get("GITHUB_EVENT_PATH")
    _require(type(path) is str and os.path.isabs(path), "invalid_invocation")
    try:
        event = _object(read_event(path))
    except Denied:
        raise
    except (OSError, ValueError, RecursionError) as error:
        raise Denied("event_unavailable") from error
    pr, head, base, tree, preset = _inputs(event, controller)
    try:
        _require(read_git("rev-parse", "--show-prefix") == b"\n"
                 and read_git("rev-parse", "HEAD^{commit}") == (controller + "\n").encode()
                 and read_git("status", "--porcelain=v1", "--untracked-files=normal") == b"",
                 "wrong_controller_checkout")
    except Denied:
        raise
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise Denied("controller_git_unavailable") from error
    try:
        get = reader_factory(token)
        pr_path, main_path = f"/pulls/{pr}", "/git/ref/heads/main"
        _check_pr(get(pr_path), pr, head, base)
        _check_main(get(main_path), base)
        _check_subject(get(f"/git/commits/{head}"), head, tree)
        _check_ancestor(get(f"/compare/{base}...{head}"), base)
        # These reads are not a transaction. Recheck mutable references here,
        # and on the trusted side before execution and at the terminal gate.
        _check_pr(get(pr_path), pr, head, base)
        _check_main(get(main_path), base)
    except Denied:
        raise
    except (OSError, ValueError, RecursionError, http.client.HTTPException) as error:
        raise Denied("github_unavailable") from error
    return {
        "schema_version": 1, "repository_id": REPOSITORY_ID, "repository": REPOSITORY,
        "actor_id": OWNER_ID, "actor": OWNER, "run_id": run, "run_attempt": attempt,
        "pr": pr, "preset": preset, "controller_sha": controller,
        "base_sha": base, "subject_sha": head, "subject_tree": tree,
    }


def main():
    try:
        _require(len(sys.argv) == 1, "invalid_invocation")
        receipt = preflight(os.environ)
    except Denied as error:
        # Only constant denial reasons reach stdout; never print raw exceptions.
        print(json.dumps({"status": "denied", "reason": str(error)}, sort_keys=True,
                         separators=(",", ":")))
        return 1
    print(json.dumps(receipt, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
