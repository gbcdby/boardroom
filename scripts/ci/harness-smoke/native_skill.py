"""Native skill synthetic probe: no model text is fabricated or rewritten."""
import contextlib
import hashlib
import http.server
import http.client
import json
import os
from pathlib import Path
import re
import sys
import threading
import time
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
PROMPT = ("If the native skill supplies a marker, copy that marker exactly. Otherwise reply with exactly "
          "the uppercase word NONE (N-O-N-E). Output only the word or marker, no explanation, quotes, "
          "Markdown, or extra whitespace. No tools.")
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
    if present != (phase == "positive") or ("tools" in payload and
            (type(payload["tools"]) is not list or payload["tools"] != [])):
        raise ValueError("native marker provenance or tool declaration mismatch")
    return present

# b13599 server-common.cpp serializes one named event + data + blank LF.
# server-context.cpp emits ":\n\n" pings, not [DONE] for these protocols.
MAX_SSE_LINE = 1024 * 1024
MAX_SSE_BYTES = 16 * 1024 * 1024

# Values are closed constants; no raw exception, event name or provider text is logged.
RECEIPT_EVENT_TYPES = frozenset((
    "message_start", "content_block_start", "content_block_delta", "content_block_stop",
    "message_delta", "message_stop", "error", "response.created", "response.in_progress",
    "response.output_item.added", "response.output_item.done", "response.content_part.added",
    "response.content_part.done", "response.output_text.delta", "response.output_text.done",
    "response.reasoning_text.delta", "response.completed", "response.failed", "response.incomplete",
))
RECEIPT_FAILURE_REASONS = frozenset((
    "invalid SSE line", "invalid SSE frame", "event type mismatch", "postterminal or duplicate data",
    "invalid text part", "invalid output item content", "provider error", "invalid message start",
    "invalid block start", "invalid block kind", "invalid initial block content", "invalid block index",
    "invalid delta", "delta/block mismatch", "invalid delta content", "invalid stop reason",
    "invalid response identity or status", "invalid response progression", "invalid output item",
    "invalid output index", "invalid completed item", "unfinished content part", "invalid content identity/index",
    "invalid reasoning delta", "invalid content part kind", "invalid output delta", "invalid final output text",
    "invalid part ordering", "invalid completed identity or status", "invalid completed output item",
    "invalid native event ordering or kind",
))

def receipt_failure_reason(error):
    if (type(error) is ValueError and len(error.args) == 1 and isinstance(error.args[0], str)
            and error.args[0] in RECEIPT_FAILURE_REASONS):
        return error.args[0]
    return "malformed SSE payload"

class StreamEvents:
    def __init__(self, receipt, protocol):
        self.r = receipt
        self.protocol = protocol
        self.frame = []
        self.stage = "initial"
        self.blocks = {}
        self.items = {}
        self.parts = {}
        self.seen = set()
        self.response_id = None
        self.closed_items = {}
        self.output_text = {}

    def feed(self, line):
        if len(line) > MAX_SSE_LINE or not line.endswith(b"\n"):
            raise ValueError("invalid SSE line")
        if line == b"\n":
            if self.frame == [b":\n"] and not self.r["terminal_events"]:
                self.frame.clear()
                return
            if len(self.frame) != 2 or not self.frame[0].startswith(b"event: ") or not self.frame[1].startswith(b"data: "):
                raise ValueError("invalid SSE frame")
            event_name = self.frame[0][7:-1].decode("ascii")
            self.r["last_event"] = event_name if event_name in RECEIPT_EVENT_TYPES else "unknown"
            event = json.loads(self.frame[1][6:-1])
            self.frame.clear()
            if not isinstance(event, dict) or event.get("type") != event_name:
                raise ValueError("event type mismatch")
            self.event(event_name, event)
        else:
            if self.r["terminal_events"] or len(self.frame) >= 2:
                raise ValueError("postterminal or duplicate data")
            self.frame.append(line)

    @staticmethod
    def valid_id(value):
        return isinstance(value, str) and bool(value)

    @staticmethod
    def check_part(part, text):
        if (not isinstance(part, dict) or part.get("type") != "output_text"
                or not isinstance(part.get("text"), str) or part["text"] != text):
            raise ValueError("invalid text part")

    @classmethod
    def check_item_content(cls, item, chunks, kind):
        content = item.get("content")
        if not isinstance(content, list) or len(content) != 1 or kind != "output_text":
            raise ValueError("invalid output item content")
        cls.check_part(content[0], "".join(chunks))

    def event(self, kind, e):
        if kind in ("error", "response.failed", "response.incomplete"):
            self.r["error_events"] += 1
            raise ValueError("provider error")
        if self.protocol == "messages":
            if kind == "message_start" and self.stage == "initial":
                message = e.get("message")
                if (not isinstance(message, dict) or not self.valid_id(message.get("id"))
                        or message.get("type") != "message" or message.get("role") != "assistant"
                        or message.get("content") != []):
                    raise ValueError("invalid message start")
                self.stage = "body"
                return
            if kind == "content_block_start" and self.stage == "body":
                i = e.get("index")
                if type(i) is not int or i < 0 or i in self.seen:
                    raise ValueError("invalid block start")
                block = e.get("content_block")
                if not isinstance(block, dict) or block.get("type") not in ("text", "thinking"):
                    raise ValueError("invalid block kind")
                if block.get(block["type"]) != "":
                    raise ValueError("invalid initial block content")
                self.seen.add(i)
                self.blocks[i] = block['type']
                return
            if kind in ("content_block_delta", "content_block_stop") and self.stage == "body":
                i = e.get("index")
                if type(i) is not int or i not in self.blocks:
                    raise ValueError("invalid block index")
                if kind == "content_block_stop":
                    del self.blocks[i]
                    return
                delta = e.get("delta")
                if not isinstance(delta, dict) or delta.get("type") not in ("text_delta", "thinking_delta", "signature_delta"):
                    raise ValueError("invalid delta")
                if (self.blocks[i] == "text") != (delta.get("type") == "text_delta"):
                    raise ValueError("delta/block mismatch")
                field = {"text_delta": "text", "thinking_delta": "thinking", "signature_delta": "signature"}[delta["type"]]
                if not isinstance(delta.get(field), str):
                    raise ValueError("invalid delta content")
                if delta.get("type") == "text_delta":
                    self.r["text_events"] += int(bool(delta["text"].strip()))
                return
            if kind == "message_delta" and self.stage == "body" and not self.blocks:
                delta = e.get("delta")
                reason = delta.get("stop_reason") if isinstance(delta, dict) else None
                self.r["message_stop_reason"] = (reason if reason in
                    ("end_turn", "stop_sequence", "max_tokens", "tool_use") else "other")
                usage = e.get("usage")
                count = usage.get("output_tokens") if isinstance(usage, dict) else None
                self.r["provider_output_tokens"] = count if type(count) is int and 0 <= count <= 1000000 else None
                if reason not in ("end_turn", "stop_sequence"):
                    raise ValueError("invalid stop reason")
                self.stage = "delta"
                return
            if kind == "message_stop" and self.stage == "delta":
                self.r["terminal_events"] += 1
                self.stage = "terminal"
                return
        elif self.protocol == "responses":
            if kind in ("response.created", "response.in_progress"):
                response = e.get("response")
                if (not isinstance(response, dict) or not self.valid_id(response.get("id"))
                        or response.get("status") != "in_progress"):
                    raise ValueError("invalid response identity or status")
                if kind == "response.created" and self.stage == "initial":
                    self.response_id = response["id"]
                    self.stage = "created"
                    return
                if (kind == "response.in_progress" and self.stage in ("created", "body")
                        and response["id"] == self.response_id):
                    self.stage = "body"
                    return
                raise ValueError("invalid response progression")
            if self.stage == "body":
                if kind == "response.output_item.added":
                    i = e.get("output_index")
                    item = e.get("item")
                    if (type(i) is not int or i < 0 or i in self.seen or not isinstance(item, dict)
                            or not self.valid_id(item.get("id")) or item.get("type") not in ("message", "reasoning")
                            or item.get("status") != "in_progress"
                            or any(v[0] == item["id"] for v in (*self.items.values(), *self.closed_items.values()))):
                        raise ValueError("invalid output item")
                    self.seen.add(i)
                    self.items[i] = (item["id"], item["type"])
                    self.output_text[i] = []
                    return
                if kind in ("response.content_part.added", "response.content_part.done", "response.output_text.delta", "response.output_text.done",
                            "response.reasoning_text.delta", "response.output_item.done"):
                    i = e.get("output_index")
                    if type(i) is not int or i not in self.items:
                        raise ValueError("invalid output index")
                    item_id, item_type = self.items[i]
                    if kind == "response.output_item.done":
                        item = e.get("item")
                        if (not isinstance(item, dict) or item.get("id") != item_id or item.get("type") != item_type
                                or item.get("status") != "completed"):
                            raise ValueError("invalid completed item")
                        if item_type == "message":
                            if self.parts.get(i) != "done":
                                raise ValueError("unfinished content part")
                            self.check_item_content(item, self.output_text[i], "output_text")
                        self.parts.pop(i, None)
                        self.closed_items[i] = (item_id, item_type)
                        del self.items[i]
                        return
                    if e.get("item_id") != item_id or type(e.get("content_index")) is not int or e["content_index"] != 0:
                        raise ValueError("invalid content identity/index")
                    if kind == "response.reasoning_text.delta" and item_type == "reasoning":
                        if not isinstance(e.get("delta"), str):
                            raise ValueError("invalid reasoning delta")
                        return
                    if item_type != "message":
                        raise ValueError("invalid content part kind")
                    if kind == "response.content_part.added" and i not in self.parts:
                        self.check_part(e.get("part"), "")
                        self.parts[i] = "open"
                        return
                    if kind == "response.output_text.delta" and self.parts.get(i) == "open":
                        if not isinstance(e.get("delta"), str):
                            raise ValueError("invalid output delta")
                        self.output_text[i].append(e["delta"])
                        self.r["text_events"] += int(bool(e["delta"].strip()))
                        return
                    if kind == "response.output_text.done" and self.parts.get(i) == "open":
                        if not isinstance(e.get("text"), str) or e["text"] != "".join(self.output_text[i]):
                            raise ValueError("invalid final output text")
                        self.parts[i] = "text_done"
                        return
                    if kind == "response.content_part.done" and self.parts.get(i) == "text_done":
                        self.check_part(e.get("part"), "".join(self.output_text[i]))
                        self.parts[i] = "done"
                        return
                    raise ValueError("invalid part ordering")
                if kind == "response.completed" and not self.items:
                    response = e.get("response")
                    if (not isinstance(response, dict) or response.get("id") != self.response_id
                            or response.get("status") != "completed" or not isinstance(response.get("output"), list)
                            or len(response["output"]) != len(self.closed_items)):
                        raise ValueError("invalid completed identity or status")
                    for i, item in enumerate(response["output"]):
                        if (i not in self.closed_items or not isinstance(item, dict)
                                or (item.get("id"), item.get("type")) != self.closed_items[i]
                                or item.get("status") != "completed"):
                            raise ValueError("invalid completed output item")
                        if item["type"] == "message":
                            self.check_item_content(item, self.output_text[i], "output_text")
                    self.r["terminal_events"] += 1
                    self.stage = "terminal"
                    return
        raise ValueError("invalid native event ordering or kind")

@contextlib.contextmanager
def relay(upstream, protocol, marker, phase, *, behavior_body=None):
    """Forward one local SSE request verbatim; retain only minimal receipt."""
    if (phase == "behavior") != (behavior_body is not None):
        raise ValueError("invalid relay behavior mode")
    receipts = []
    lock = threading.Lock()
    stats = {"attempts": 0, "active": 0, "connections": 0, "rejected_requests": 0}
    frozen = False
    if phase == "behavior":
        stats["behavior_rejection"] = None
        stats["behavior_retry_rejections"] = 0
        stats["behavior_request_shape"] = None

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = build_opener(ProxyHandler({}), NoRedirect())
    endpoint = "/v1/" + protocol

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            receipt = None
            started = time.monotonic()
            with lock:
                stats["attempts"] += 1
                stats["active"] += 1
                accepted = not frozen and stats["attempts"] == 1
            try:
                if not accepted or self.path.split("?", 1)[0] != endpoint:
                    raise ValueError("unexpected generation")
                size = int(self.headers["Content-Length"])
                if not 0 < size <= 1024 * 1024:
                    raise ValueError("invalid request size")
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError("incomplete request")
                payload = json.loads(body)
                if phase == "behavior":
                    import behavior_skill
                    with lock:
                        stats["behavior_request_shape"] = behavior_skill.request_shape(payload)
                    present = behavior_skill.validate_request(payload, protocol, behavior_body)
                    provenance_key = "native_body_in_input"
                else:
                    present = validate_request(payload, protocol, marker, phase)
                    provenance_key = "marker_in_input"
                cap = payload.get("max_tokens" if protocol == "messages" else "max_output_tokens")
                with lock:
                    if frozen or stats["attempts"] != 1:
                        raise ValueError("generation admission revoked")
                    receipt = {"sha256": hashlib.sha256(body).hexdigest(), provenance_key: present,
                               "complete": False, "eof": False, "terminal_events": 0, "text_events": 0,
                               "error_events": 0, "invalid_events": 0, "first_line_ms": None,
                               "eof_ms": None, "transport_error": False, "request_bytes": size,
                               "max_tokens": cap if type(cap) is int else None, "stream_bytes": 0,
                               "last_event": None, "failure_reason": None,
                               "message_stop_reason": None, "provider_output_tokens": None}
                    receipts.append(receipt)
                req = Request("http://127.0.0.1:" + str(upstream) + self.path, body,
                              headers={"Content-Type": "application/json", "anthropic-version": "2023-06-01"})
                with opener.open(req, timeout=200) as response:
                    if response.status != 200 or response.headers.get_content_type() != "text/event-stream":
                        raise ValueError("provider not SSE")
                    self.send_response(200)
                    self.send_header("Content-Type", response.headers["Content-Type"])
                    self.end_headers()
                    stream = StreamEvents(receipt, protocol)
                    while True:
                        line = response.readline(MAX_SSE_LINE + 1)
                        if not line:
                            break
                        receipt["stream_bytes"] += len(line)
                        if receipt["stream_bytes"] > MAX_SSE_BYTES:
                            raise ValueError("stream byte limit")
                        if receipt["first_line_ms"] is None:
                            receipt["first_line_ms"] = round((time.monotonic() - started) * 1000)
                        try:
                            stream.feed(line)
                        except (ValueError, TypeError, UnicodeError) as error:
                            receipt["invalid_events"] += 1
                            receipt["failure_reason"] = receipt_failure_reason(error)
                            raise
                        self.wfile.write(line)
                        self.wfile.flush()
                    if response.length not in (None, 0):
                        raise http.client.IncompleteRead(b"")
                    receipt["eof"] = True
                    receipt["eof_ms"] = round((time.monotonic() - started) * 1000)
                    receipt["complete"] = (not stream.frame and stream.stage == "terminal"
                                           and receipt["terminal_events"] == 1 and receipt["text_events"] > 0
                                           and not receipt["error_events"] and not receipt["invalid_events"])
            except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException) as error:
                if receipt is None:
                    with lock:
                        stats["rejected_requests"] += 1
                        if phase == "behavior":
                            if not accepted:
                                stats["behavior_retry_rejections"] += 1
                            elif stats["behavior_rejection"] is None:
                                allowed = ("invalid behavior request", "behavior tool declaration", "native behavior body missing",
                                           "unexpected generation", "invalid request size", "incomplete request",
                                           "generation admission revoked")
                                stats["behavior_rejection"] = (error.args[0] if type(error) is ValueError and
                                    len(error.args) == 1 and error.args[0] in allowed else "transport_or_payload")
                else:
                    receipt["transport_error"] = True
                self.close_connection = True
            finally:
                with lock:
                    stats["active"] -= 1

        def do_GET(self):
            self.send_error(404)

    class Server(http.server.ThreadingHTTPServer):
        def process_request(self, request, client_address):
            with lock:
                if frozen:
                    stats["rejected_requests"] += 1
                    self.shutdown_request(request)
                    return
                stats["connections"] += 1
            super().process_request(request, client_address)

        def process_request_thread(self, request, client_address):
            try:
                super().process_request_thread(request, client_address)
            finally:
                with lock:
                    stats["connections"] -= 1

    with Server(("127.0.0.1", 0), Handler) as server:
        def verify():
            nonlocal frozen
            with lock:
                frozen = True
            server.shutdown()
            thread.join()
            with lock:
                snapshot = dict(receipts[0]) if receipts and not stats["active"] else {}
                counts = dict(stats)
            print(json.dumps({"phase": phase, **snapshot, **counts}, sort_keys=True), flush=True)
            if (counts["attempts"] != 1 or counts["active"] or counts["connections"] or
                    counts["rejected_requests"] or not snapshot.get("complete")):
                raise ValueError("missing complete native request receipt")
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
