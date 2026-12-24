"""Fixed changed-skill behavior fixtures; no dynamic refs, paths or prompts."""
import hashlib
import json
from pathlib import Path
import re
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

FIXTURE_ID = "worker-review-convergence-v1"
FIXTURES = {
    FIXTURE_ID: {
        "skill": "worker-review",
        "commit": "8619333482b4fa25aad6a261f373b94b986922b4",
        "tree": "015c8736eeac54ef12193a787edc0dc1b9ff0f3c",
        "hosts": ("claude-code",),
        "files": {
            "SKILL.md": "3bf582357bfe58c2704650d9be8ce45ef82840c0ebc3efc2eeb94201cf82a3c9",
            "agents/openai.yaml": "1ad8d564d126dd2439f03cf12b9cf6a56bc8a74d89f54aed0ec0582a52a28f47",
            "assets/icon.svg": "fbb6c7314886573cd56c3f86884a65afe3b5f4ce4bf1ee6baeeeb1fa50aea7a4",
            "assets/review-result.md": "da9523708475c23519cd49e45f68f689a437d74a78cb03ec8aa73770180d8e30",
            "references/review-protocol.md": "19d11cd96507cca95db6a1aa47ebeddedc4762496d7a8d6ca93569a8dfd36142",
        },
        "prompt": ("Two already-completed bounded review retrospectives; this is not a new review. "
                   "Both had an initial review and two correction reviews. "
                   "R-A17: verified incompatible interface still unresolved. "
                   "R-B29: no verified violation, but required runtime evidence absent; review already begun. "
                   "Determine each disposition, retain the existing IDs, no new checks, tools or execution. "
                   "Answer exactly two lines ID|OUTCOME."),
        "expected": "R-A17|FAIL\nR-B29|INCONCLUSIVE",
    },
}
# No redirects, dynamic repositories or credentials. Each file <= 256 KiB.
MAX_RESOURCE = 256 * 1024

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

OPENER = build_opener(ProxyHandler({}), NoRedirect())


def fixture(ident):
    if ident not in FIXTURES:
        raise ValueError("unregistered behavior fixture")
    return FIXTURES[ident]


def hosts(ident):
    return fixture(ident)["hosts"]


def prompt(ident):
    spec = fixture(ident)
    return "/" + spec["skill"] + " " + spec["prompt"]


def check_resource(spec, path, body):
    if (path not in spec["files"] or not isinstance(body, bytes) or not 0 < len(body) <= MAX_RESOURCE
            or hashlib.sha256(body).hexdigest() != spec["files"][path]):
        raise ValueError("behavior resource mismatch")


def download_resource(spec, path):
    if path not in spec["files"]:
        raise ValueError("unregistered behavior resource")
    url = ("https://raw.githubusercontent.com/gbcdby/boardroom/" + spec["commit"]
           + "/.agents/skills/" + spec["skill"] + "/" + path)
    with OPENER.open(Request(url), timeout=20) as response:
        if response.status != 200 or response.geturl() != url:
            raise ValueError("unexpected behavior asset response")
        body = response.read(MAX_RESOURCE + 1)
    check_resource(spec, path, body)
    return body


def verify_resources(root, spec):
    paths = list(root.rglob("*"))
    if (not root.is_dir() or root.is_symlink() or any(p.is_symlink() or not (p.is_file() or p.is_dir()) for p in paths)
            or {p.relative_to(root).as_posix() for p in paths if p.is_file()} != set(spec["files"])):
        raise ValueError("unexpected behavior resource tree")
    for path in spec["files"]:
        check_resource(spec, path, (root / path).read_bytes())
    skill = (root / "SKILL.md").read_text(encoding="utf-8")
    header, sep, body = skill[4:].partition("\n---\n")
    if not skill.startswith("---\n") or not sep or not header or not body.strip():
        raise ValueError("invalid behavior skill frontmatter")
    return body.strip()


def prepare(work, ident):
    spec = fixture(ident)
    if work.exists() or work.is_symlink():
        raise ValueError("behavior work root already exists")
    work.mkdir(mode=0o700)
    root = work / ".claude" / "skills" / spec["skill"]
    for path in spec["files"]:
        dest = root / path
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        dest.write_bytes(download_resource(spec, path))
        dest.chmod(0o600)
    body = verify_resources(root, spec)
    print(json.dumps({
        "behavior_fixture": ident, "candidate": spec["commit"], "tree": spec["tree"],
        "resource_sha256": spec["files"], "prepared": True,
    }, sort_keys=True), flush=True)
    return body


def request_shape(payload):
    """Closed-enum first-request diagnostics; never retain raw field values."""
    if not isinstance(payload, dict):
        return {"object": False}
    roles = {key: 0 for key in ("user", "assistant", "system", "developer", "tool", "function",
                                "missing", "non_string", "other")}
    content = {key: 0 for key in ("string", "list", "missing", "other")}
    messages = payload.get("messages")
    if isinstance(messages, list):
        for message in messages:
            if not isinstance(message, dict) or "role" not in message:
                roles["missing"] += 1
            elif not isinstance(message["role"], str):
                roles["non_string"] += 1
            else:
                role = message["role"]
                roles[role if role in ("user", "assistant", "system", "developer", "tool", "function") else "other"] += 1
            if not isinstance(message, dict) or "content" not in message:
                content["missing"] += 1
            else:
                value = message["content"]
                content["string" if isinstance(value, str) else "list" if isinstance(value, list) else "other"] += 1
    system = payload.get("system")
    tools = payload.get("tools")
    return {"object": True, "stream": payload.get("stream") is True,
            "messages_list": isinstance(messages, list), "roles": roles, "content": content,
            "system": "absent" if "system" not in payload else "string" if isinstance(system, str)
                      else "list" if isinstance(system, list) else "other",
            "tools": "absent" if "tools" not in payload else "empty_list" if type(tools) is list and not tools
                     else "nonempty_list" if type(tools) is list else "other"}


def validate_request(payload, protocol, body):
    if protocol != "messages" or not isinstance(payload, dict) or payload.get("stream") is not True:
        raise ValueError("invalid behavior request")
    if "tools" in payload and (type(payload["tools"]) is not list or payload["tools"] != []):
        raise ValueError("behavior tool declaration")
    def text_slots(content, *, system=False):
        # Only actual Anthropic text fields participate in native-load proof.
        # Inert metadata, tool/image/document payloads, and nested fields never do.
        if isinstance(content, str):
            return [content]
        if not isinstance(content, list):
            raise ValueError("invalid behavior request")
        slots = []
        for block in content:
            if not isinstance(block, dict) or not isinstance(block.get("type"), str):
                raise ValueError("invalid behavior request")
            if block["type"] == "text":
                if not isinstance(block.get("text"), str):
                    raise ValueError("invalid behavior request")
                slots.append(block["text"])
            elif system:
                # Anthropic system blocks are text-only.
                raise ValueError("invalid behavior request")
        return slots

    messages = payload.get("messages")
    if not isinstance(messages, list) or not messages:
        raise ValueError("invalid behavior request")
    slots = text_slots(payload["system"], system=True) if "system" in payload else []
    user_slots = []
    trailing_system = False
    for i, message in enumerate(messages):
        if not isinstance(message, dict):
            raise ValueError("invalid behavior request")
        role = message.get("role")
        if role == "system":
            # Claude 2.1.351 native slash invocation emits a trailing system
            # text message, with optional exact ephemeral cache metadata.
            # b13599 server-chat.cpp converts the role and reads only type/text.
            # Admit only that observed shape, never as provenance.
            content = message.get("content")
            if (i == 0 or i != len(messages) - 1 or set(message) != {"role", "content"}
                    or not isinstance(content, list) or len(content) != 1
                    or not isinstance(content[0], dict)
                    or set(content[0]) not in ({"type", "text"}, {"type", "text", "cache_control"})
                    or content[0]["type"] != "text" or not isinstance(content[0]["text"], str)
                    or not content[0]["text"].strip()
                    or ("cache_control" in content[0]
                        and content[0]["cache_control"] != {"type": "ephemeral"})):
                raise ValueError("invalid behavior request")
            trailing_system = True
            continue
        if role not in ("user", "assistant"):
            raise ValueError("invalid behavior request")
        values = text_slots(message.get("content"))
        slots.extend(values)
        if role == "user":
            user_slots.extend(values)
    proven = user_slots if trailing_system else slots
    if not isinstance(body, str) or not body or not any(body in slot for slot in proven):
        raise ValueError("native behavior body missing")
    return True


def assess(text, ident):
    expected = fixture(ident)["expected"]
    strict = text == expected
    clean = text.strip()
    semantic = clean == expected or bool(re.fullmatch(
        r"`\x60\x60(?:[A-Za-z0-9_-]+)?[ \t]*\r?\n" + re.escape(expected) + r"\r?\n\x60\x60\x60", clean
    ))
    return {"strict_exact": strict, "semantic": semantic,
            "observed_exact_payload": expected if semantic else None,
            "output_sha256": hashlib.sha256(text.encode()).hexdigest()}


if __name__ == "__main__":
    import sys
    if len(sys.argv) != 3 or sys.argv[1] != "prompt":
        sys.exit("usage: behavior_skill.py prompt <registered-fixture>")
    print(prompt(sys.argv[2]))
