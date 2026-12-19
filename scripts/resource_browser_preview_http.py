"""Read fixed GitHub metadata; optional ephemeral runner auth stays on this transport."""
import http.client
import re
import ssl
import time
from urllib.parse import urlsplit

from resource_browser_preview_resolver import BASE, Response
from resource_browser_preview_actions import ActionsResponse

_ROOT = "/repos/gbcdby/boardroom"
_SUFFIX = re.compile(r"(?:|/git/ref/heads/main|/git/(?:commits|trees|blobs)/[0-9a-f]{40})")
_ACTION_SUFFIX = re.compile(r"/actions/(?:runs/[1-9][0-9]{0,15}(?:/attempts/[1-9][0-9]{0,15}/jobs)?|artifacts/[1-9][0-9]{0,15})")
_SCHEME_HOST = "api.github.com"
_MAX_BODY = 1024 * 1024
AUTH_MODE_ENV = "PREVIEW_GITHUB_AUTH_MODE"
AUTH_TOKEN_ENV = "PREVIEW_GITHUB_TOKEN"
_TOKEN = re.compile(r"ghs_[A-Za-z0-9_.-]{20,4092}")  # Opaque legacy or stateless installation bearer.


class RunnerAuthError(ValueError):
    pass


def _validate_token(token):
    if type(token) is not str or not _TOKEN.fullmatch(token):
        raise RunnerAuthError("github_auth_required")


def runner_auth_kwargs(env):
    mode, token = env.get(AUTH_MODE_ENV), env.get(AUTH_TOKEN_ENV)
    if mode is None and token is None:
        return {}
    if mode != "required":
        raise RunnerAuthError("github_auth_required")
    _validate_token(token)
    return {"runner_token": token}


def public_registry_reader(*, budget=20.0, on_status=None, runner_token=None):
    """Build one reader with a shared, finite budget for all registry calls.

    Direct system-trusted TLS only; never follows redirects. Optional runner auth is explicit.
    Call in trusted controller checkout before handling any candidate-controlled code.
    """
    return _public_reader(False, budget, on_status, runner_token)


def public_actions_reader(*, budget=20.0, runner_token=None):
    """Read three exact public Actions metadata shapes, never artifact bytes."""
    return _public_reader(True, budget, None, runner_token)


def _public_reader(actions, budget, on_status, runner_token):
    if runner_token is not None:
        _validate_token(runner_token)
    deadline = time.monotonic() + budget
    context = ssl.create_default_context()

    def get(url, limit):
        address = urlsplit(url)
        suffix = address.path[len(_ROOT):]
        query = "per_page=100" if actions and suffix.endswith("/jobs") else ""
        allowed = _ACTION_SUFFIX if actions else _SUFFIX
        if (address.scheme != "https" or address.netloc != _SCHEME_HOST
                or address.query != query or address.fragment or not url.startswith(BASE)
                or not allowed.fullmatch(suffix)
                or address.path[:len(_ROOT)] != _ROOT
                or type(limit) is not int or not 0 < limit <= _MAX_BODY):
            raise ValueError("unsupported GitHub metadata request")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError("public registry read budget exceeded")
        connection = http.client.HTTPSConnection(
            _SCHEME_HOST, timeout=min(7.0, remaining), context=context)
        try:
            request_target = address.path + ("?" + query if query else "")
            headers = {
                "Accept": "application/vnd.github+json",
                "Accept-Encoding": "identity",
                "User-Agent": "Boardroom-Preview-CI",
                "X-GitHub-Api-Version": "2022-11-28",
            }
            if runner_token is not None:
                headers["Authorization"] = "Bearer " + runner_token
            connection.request("GET", request_target, headers=headers)
            response = connection.getresponse()
            if on_status is not None:
                limited = response.status == 429 or (response.status == 403 and (
                    response.getheader("X-RateLimit-Remaining") == "0"
                    or response.getheader("Retry-After") is not None))
                on_status(response.status, limited)
            def result(body):
                if actions:
                    return ActionsResponse(url, response.status, body, response.getheader("Link"))
                return Response(url, response.status, body)
            if response.status != 200:
                return result(b"")
            if response.getheader("Content-Encoding", "identity") != "identity":
                raise ValueError("unsupported registry encoding")
            length = response.getheader("Content-Length")
            if length is not None and (not length.isascii() or not length.isdecimal()
                                       or len(length) > 10 or int(length) > limit):
                raise ValueError("public registry response too large")
            chunks = bytearray()
            while len(chunks) <= limit:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError("public registry read budget exceeded")
                if connection.sock is not None:
                    connection.sock.settimeout(min(7.0, remaining))
                chunk = response.read1(min(16384, limit + 1 - len(chunks)))
                if not chunk:
                    break
                chunks.extend(chunk)
            if len(chunks) > limit or (length is not None and int(length) != len(chunks)):
                raise ValueError("public registry response length mismatch")
            return result(bytes(chunks))
        finally:
            connection.close()

    return get
