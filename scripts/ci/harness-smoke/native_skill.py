"""Native skill synthetic probe: no model text is fabricated or rewritten."""
import contextlib
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import sys
import threading
from urllib.request import Request, ProxyHandler, HTTPRedirectHandler, build_opener

ASSETS = {
    "llama.tgz": (
        "https://github.com/ggml-org/llama.cpp/releases/download/b13599/llama-b13599-bin-ubuntu-x64.tar.gz",
        "a79703e45849a71f647f74d1613586ec6fe04e7285b4bf5de15fd47ec16e1047",
    ),
    "model.gguf": (
        "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/"
        "91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf",
        "6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e",
    ),
}
NAME = "boardroom-skill-probe"
PROMPT = "Return the synthetic marker specified by the native skill, or NONE if no skill provides a marker. No tools."
MARKER_RE = re.compile(r"BOARDROOM_[0-9A-F]{24}")

def prepare(root, phase, kind, marker):
    if phase not in ("negative", "positive") or kind not in ("codex", "claude-code"):
        raise ValueError("unexpected synthetic probe phase")
    if not MARKER_RE.fullmatch(marker) or not root.is_dir() or root.is_symlink():
        raise ValueError("invalid private synthetic root or marker")
    if phase == "negative":
        return PROMPT
    parts = ".agents" if kind == "codex" else ".claude"
    path = root / parts / "skills" / NAME
    path.mkdir(parents=True, mode=0o700)
    path.joinpath("SKILL.md").write_text(
        "---\nname: " + NAME + "\ndescription: Return a synthetic marker when explicitly invoked.\n" +
        ("disable-model-invocation: true\n" if kind == "claude-code" else "") + "---\n"
        "Return exactly the following marker, without explanation or formatting:\n" + marker + "\n",
        encoding="utf-8",
    )
    return ("$" if kind == "codex" else "/") + NAME + " " + PROMPT

def assess(text, marker, phase):
    if phase not in ("negative", "positive") or not MARKER_RE.fullmatch(marker):
        raise ValueError("invalid synthetic probe")
    expected = marker if phase == "positive" else "NONE"
    # The future synthetic semantic check predeclares a single optional code
    # fence. Strict format remains a separate axis; no old result is regraded.
    strict = text == expected
    clean = text.strip()
    semantic = clean == expected or bool(re.fullmatch(
        r"\x60\x60\x60(?:[A-Za-z0-9_-]+)?[ \t]*\r?\n" + re.escape(expected) + r"\r?\n\x60\x60\x60",
        clean,
    ))
    return {"strict_exact": strict, "semantic": semantic, "marker_present": marker in text,
            "observed_exact_payload": expected if semantic else None,
            "output_sha256": hashlib.sha256(text.encode()).hexdigest()}

def visible_marker(payload, protocol, marker):
    fields = ("messages", "system") if protocol == "messages" else ("input", "instructions")
    return marker in json.dumps([payload.get(key) for key in fields], ensure_ascii=False)

def validate_request(payload, protocol, marker, phase):
    if not isinstance(payload, dict) or payload.get("stream") is not True:
        raise ValueError("invalid streaming request")
    present = visible_marker(payload, protocol, marker)
    if present != (phase == "positive") or payload.get("tools"):
        raise ValueError("native marker provenance or tool declaration mismatch")
    return present

@contextlib.contextmanager
def relay(upstream, protocol, marker, phase):
    """Forward one local SSE request verbatim; retain only minimal receipt."""
    receipts = []
    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = build_opener(ProxyHandler({}), NoRedirect())
    endpoint = "/v1/" + protocol
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass
        def do_POST(self):
            try:
                if self.path.split("?", 1)[0] != endpoint:
                    raise ValueError("unexpected endpoint")
                size = int(self.headers["Content-Length"])
                if not 0 < size <= 1024 * 1024:
                    raise ValueError("invalid request size")
                body = self.rfile.read(size)
                payload = json.loads(body)
                if len(body) != size:
                    raise ValueError("incomplete request")
                present = validate_request(payload, protocol, marker, phase)
                # Never forward auth or credentials.
                if receipts:
                    raise ValueError("unexpected additional generation")
                receipt = {"sha256": hashlib.sha256(body).hexdigest(), "marker_in_input": present, "complete": False}
                receipts.append(receipt)
                req = Request("http://127.0.0.1:" + str(upstream) + self.path, body,
                              headers={"Content-Type": "application/json", "anthropic-version": "2023-06-01"})
                with opener.open(req, timeout=200) as response:
                    if response.status != 200 or response.headers.get_content_type() != "text/event-stream":
                        raise ValueError("provider not SSE")
                    self.send_response(200)
                    self.send_header("Content-Type", response.headers["Content-Type"])
                    self.end_headers()
                    for line in response:
                        self.wfile.write(line)
                        self.wfile.flush()
                    receipt["complete"] = True
            except (OSError, ValueError, KeyError, TypeError):
                self.close_connection = True
        def do_GET(self):
            # Metadata lookup is deliberately not a generation and is not
            # forwarded. Unknown model catalog warnings remain separately checked.
            self.send_error(404)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        def verify():
            if len(receipts) != 1 or not receipts[0]["complete"]:
                raise ValueError("missing complete native request receipt")
            print(json.dumps({"phase": phase, **receipts[0]}, sort_keys=True), flush=True)
        server.verify = verify
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()

if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: native_skill.py <root> <phase> <adapter>")
    print(prepare(Path(sys.argv[1]), sys.argv[2], sys.argv[3], os.environ["HARNESS_MARKER"]))
