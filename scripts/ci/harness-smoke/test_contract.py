"""Deterministic registry, provider and Codex receipt checks (no network)."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import run


class HarnessContracts(unittest.TestCase):
    def test_checked_in_registry(self):
        installed = run.registry()
        self.assertEqual(installed["claude-code"], "messages")
        self.assertEqual(installed["codex"], "responses")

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
        tool = {"type": "item.completed", "item": {"type": "command_execution"}}
        error = {"type": "item.completed", "item": {"type": "error", "message": "fallback model metadata not found"}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.jsonl"
            for events, status, should_pass in (
                ([thread, start, text, end], 0, True), ([thread, warning, start, text, end], 0, True),
                ([thread, text, end], 0, False),
                ([thread, {"type": "item.completed", "item": {**warning["item"], "type": "agent_message", "text": "outside"}}, start, end], 0, False), ([thread, start, start, text, end], 0, False),
                ([thread, start, end, text], 0, False), ([thread, start, text, {"type": "unknown"}, end], 0, False),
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


if __name__ == "__main__":
    unittest.main()
