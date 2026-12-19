"""Read fixed public GitHub registry metadata without sending credentials."""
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


def public_registry_reader(*, budget=20.0, on_status=None):
    """Build one reader with a shared, finite budget for all registry calls.

    Direct system-trusted TLS only; never follows redirects or adds authentication.
    Call in trusted controller checkout before handling any candidate-controlled code.
    """
    return _public_reader(False, budget, on_status)


def public_actions_reader(*, budget=20.0):
    """Read three exact public Actions metadata shapes, never artifact bytes."""
    return _public_reader(True, budget, None)


def _public_reader(actions, budget, on_status):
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
            connection.request("GET", request_target, headers={
                "Accept": "application/vnd.github+json",
                "Accept-Encoding": "identity",
                "User-Agent": "Boardroom-Preview-CI",
                "X-GitHub-Api-Version": "2022-11-28",
            })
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
