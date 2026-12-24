"""Deterministic registry, provider and Codex receipt checks (no network)."""
import hashlib
import contextlib
import io
import inspect
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import run
import native_skill
import behavior_skill


class HarnessContracts(unittest.TestCase):
    def test_checked_in_registry(self):
        installed = run.registry()
        self.assertEqual(installed["claude-code"], "messages")
        self.assertEqual(installed["codex"], "responses")

    def test_native_skill_capabilities(self):
        self.assertEqual(run.registry(skill_only=True), {"codex": "responses", "claude-code": "messages"})

    def test_registry_rejects_unsafe_or_incomplete_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            reg = root / "registry.json"
            adapters = root / "adapters"
            adapters.mkdir()
            (adapters / "safe.sh").touch()
            for rows in (
                [], [{"id": "../safe", "protocol": "messages"}],
                [{"id": "absent", "protocol": "responses"}],
                [{"id": "safe", "protocol": "chat"}],
                [{"id": "safe", "protocol": "responses", "native_skill": "true"}],
                [{"id": "safe", "protocol": "responses"}] * 2,
            ):
                reg.write_text(json.dumps({"schema": 1, "harnesses": rows}))
                with self.subTest(rows=rows), self.assertRaises(run.ContractError):
                    run.registry(reg, adapters)
            reg.write_text(json.dumps({"schema": 1, "harnesses": [{"id": "safe", "protocol": "responses"}]}))
            self.assertEqual(run.registry(reg, adapters), {"safe": "responses"})
            (adapters / "unknown.sh").touch()
            with self.assertRaises(run.ContractError):
                run.registry(reg, adapters)

    def test_native_skill_marker_contract(self):
        marker = "BOARDROOM_" + "A" * 24
        self.assertTrue(native_skill.assess(marker, marker, "positive")["strict_exact"])
        fenced = native_skill.assess("```python\n" + marker + "\n```", marker, "positive")
        self.assertTrue(fenced["semantic"])
        self.assertFalse(fenced["strict_exact"])
        self.assertFalse(native_skill.assess("prefix " + marker, marker, "positive")["semantic"])
        self.assertTrue(native_skill.assess("NONE", marker, "negative")["semantic"])
        self.assertFalse(native_skill.assess(marker, marker, "negative")["semantic"])
        self.assertFalse(native_skill.visible_marker({"input": "NONE", "metadata": marker}, "responses", marker))
        self.assertTrue(native_skill.visible_marker({"messages": [{"content": marker}]}, "messages", marker))
        self.assertTrue(native_skill.visible_marker({"input": [{"content": marker}]}, "responses", marker))

    def test_native_skill_request_contract(self):
        marker = "BOARDROOM_" + "C" * 24
        valid = {"input": [{"content": marker}], "stream": True, "tools": []}
        self.assertTrue(native_skill.validate_request(valid, "responses", marker, "positive"))
        self.assertFalse(native_skill.validate_request({**valid, "input": "NONE"}, "responses", marker, "negative"))
        for invalid in ({**valid, "input": "NONE"}, {**valid, "stream": False}, {**valid, "tools": [{"type": "shell"}]}):
            with self.assertRaises(ValueError):
                native_skill.validate_request(invalid, "responses", marker, "positive")
        with self.assertRaises(ValueError):
            native_skill.validate_request(valid, "responses", marker, "negative")

    def test_native_skill_phase_roots(self):
        marker = "BOARDROOM_" + "B" * 24
        with tempfile.TemporaryDirectory() as directory:
            for kind, folder, prefix in (("codex", ".agents", "$"), ("claude-code", ".claude", "/")):
                negative = Path(directory) / (kind + "-negative")
                positive = Path(directory) / (kind + "-positive")
                negative.mkdir()
                positive.mkdir()
                plain = native_skill.prepare(negative, "negative", kind, marker)
                chosen = native_skill.prepare(positive, "positive", kind, marker)
                self.assertFalse(list(negative.iterdir()))
                self.assertEqual(chosen, prefix + native_skill.NAME + " " + plain)
                self.assertNotIn(marker, chosen)
                body = (positive / folder / "skills" / native_skill.NAME / "SKILL.md").read_text()
                self.assertEqual(body.count(marker), 1)

    def test_stream_requires_real_text_completion_and_no_errors(self):
        for protocol, text, done in (
            ("responses", {"type": "response.output_text.delta", "delta": "synthetic"},
             {"type": "response.completed", "response": {"status": "completed"}}),
            ("messages", {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "synthetic"}},
             {"type": "message_stop"}),
        ):
            with self.subTest(protocol=protocol):
                self.assertTrue(run.real_stream([text, done], protocol))
                self.assertFalse(run.real_stream([text], protocol))
                self.assertFalse(run.real_stream([done], protocol))
                self.assertFalse(run.real_stream([text, done, {"type": "error"}], protocol))

    def test_generation_count_does_not_count_prompt(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "server.log"
            log.write_text("x | prompt eval time = 20ms\nx |        eval time = 30ms\n")
            self.assertEqual(run.generation_count(log), 1)

    def test_codex_skill_only_config_disables_builtin_tool_declarations(self):
        # Execute the actual TOML-writing function without launching an agent,
        # provider, or installer. The relay still independently requires zero
        # declared tools and checks native marker provenance on real requests.
        source = (run.ROOT / "adapters/codex.sh").read_text()
        start = source.index("write_config() {")
        end = source.index("\ncase $1 in", start)
        function = source[start:end]
        expected_features = (
            "view_image = false", "multi_agent_v2 = false",
            "goals = false", "send_message_to_user_async = false",
        )
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "config.toml"
            for mode in ("run", "skill-negative", "skill-positive", "unknown"):
                if config.exists():
                    config.unlink()
                script = (
                    "set -euo pipefail\n" + function
                    + '\nphase_config="$1"; model=qwen-local; HARNESS_PORT=12345\n'
                    + 'write_config "$2"\n'
                )
                checked = subprocess.run(
                    ["bash", "-c", script, "config-probe", directory, mode],
                    text=True, capture_output=True, check=False,
                )
                with self.subTest(mode=mode):
                    if mode == "unknown":
                        self.assertNotEqual(checked.returncode, 0)
                        self.assertFalse(config.exists())
                        continue
                    self.assertEqual(checked.returncode, 0, checked.stderr)
                    body = config.read_text()
                    self.assertIn("shell_tool = false\n", body)
                    self.assertIn('web_search = "disabled"\n', body)
                    self.assertIn('base_url = "http://127.0.0.1:12345/v1"\n', body)
                    self.assertNotIn("multi_agent =", body)
                    self.assertEqual("[agents]\nenabled = false" in body, mode != "run")
                    for feature in expected_features:
                        self.assertEqual(feature in body, mode != "run")
                    self.assertEqual(
                        "[tools.experimental_request_user_input]\nenabled = false" in body,
                        mode != "run",
                    )

    def test_skill_phase_matrix_keeps_strict_failure_but_probes_independent_positive(self):
        for negative, positive, calls, outcome in (
            (False, True, ["negative", "positive"], False),
            (True, False, ["negative", "positive"], False),
            (True, True, ["negative", "positive"], True),
            (run.ContractError("unsafe"), True, ["negative"], None),
            (None, True, ["negative"], None),
        ):
            seen = []
            def execute(phase):
                seen.append(phase)
                value = negative if phase == "negative" else positive
                if isinstance(value, Exception):
                    raise value
                return value
            if outcome is None:
                with self.assertRaises(run.ContractError):
                    run.qualify_skill_phases(execute)
            else:
                self.assertIs(run.qualify_skill_phases(execute), outcome)
            self.assertEqual(seen, calls)

    def test_actual_skill_receipts_and_decision_contract(self):
        marker = "BOARDROOM_" + "A" * 24
        for ident in ("codex", "claude-code"):
            source = (run.ROOT / "adapters" / (ident + ".sh")).read_text()
            validator = source.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
            for phase, text, expected in (
                ("negative", "None", False),
                ("negative", "NONE", True),
                ("negative", "NONE\n", False),
                ("positive", marker, True),
                ("positive", "```\n" + marker + "\n```", False),
            ):
                with self.subTest(ident=ident, phase=phase, text=text), tempfile.TemporaryDirectory() as directory:
                    path = Path(directory) / "events.jsonl"
                    if ident == "codex":
                        events = [{"type": "thread.started"}, {"type": "turn.started"},
                                  {"type": "item.completed", "item": {"type": "agent_message", "text": text}},
                                  {"type": "turn.completed", "usage": {"output_tokens": 2}}]
                        args = [str(path), marker, "0", "qwen-local", "skill-" + phase]
                    else:
                        events = [{"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}},
                                  {"type": "result", "subtype": "success", "is_error": False, "num_turns": 1,
                                   "stop_reason": "end_turn", "permission_denials": [], "result": text,
                                   "usage": {"output_tokens": 2}}]
                        args = [str(path), marker, "skill-" + phase]
                    path.write_text("\n".join(json.dumps(e) for e in events))
                    checked = subprocess.run(["python3", "-c", validator, *args, str(run.ROOT / "native_skill.py")],
                                             text=True, capture_output=True, check=False)
                    self.assertEqual(checked.returncode, 0 if expected else 3, checked.stderr)
                    self.assertIs(run.skill_receipt(checked, ident, marker, phase), expected)
                    receipt = json.loads(checked.stdout)
                    for changed in ({"tool_items": 1}, {"infrastructure_pass": False},
                                    {"output_tokens": True}, {"phase": "other"}, {"strict_exact": not expected},
                                    {"output_sha256": "bad"}, {"unexpected": 1}):
                        invalid = subprocess.CompletedProcess([], checked.returncode, json.dumps({**receipt, **changed}))
                        with self.assertRaises(run.ContractError):
                            run.skill_receipt(invalid, ident, marker, phase)
                    for invalid in (subprocess.CompletedProcess([], 3, ""),
                                    subprocess.CompletedProcess([], 1, checked.stdout),
                                    subprocess.CompletedProcess([], checked.returncode, checked.stdout * 2)):
                        with self.assertRaises(run.ContractError):
                            run.skill_receipt(invalid, ident, marker, phase)
                    if ident == "codex":
                        events.insert(2, {"type": "item.completed", "item": {"type": "command_execution"}})
                    else:
                        events.insert(1, {"type": "user", "message": {"content": [{"type": "tool_result"}]}})
                    path.write_text("\n".join(json.dumps(e) for e in events))
                    unsafe = subprocess.run(["python3", "-c", validator, *args, str(run.ROOT / "native_skill.py")],
                                            text=True, capture_output=True, check=False)
                    self.assertNotIn(unsafe.returncode, (0, 3))
                    with self.assertRaises((ValueError, run.ContractError)):
                        run.skill_receipt(unsafe, ident, marker, phase)

    def test_skill_receipt_log_rejects_untrusted_stdout_canary(self):
        marker = "BOARDROOM_" + "A" * 24
        canary = "UNEXPECTED_PRIVATE_RAW_CANARY"
        value = {"adapter": "codex", "phase": "negative", "infrastructure_pass": True,
                 "completed_turns": 1, "output_tokens": 2, "tool_items": 0,
                 "semantic": True, "strict_exact": True, "marker_present": False,
                 "observed_exact_payload": "NONE",
                 "output_sha256": hashlib.sha256(b"NONE").hexdigest(), "status": "pass", "cli_exit": 0}
        # Raw stdout must not be replayed at the call site before provider and
        # schema verification. Both malformed and structured extra data fail.
        self.assertNotIn("result.stdout", inspect.getsource(run.run_harness))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            for raw in (canary, json.dumps({**value, "unexpected": canary}),
                        json.dumps({**value, "observed_exact_payload": canary}),
                        json.dumps(value) + "\n" + canary):
                with self.assertRaises(ValueError):
                    run.skill_receipt(subprocess.CompletedProcess([], 0, raw), "codex", marker, "negative")
            self.assertEqual(out.getvalue(), "")
            self.assertTrue(run.skill_receipt(subprocess.CompletedProcess([], 0, json.dumps(value)),
                                              "codex", marker, "negative"))
        self.assertNotIn(canary, out.getvalue())
        self.assertEqual(json.loads(out.getvalue()), value)

    def test_codex_receipt_rejects_tool_failure_and_unknown_warning(self):
        source = (run.ROOT / "adapters/codex.sh").read_text()
        validator = source.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
        text = {"type": "item.completed", "item": {"type": "agent_message", "text": "other text"}}
        end = {"type": "turn.completed", "usage": {"output_tokens": 2}}
        warning = {"type": "item.completed", "item": {"type": "error", "severity": "warning",
                   "message": "Model metadata for `qwen-local` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."}}
        thread, start = {"type": "thread.started"}, {"type": "turn.started"}
        lookalike = {"type": "item.completed", "item": {"type": "error", "severity": "warning",
                     "message": "Model metadata for qwen-local not found. Unexpected fallback metadata."}}
        wrong_model = {"type": "item.completed", "item": {**warning["item"],
                       "message": warning["item"]["message"].replace("qwen-local", "other-model")}}
        deprecated = {"type": "item.completed", "item": {"type": "error", "severity": "warning",
                      "message": "`[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled."}}
        self.assertEqual(hashlib.sha256(deprecated["item"]["message"].encode()).hexdigest(),
                         "10e429c6f7c59a81527dbeb24563d2168aa3281c25988664df5fcc1300aed7f0")
        tool = {"type": "item.completed", "item": {"type": "command_execution"}}
        error = {"type": "item.completed", "item": {"type": "error", "message": "fallback model metadata not found"}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.jsonl"
            for events, status, should_pass in (
                ([thread, start, text, end], 0, True), ([thread, warning, start, text, end], 0, True),
                ([thread, text, end], 0, False),
                ([thread, {"type": "item.completed", "item": {**warning["item"], "type": "agent_message", "text": "outside"}}, start, end], 0, False), ([thread, start, start, text, end], 0, False),
                ([thread, start, end, text], 0, False), ([thread, start, text, {"type": "unknown"}, end], 0, False),
                ([thread, start, deprecated, text, end], 0, False),
                ([thread, start, lookalike, text, end], 0, False), ([thread, start, wrong_model, text, end], 0, False),
                ([thread, start, tool, text, end], 0, False), ([thread, start, error, text, end], 0, False),
                ([thread, start, text, end], 1, False), ([thread, start, {"type": "turn.failed"}, text, end], 0, False),
            ):
                with self.subTest(events=events, status=status):
                    path.write_text("\n".join(json.dumps(e) for e in events))
                    checked = subprocess.run(
                        ["python3", "-c", validator, str(path), "EXPECTED", str(status), "qwen-local"],
                        text=True, capture_output=True, check=False,
                    )
                    self.assertEqual(checked.returncode == 0, should_pass, checked.stderr)
                    if should_pass:
                        self.assertFalse(json.loads(checked.stdout)["marker_exact"])

    def test_claude_receipt_rejects_tools_and_incomplete_turn(self):
        source = (run.ROOT / "adapters/claude-code.sh").read_text()
        validator = source.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
        message = {"type": "assistant", "message": {"content": [{"type": "text", "text": "other"}]}}
        final = {"type": "result", "subtype": "success", "is_error": False, "num_turns": 1,
                 "stop_reason": "end_turn", "permission_denials": [], "result": "other", "usage": {"output_tokens": 2}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.jsonl"
            for events, expected in (
                ([message, final], True), ([message], False), ([message, final, final], False),
                ([message, {**final, "usage": {"output_tokens": 0}}], False),
                ([message, {"type": "user", "message": {"content": [{"type": "tool_result"}]}}, final], False),
                ([message, {"type": "assistant", "message": {"content": [{"type": "tool_use"}]}}, final], False),
            ):
                with self.subTest(events=events):
                    path.write_text("\n".join(json.dumps(event) for event in events))
                    checked = subprocess.run(["python3", "-c", validator, str(path), "EXPECTED"],
                                             text=True, capture_output=True, check=False)
                    self.assertEqual(checked.returncode == 0, expected, checked.stderr)


    def test_native_skill_relay_completion(self):
        import contextlib, http.server, http.client, io, socket, threading, urllib.request
        marker="BOARDROOM_"+"0"*24
        def E(k,**kw): return (f"event: {k}\ndata: "+json.dumps({"type":k,**kw})+"\n\n").encode()
        mstart=E("message_start",message={"id":"m1","type":"message","role":"assistant","content":[]})
        mtext=E("content_block_start",index=0,content_block={"type":"text","text":""})+E("content_block_delta",index=0,delta={"type":"text_delta","text":"NONE"})+E("content_block_stop",index=0)
        mend=E("message_delta",delta={"stop_reason":"end_turn"})+E("message_stop")
        m=mstart+b":\n\n"+mtext+mend
        rid={"id":"r1","status":"in_progress"}
        r0=E("response.created",response=rid)+E("response.in_progress",response=rid)
        part={"type":"output_text","text":"NONE"}
        item={"type":"message","id":"o1","status":"completed","content":[part]}
        def R(k,**kw): return E(k,output_index=0,content_index=0,item_id="o1",**kw)
        r1=E("response.output_item.added",output_index=0,item={"type":"message","id":"o1","status":"in_progress"})+R("response.content_part.added",part={"type":"output_text","text":""})+R("response.output_text.delta",delta="NONE")+R("response.output_text.done",text="NONE")+R("response.content_part.done",part=part)+E("response.output_item.done",output_index=0,item=item)
        r2=E("response.completed",response={"id":"r1","status":"completed","output":[item]})
        thinking=E("content_block_start",index=0,content_block={"type":"thinking","thinking":""})+E("content_block_delta",index=0,delta={"type":"thinking_delta","thinking":"internal"})+E("content_block_delta",index=0,delta={"type":"signature_delta","signature":""})+E("content_block_stop",index=0)
        mt1=mtext.replace(b'"index": 0',b'"index": 1')
        reasoning_item={"id":"think","type":"reasoning","status":"completed"}
        reasoning=E("response.output_item.added",output_index=0,item={**reasoning_item,"status":"in_progress"})+E("response.reasoning_text.delta",output_index=0,content_index=0,item_id="think",delta="internal")+E("response.output_item.done",output_index=0,item=reasoning_item)
        rtext1=r1.replace(b'"output_index": 0',b'"output_index": 1')
        rdone2=E("response.completed",response={"id":"r1","status":"completed","output":[reasoning_item,item]})
        cases=[("messages",mstart+thinking+mt1+mend,True,0),("responses",r0+reasoning+rtext1+rdone2,True,0),("messages",E("message_start")+mtext+mend,False,0),("messages",mstart+mtext+mtext+mend,False,0),("messages",mstart+thinking.replace(b'"signature": ""',b'"signature": 1')+mt1+mend,False,0),("responses",E("response.created",response=rid)+E("response.in_progress",response={"id":"wrong","status":"in_progress"})+r1+r2,False,0),("responses",r0+r1+r1+r2,False,0),("responses",r0+r1.replace(b'"item_id": "o1"',b'"item_id": "bad"')+r2,False,0),("responses",r0+r1.replace(b'"delta": "NONE"',b'"delta": 123')+r2,False,0),("responses",r0+r1+r2.replace(b'"id": "r1"',b'"id": "bad"'),False,0),("responses",r0+r1+r2.replace(b'"text": "NONE"',b'"text": "wrong"'),False,0),("responses",r0+reasoning+E("response.completed",response={"id":"r1","status":"completed","output":[reasoning_item]}),False,0),("messages",m,True,0),("responses",r0+r1+r2,True,0),("messages",mstart+mtext,False,0),("messages",mstart+mend,False,0),("messages",m+E("error"),False,0),("messages",m+E("message_stop"),False,0),("messages",m+E("response.completed",response={"status":"completed"}),False,0),("messages",m+b'data:{"type":"error"}\n\n',False,0),("messages",m+b'data:',False,0),("messages",m[:-1],False,0),("messages",mstart+b'event: content_block_start\ndata: {"type":"content_block_start"}\ndata: {"type":"content_block_start"}\n\n'+mtext+mend,False,0),("messages",mstart+E("unknown")+mtext+mend,False,0),("messages",mstart+b'event: content_block_start\ndata: '+b'x'*(1024*1024)+b'\n\n',False,0),("responses",r0+r1+E("response.completed",response={"status":"incomplete"}),False,0),("responses",r0+r1+r2+b'data: [DONE]\n\n',False,0),("messages",m,False,100),("messages",mstart+E("content_block_start",index=0,content_block={"type":"text","text":""})+E("content_block_delta",index=0,delta={"type":"text_delta","text":" "})+E("content_block_stop",index=0)+mend,False,0)]
        for protocol,body,expected,extra in cases:
         class U(http.server.BaseHTTPRequestHandler):
          def do_POST(self):
           self.rfile.read(int(self.headers["Content-Length"]))
           self.send_response(200);self.send_header("Content-Type","text/event-stream")
           self.send_header("Content-Length",str(len(body)+extra));self.end_headers();self.wfile.write(body)
          def log_message(self,*a):pass
         with http.server.ThreadingHTTPServer(("127.0.0.1",0),U) as u:
          t=threading.Thread(target=u.serve_forever,daemon=True);t.start()
          try:
           with native_skill.relay(u.server_port,protocol,marker,"negative") as p:
            q=urllib.request.Request(f"http://127.0.0.1:{p.server_port}/v1/{protocol}",b'{"stream":true}')
            with urllib.request.urlopen(q,timeout=3) as response:
             got=response.read()
            if expected: assert got==body
            try:p.verify();actual=True
            except ValueError:actual=False
            assert actual==expected,(protocol,body,actual)
          finally:u.shutdown();t.join()
        for bad in ({},None,False,"",0):
         try:native_skill.validate_request({"stream":True,"tools":bad},"messages",marker,"negative")
         except ValueError:pass
         else:raise AssertionError(bad)

        # Real second POST contains headers but no body. It must be rejected
        # immediately, not remain invisible while waiting for its body.
        class Blocked(http.server.BaseHTTPRequestHandler):
         def do_POST(self):
          self.rfile.read(int(self.headers["Content-Length"]))
          self.send_response(200);self.send_header("Content-Type","text/event-stream");self.end_headers();self.wfile.write(m)
         def log_message(self,*a):pass
        with http.server.ThreadingHTTPServer(("127.0.0.1",0),Blocked) as u:
         t=threading.Thread(target=u.serve_forever,daemon=True);t.start()
         try:
          with native_skill.relay(u.server_port,"messages",marker,"negative") as p:
           q=urllib.request.Request(f"http://127.0.0.1:{p.server_port}/v1/messages",b'{"stream":true}')
           with urllib.request.urlopen(q,timeout=3) as response: assert response.read()==m
           with socket.create_connection(("127.0.0.1",p.server_port),timeout=3) as second:
            second.sendall(b"POST /v1/messages HTTP/1.0\r\nContent-Length: 10000\r\n\r\n")
            assert second.recv(1)==b""
           out=io.StringIO()
           with contextlib.redirect_stdout(out):
            with self.assertRaises(ValueError): p.verify()
           receipt=json.loads(out.getvalue())
           self.assertEqual(receipt["attempts"],2)
           self.assertEqual(receipt["active"],0)
           self.assertEqual(receipt["rejected_requests"],1)
         finally: u.shutdown();t.join()


    def test_native_skill_redacted_stop_diagnostic(self):
        import contextlib
        import http.server
        import io
        import threading
        import urllib.request

        marker = "BOARDROOM_" + "0" * 24
        def event(kind, **fields):
            return ("event: " + kind + "\n" + "data: " +
                    json.dumps({"type": kind, **fields}) + "\n\n").encode()
        prefix = b"".join((
            event("message_start", message={"id": "m1", "type": "message", "role": "assistant", "content": []}),
            event("content_block_start", index=0, content_block={"type": "text", "text": ""}),
            event("content_block_delta", index=0, delta={"type": "text_delta", "text": "SYNTHETIC_TEXT_NOT_LOGGED"}),
            event("content_block_stop", index=0),
        ))
        for reason, expected, complete in (("max_tokens", "max_tokens", False),
                                            ("SYNTHETIC_REASON_NOT_LOGGED", "other", False),
                                            ("end_turn", "end_turn", True)):
            with self.subTest(reason=expected):
                body = prefix + event("message_delta", delta={"stop_reason": reason}, usage={"output_tokens": 96}) + event("message_stop")

                class Upstream(http.server.BaseHTTPRequestHandler):
                    def do_POST(self):
                        self.rfile.read(int(self.headers["Content-Length"]))
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)

                    def log_message(self, *_args):
                        pass

                with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as upstream:
                    thread = threading.Thread(target=upstream.serve_forever, daemon=True)
                    thread.start()
                    try:
                        with native_skill.relay(upstream.server_port, "messages", marker, "negative") as proxy:
                            req = urllib.request.Request(f"http://127.0.0.1:{proxy.server_port}/v1/messages",
                                                        b'{"stream":true,"max_tokens":96}')
                            with urllib.request.urlopen(req, timeout=3) as response:
                                observed = response.read()
                            out = io.StringIO()
                            with contextlib.redirect_stdout(out):
                                if complete:
                                    proxy.verify()
                                else:
                                    with self.assertRaises(ValueError):
                                        proxy.verify()
                            printed = out.getvalue()
                            receipt = json.loads(printed)
                            self.assertEqual(receipt["complete"], complete)
                            self.assertEqual(receipt["message_stop_reason"], expected)
                            self.assertEqual(receipt["provider_output_tokens"], 96)
                            self.assertEqual(receipt["last_event"], "message_stop" if complete else "message_delta")
                            self.assertEqual(receipt["failure_reason"], None if complete else "invalid stop reason")
                            self.assertEqual(receipt["attempts"], 1)
                            self.assertNotIn("SYNTHETIC_TEXT_NOT_LOGGED", printed)
                            self.assertNotIn("SYNTHETIC_REASON_NOT_LOGGED", printed)
                            if complete:
                                self.assertEqual(observed, body)
                    finally:
                        upstream.shutdown()
                        thread.join()

        self.assertEqual(native_skill.receipt_failure_reason(ValueError("SYNTHETIC_ERROR_NOT_LOGGED")),
                         "malformed SSE payload")


    def test_behavior_registry_and_safety(self):
        ident = behavior_skill.FIXTURE_ID
        spec = behavior_skill.fixture(ident)
        self.assertEqual(behavior_skill.hosts(ident), ("claude-code",))
        self.assertEqual(spec["commit"], "8619333482b4fa25aad6a261f373b94b986922b4")
        self.assertEqual(len(spec["files"]), 5)
        self.assertTrue(all(len(digest) == 64 for digest in spec["files"].values()))
        for bad in ("../worker-review", "main", "unknown"):
            with self.assertRaises(ValueError):
                behavior_skill.fixture(bad)
        with self.assertRaises(ValueError):
            behavior_skill.check_resource(spec, "../SKILL.md", b"bad")
        with self.assertRaises(ValueError):
            behavior_skill.check_resource(spec, "SKILL.md", b"wrong")
        self.assertNotIn("INCONCLUSIVE", behavior_skill.prompt(ident))
        self.assertNotIn("FAIL", behavior_skill.prompt(ident))
        self.assertTrue(behavior_skill.prompt(ident).startswith("/worker-review "))
        body = "exact native changed skill body"
        valid = {"stream": True, "messages": [{"role": "user", "content": [{"type": "text", "text": body}]}]}
        self.assertTrue(behavior_skill.validate_request(valid, "messages", body))
        for actual in (
            {"stream": True, "system": body, "messages": [{"role": "user", "content": "prompt"}]},
            {"stream": True, "system": [{"type": "text", "text": body}], "messages": [{"role": "user", "content": "prompt"}]},
            {"stream": True, "messages": [{"role": "assistant", "content": body}]},
        ):
            self.assertTrue(behavior_skill.validate_request(actual, "messages", body))
        for invalid in ({"stream": True, "metadata": body},
                        {"stream": True, "messages": ["no body"]},
                        {"stream": True, "messages": [{"role": "user", "content": "prompt", "metadata": body}]},
                        {"stream": True, "messages": [{"role": "user", "content": [{"type": "image", "source": {"text": body}}]}]},
                        {"stream": True, "messages": [{"role": "user", "content": [{"type": "image", "text": body}]}]},
                        {"stream": True, "messages": [{"role": "user", "content": [{"type": "text", "text": "prompt", "metadata": body}]}]},
                        {"stream": True, "messages": [{"role": "user", "content": [{"type": "text", "text": {"nested": body}}]}]},
                        {"stream": True, "messages": [{"content": body}]},
                        {"stream": True, "messages": [{"role": "system", "content": body}]},
                        {"stream": True, "system": body, "messages": [{"role": None, "content": "prompt"}]},
                        {"stream": True, "system": [{"type": "image", "text": body}], "messages": [{"role": "user", "content": "prompt"}]},
                        {**valid, "tools": [{"name": "Read"}]},
                        {**valid, "tools": None},
                        {**valid, "stream": False}):
            with self.assertRaises(ValueError):
                behavior_skill.validate_request(invalid, "messages", body)
        with self.assertRaises(ValueError):
            behavior_skill.validate_request(valid, "responses", body)
        with self.assertRaises(ValueError):
            with native_skill.relay(1, "messages", None, "behavior"):
                self.fail("behavior without body")

    def test_behavior_native_trailing_system_only(self):
        body = "exact native body"
        user = {"role": "user", "content": [{"type": "text", "text": "prompt"},
                                            {"type": "text", "text": body}]}
        tail = {"role": "system", "content": [{"type": "text", "text": "native trailing metadata"}]}
        actual = {"stream": True, "tools": [], "system": [{"type": "text", "text": "sys"}],
                  "messages": [user, tail]}
        self.assertTrue(behavior_skill.validate_request(actual, "messages", body))
        shape = behavior_skill.request_shape(actual)
        self.assertEqual(shape["roles"]["user"], 1)
        self.assertEqual(shape["roles"]["system"], 1)
        self.assertEqual(shape["tools"], "empty_list")
        for messages in (
            [{"role": "user", "content": "prompt"}, {"role": "system", "content": [{"type": "text", "text": body}]}],
            [tail, user], [user, tail, tail], [user, {"role": "system", "content": "text"}],
            [user, {"role": "system", "content": [{"type": "image", "text": "x"}]}],
            [user, {"role": "system", "content": [{"type": "text", "text": "x", "metadata": body}]}],
            [user, {**tail, "metadata": body}],
            [user, {"role": "system", "content": [{"type": "text", "text": ""}]}],
            [user, {"role": "developer", "content": [{"type": "text", "text": "x"}]}],
        ):
            with self.assertRaises(ValueError):
                behavior_skill.validate_request({**actual, "messages": messages}, "messages", body)
        with self.assertRaises(ValueError):
            behavior_skill.validate_request({**actual, "system": body,
                "messages": [{"role": "user", "content": "prompt"}, tail]}, "messages", body)
        redacted = behavior_skill.request_shape({"messages": [{"role": "PRIVATE_TEST_ROLE", "content": "PRIVATE_TEST_CONTENT"}]})
        self.assertEqual(redacted["roles"]["other"], 1)
        self.assertNotIn("PRIVATE_TEST", json.dumps(redacted))

    def test_behavior_native_trailing_system_cache_control(self):
        body = "exact native body"
        user = {"role": "user", "content": [{"type": "text", "text": "prompt"},
                                            {"type": "text", "text": body}]}
        block = {"type": "text", "text": "native trailing metadata", "cache_control": {"type": "ephemeral"}}
        tail = {"role": "system", "content": [block]}
        actual = {"stream": True, "tools": [], "system": [{"type": "text", "text": "sys"}],
                  "messages": [user, tail]}
        self.assertTrue(behavior_skill.validate_request(actual, "messages", body))
        for cache in (None, False, "", [], {}, {"type": "persistent"}, {"type": False},
                      {"type": "ephemeral", "ttl": "5m"}, {"type": "ephemeral", "scope": "global"},
                      {"type": "ephemeral", "metadata": body}, {"metadata": body}):
            with self.subTest(cache=cache), self.assertRaisesRegex(ValueError, "invalid behavior request"):
                behavior_skill.validate_request({**actual, "messages": [user, {**tail,
                    "content": [{**block, "cache_control": cache}]}]}, "messages", body)
        with self.assertRaisesRegex(ValueError, "invalid behavior request"):
            behavior_skill.validate_request({**actual, "messages": [user, {**tail,
                "content": [{**block, "metadata": body}]}]}, "messages", body)
        with self.assertRaisesRegex(ValueError, "native behavior body missing"):
            behavior_skill.validate_request({**actual, "messages": [{"role": "user", "content": "prompt"},
                {**tail, "content": [{**block, "text": body}]}]}, "messages", body)
        with self.assertRaisesRegex(ValueError, "native behavior body missing"):
            behavior_skill.validate_request({**actual, "system": body,
                "messages": [{"role": "user", "content": "prompt"}, tail]}, "messages", body)

    def test_behavior_semantic_and_receipt(self):
        ident = behavior_skill.FIXTURE_ID
        expected = behavior_skill.fixture(ident)["expected"]
        cases = [(expected, True, True), (" " + expected + "\n", True, False),
                 ("\x60\x60\x60\n" + expected + "\n\x60\x60\x60", True, False),
                 ("R-A17|INCONCLUSIVE\nR-B29|FAIL", False, False),
                 ("R-A17|FAIL", False, False), ("PASS", False, False)]
        for text, semantic, strict in cases:
            assessment = behavior_skill.assess(text, ident)
            self.assertEqual((assessment["semantic"], assessment["strict_exact"]), (semantic, strict))
            value = {"adapter": "claude-code", "fixture": ident, "infrastructure_pass": True,
                     "completed_turns": 1, "output_tokens": 7, "tool_items": 0, **assessment}
            result = subprocess.CompletedProcess([], 0 if strict else 3, json.dumps(value))
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(run.behavior_receipt(result, "claude-code", ident), strict)
                bad = {**value, "tool_items": 1}
                with self.assertRaises(ValueError):
                    run.behavior_receipt(subprocess.CompletedProcess([], result.returncode, json.dumps(bad)), "claude-code", ident)


    def test_behavior_relay_native_provenance(self):
        import http.server
        import threading
        import urllib.request
        import http.client

        body = "exact held body"
        def event(kind, **kw):
            return ("event: " + kind + "\n" + "data: " + json.dumps({"type": kind, **kw}) + "\n\n").encode()
        stream = b"".join((
            event("message_start", message={"id": "m", "type": "message", "role": "assistant", "content": []}),
            event("content_block_start", index=0, content_block={"type": "text", "text": ""}),
            event("content_block_delta", index=0, delta={"type": "text_delta", "text": "answer"}),
            event("content_block_stop", index=0),
            event("message_delta", delta={"stop_reason": "end_turn"}),
            event("message_stop"),
        ))
        for payload, expected in (
            ({"stream": True, "messages": [{"role": "user", "content": body}]}, True),
            ({"stream": True, "tools": [], "messages": [
                {"role": "user", "content": [{"type": "text", "text": body}]},
                {"role": "system", "content": [{"type": "text", "text": "native metadata"}]},
            ]}, True),
            ({"stream": True, "tools": [], "system": [{"type": "text", "text": "sys"}],
              "messages": [
                {"role": "user", "content": [{"type": "text", "text": "prompt"}, {"type": "text", "text": body}]},
                {"role": "system", "content": [{"type": "text", "text": "native metadata",
                                                "cache_control": {"type": "ephemeral"}}]},
            ]}, True),
            ({"stream": True, "tools": [], "messages": [
                {"role": "user", "content": "missing"},
                {"role": "system", "content": [{"type": "text", "text": body,
                                                "cache_control": {"type": "ephemeral"}}]},
            ]}, False),
            ({"stream": True, "tools": [], "messages": [
                {"role": "user", "content": body},
                {"role": "system", "content": [{"type": "text", "text": "native metadata",
                                                "cache_control": {"type": "ephemeral", "ttl": "5m"}}]},
            ]}, False),
            ({"stream": True, "messages": [{"role": "user", "content": "missing"}]}, False),
            ({"stream": True, "messages": [{"role": "user", "content": "missing", "metadata": body}]}, False),
            ({"stream": True, "messages": [{"role": "user", "content": [{"type": "image", "source": {"text": body}}]}]}, False),
            ({"stream": True, "messages": [{"role": "user", "content": body}], "tools": [{"name": "Read"}]}, False),
        ):
            calls = []
            class Upstream(http.server.BaseHTTPRequestHandler):
                def do_POST(self):
                    calls.append(self.rfile.read(int(self.headers["Content-Length"])))
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    self.wfile.write(stream)

                def log_message(self, *_args):
                    pass

            with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as upstream:
                thread = threading.Thread(target=upstream.serve_forever, daemon=True)
                thread.start()
                try:
                    with native_skill.relay(upstream.server_port, "messages", None, "behavior", behavior_body=body) as proxy:
                        raw = json.dumps(payload).encode()
                        request = urllib.request.Request(f"http://127.0.0.1:{proxy.server_port}/v1/messages", raw)
                        if expected:
                            with urllib.request.urlopen(request, timeout=3) as response:
                                self.assertEqual(response.read(), stream)
                        else:
                            with self.assertRaises((OSError, http.client.HTTPException)):
                                urllib.request.urlopen(request, timeout=3)
                        # First rejected request reason must survive a real retry.
                        if not expected:
                            with self.assertRaises((OSError, http.client.HTTPException)):
                                urllib.request.urlopen(request, timeout=3)
                        out = io.StringIO()
                        with contextlib.redirect_stdout(out):
                            if expected:
                                proxy.verify()
                            else:
                                with self.assertRaises(ValueError):
                                    proxy.verify()
                        receipt = json.loads(out.getvalue())
                        self.assertEqual(receipt["attempts"], 1 if expected else 2)
                        if expected:
                            self.assertTrue(receipt["native_body_in_input"])
                            self.assertTrue(receipt["complete"])
                            self.assertEqual(calls, [raw])
                        else:
                            self.assertEqual(calls, [])
                            self.assertEqual(receipt["rejected_requests"], 2)
                            self.assertEqual(receipt["behavior_retry_rejections"], 1)
                            if payload["messages"][-1]["role"] == "system" and payload["messages"][-1]["content"][0].get("cache_control", {}).get("ttl"):
                                self.assertEqual(receipt["behavior_rejection"], "invalid behavior request")
                            else:
                                self.assertIn(receipt["behavior_rejection"], ("native behavior body missing", "behavior tool declaration"))
                            self.assertIsNotNone(receipt["behavior_request_shape"])
                finally:
                    upstream.shutdown()
                    thread.join()


if __name__ == "__main__":
    unittest.main()
