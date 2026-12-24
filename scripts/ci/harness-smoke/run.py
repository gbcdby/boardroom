"""Run a registered CLI against one real, loopback-only model endpoint."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import native_skill
import behavior_skill
import socket
import subprocess as sp
import sys
import tempfile
import time
from urllib.request import Request, ProxyHandler, build_opener

ROOT = Path(__file__).resolve().parent
REGISTRY = ROOT / "registry.json"
MARKER = "BOARDROOM_HARNESS_OK"
MODEL = "qwen-local"
GENERATION = re.compile(r"\|[ \t]+eval time")
ASSETS = {
    "llama.tgz": (
        "https://github.com/ggml-org/llama.cpp/releases/download/b13415/llama-b13415-bin-ubuntu-x64.tar.gz",
        "7b99838f8f130669428a311c6226826b01071dcaed479325f1b1d1db8d3061c3",
    ),
    "model.gguf": (
        "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/"
        "9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf",
        "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
    ),
}
OPENER = build_opener(ProxyHandler({}))


class ContractError(ValueError):
    pass


def registry(path=REGISTRY, adapters=ROOT / "adapters", *, skill_only=False):
    record = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(record, dict) or set(record) != {"schema", "harnesses"} or type(record["schema"]) is not int or record["schema"] != 1:
        raise ContractError("unsupported registry schema")
    rows = record["harnesses"]
    if not isinstance(rows, list) or not 1 <= len(rows) <= 12:
        raise ContractError("registry must contain 1 to 12 harnesses")
    ids = {}
    skill_ids = {}
    for row in rows:
        if not isinstance(row, dict) or not {"id", "protocol"} <= set(row) <= {"id", "protocol", "native_skill"}:
            raise ContractError("invalid harness fields")
        ident, protocol = row["id"], row["protocol"]
        if not isinstance(ident, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", ident) or ident in ids:
            raise ContractError("invalid or duplicate harness id")
        if protocol not in ("messages", "responses"):
            raise ContractError("unsupported harness protocol")
        adapter = adapters / (ident + ".sh")
        if adapter.is_symlink() or not adapter.is_file():
            raise ContractError("harness adapter missing or not a regular file")
        if "native_skill" in row and type(row["native_skill"]) is not bool:
            raise ContractError("native_skill must be boolean")
        ids[ident] = protocol
        if row.get("native_skill") is True:
            skill_ids[ident] = protocol
    if set(p.name for p in adapters.glob("*.sh")) != {ident + ".sh" for ident in ids}:
        raise ContractError("adapter exists without registry entry")
    return skill_ids if skill_only else ids


def extract_events(lines):
    for line in lines:
        if line.startswith(b"data: "):
            payload = line[6:].strip()
            if payload != b"[DONE]":
                event = json.loads(payload)
                if not isinstance(event, dict):
                    raise ContractError("provider event must be an object")
                yield event


def real_stream(events, protocol):
    if protocol == "responses":
        done = any(e.get("type") == "response.completed" and (e.get("response") or {}).get("status") == "completed" for e in events)
        text = any(e.get("type") == "response.output_text.delta" and isinstance(e.get("delta"), str) and e["delta"].strip() for e in events)
        errors = {"error", "response.failed", "response.incomplete"}
    elif protocol == "messages":
        done = any(e.get("type") == "message_stop" for e in events)
        text = any(e.get("type") == "content_block_delta" and isinstance(e.get("delta"), dict)
                   and e["delta"].get("type") == "text_delta"
                   and isinstance(e["delta"].get("text"), str) and e["delta"]["text"].strip() for e in events)
        errors = {"error"}
    else:
        return False
    return done and text and not any(e.get("type") in errors for e in events)


def control(port, protocol):
    prompt = "Reply with only BOARDROOM_PROVIDER_OK."
    if protocol == "responses":
        payload = {"model": MODEL, "input": prompt, "stream": True, "store": False, "max_output_tokens": 32}
    else:
        payload = {"model": MODEL, "messages": [{"role": "user", "content": prompt}],
                   "stream": True, "max_tokens": 32}
    req = Request(f"http://127.0.0.1:{port}/v1/{protocol}",
                  data=json.dumps(payload).encode(), headers={"Content-Type": "application/json",
                                                             "anthropic-version": "2023-06-01"})
    with OPENER.open(req, timeout=50) as resp:
        if resp.status != 200 or resp.headers.get_content_type() != "text/event-stream":
            raise ContractError("local control did not return SSE")
        if not real_stream(list(extract_events(resp)), protocol):
            raise ContractError("local control did not complete with generated text")


def fetch_assets(directory, assets=ASSETS):
    for name, (url, digest) in assets.items():
        path = directory / name
        sp.run(["curl", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "20",
                "--max-time", "180", "-o", str(path), url], check=True, timeout=190)
        with path.open("rb") as handle:
            sha = hashlib.sha256()
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                sha.update(chunk)
        if sha.hexdigest() != digest:
            raise ContractError("pinned model/server archive hash mismatch")
    sp.run(["tar", "-xzf", str(directory / "llama.tgz"), "-C", str(directory)], check=True, timeout=30)
    print("PINNED_LOCAL_MODEL_PASS", flush=True)


def generation_count(log):
    return len(GENERATION.findall(log.read_text(encoding="utf-8", errors="replace")))


def verify_count(log, expected):
    deadline = time.monotonic() + 3
    while generation_count(log) < expected and time.monotonic() < deadline:
        time.sleep(0.05)
    if generation_count(log) != expected:
        raise ContractError("local model did not generate exactly once in this phase")


def skill_receipt(result, ident, marker, phase):
    """Admit only an explicitly validated CLI result; raw exit 3 is not enough."""
    # Both adapters emit a single structured receipt only after completing
    # native CLI validation. Claude also emits its fixed version preflight.
    raw = result.stdout
    if not isinstance(raw, str) or len(raw.encode()) > 8192:
        raise ContractError("invalid skill adapter receipt output")
    lines = raw.splitlines()
    if ident == "claude-code" and lines and lines[0] == "claude-code version=2.1.351 pin=verified":
        lines = lines[1:]
    if len(lines) != 1:
        raise ContractError("missing or ambiguous skill receipt")
    value = json.loads(lines[0])
    required = {"adapter", "phase", "infrastructure_pass", "completed_turns", "output_tokens",
                "tool_items", "semantic", "strict_exact", "marker_present", "observed_exact_payload",
                "output_sha256"}
    extra = {"status", "cli_exit"} if ident == "codex" else set()
    if (not isinstance(value, dict) or set(value) != required | extra
            or value["adapter"] != ident or value["phase"] != phase
            or value["infrastructure_pass"] is not True
            or type(value["completed_turns"]) is not int or value["completed_turns"] != 1
            or type(value["output_tokens"]) is not int or value["output_tokens"] <= 0
            or type(value["tool_items"]) is not int or value["tool_items"] != 0
            or any(type(value[x]) is not bool for x in ("semantic", "strict_exact", "marker_present"))
            or not isinstance(value["output_sha256"], str)
            or not re.fullmatch(r"[0-9a-f]{64}", value["output_sha256"])):
        raise ContractError("invalid skill receipt schema or safety")
    expected = marker if phase == "positive" else "NONE"
    strict = value["strict_exact"]
    if (result.returncode != (0 if strict else 3)
            or (ident == "codex" and (type(value["cli_exit"]) is not int or value["cli_exit"] != 0
                 or value["status"] != ("pass" if strict else "fail")))
            or value["observed_exact_payload"] != (expected if value["semantic"] else None)
            or strict != (value["output_sha256"] == hashlib.sha256(expected.encode()).hexdigest())
            or (strict and not value["semantic"])
            or (value["semantic"] and value["marker_present"] != (phase == "positive"))
            or (phase == "negative" and value["marker_present"])):
        raise ContractError("inconsistent skill receipt or negative marker leak")
    # Emit only the validated schema. Never replay untrusted adapter stdout.
    print(json.dumps({key: value[key] for key in sorted(required | extra)}, sort_keys=True), flush=True)
    return strict


def qualify_skill_phases(execute):
    # An exact-output mismatch is not a safety failure. The caller must raise
    # on any unvalidated CLI, relay or generation result before returning bool.
    # There are at most two independent phases and never a retry.
    qualified = True
    for phase in ("negative", "positive"):
        try:
            exact = execute(phase)
            if type(exact) is not bool:
                raise ContractError("invalid skill phase result")
        except (OSError, ValueError, sp.SubprocessError):
            print(f"HARNESS_NATIVE_SKILL_PHASE phase={phase} infrastructure=FAIL strict_exact=NOT_RUN", flush=True)
            if phase == "negative":
                print("HARNESS_NATIVE_SKILL_PHASE phase=positive infrastructure=NOT_RUN strict_exact=NOT_RUN", flush=True)
            raise
        qualified = qualified and exact
        print(f"HARNESS_NATIVE_SKILL_PHASE phase={phase} infrastructure=PASS strict_exact={'PASS' if exact else 'FAIL'}",
              flush=True)
    return qualified


def behavior_receipt(result, ident, fixture_id):
    if not isinstance(result.stdout, str) or len(result.stdout.encode()) > 8192:
        raise ContractError("invalid behavior adapter receipt output")
    lines = result.stdout.splitlines()
    # Adapter preflight banner is deterministic and already separately pinned.
    if lines and lines[0] == "claude-code version=2.1.351 pin=verified":
        lines = lines[1:]
    if len(lines) != 1 or len(lines[0]) > 4096:
        raise ContractError("invalid behavior receipt framing")
    value = json.loads(lines[0])
    required = {"adapter", "fixture", "infrastructure_pass", "completed_turns", "output_tokens",
                "tool_items", "semantic", "strict_exact", "observed_exact_payload", "output_sha256"}
    if (not isinstance(value, dict) or set(value) != required or value["adapter"] != ident
            or value["fixture"] != fixture_id or value["infrastructure_pass"] is not True
            or type(value["completed_turns"]) is not int or value["completed_turns"] != 1
            or type(value["output_tokens"]) is not int or value["output_tokens"] <= 0
            or type(value["tool_items"]) is not int or value["tool_items"] != 0
            or any(type(value[x]) is not bool for x in ("semantic", "strict_exact"))
            or not isinstance(value["output_sha256"], str)
            or not re.fullmatch(r"[0-9a-f]{64}", value["output_sha256"])):
        raise ContractError("invalid behavior receipt schema")
    expected = behavior_skill.fixture(fixture_id)["expected"]
    strict = value["strict_exact"]
    if (result.returncode != (0 if strict else 3)
            or value["observed_exact_payload"] != (expected if value["semantic"] else None)
            or strict != (value["output_sha256"] == hashlib.sha256(expected.encode()).hexdigest())
            or (strict and not value["semantic"])):
        raise ContractError("inconsistent behavior receipt")
    print(json.dumps({key: value[key] for key in sorted(required)}, sort_keys=True), flush=True)
    print(f"HARNESS_BEHAVIOR_RESULT fixture={fixture_id} native_load=PASS inference=PASS semantic={'PASS' if value['semantic'] else 'FAIL'} strict_exact={'PASS' if strict else 'FAIL'}", flush=True)
    return strict


def run_harness(ident, protocol, *, skill=False, behavior=None):
    phase = "workspace"
    try:
        if behavior is not None and (skill or protocol != "messages" or ident not in behavior_skill.hosts(behavior)):
            raise ContractError("unregistered behavior host/fixture")
        parent = os.environ.get("RUNNER_TEMP")
        with tempfile.TemporaryDirectory(prefix="boardroom-harness-", dir=parent) as scratch:
            directory = Path(scratch)
            for name in ("home", "config", "work", "assets"):
                (directory / name).mkdir(mode=0o700)
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": str(directory / "home"),
                   "HARNESS_DIR": scratch, "HARNESS_PORT": str(port), "HARNESS_MODEL": MODEL,
                   "HARNESS_MARKER": MARKER}
            adapter = ROOT / "adapters" / (ident + ".sh")

            def invoke(action, timeout):
                # Transport settings are used only while downloading pinned packages.
                # No proxy, API key or CI token reaches preflight or inference.
                install_proxy = {
                    name: os.environ[name] for name in ("HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy")
                    if action == "install" and name in os.environ
                }
                return sp.run(["bash", str(adapter), action], cwd=directory / "work",
                              env={**env, **install_proxy}, timeout=timeout,
                              stdout=sp.PIPE if action.startswith("skill-") or action == "behavior" else None,
                              text=action.startswith("skill-") or action == "behavior")

            for action, timeout in (("install", 190), ("preflight", 45)):
                phase = action
                invoke(action, timeout).check_returncode()
            print("HARNESS_PREFLIGHT_PASS", flush=True)
            body = None
            if behavior is not None:
                phase = "behavior_resources"
                env["HARNESS_FIXTURE"] = behavior
                body = behavior_skill.prepare(directory / "behavior-work", behavior)
            phase = "pinned_assets"
            assets = directory / "assets"
            fetch_assets(assets, native_skill.ASSETS if skill or behavior is not None else ASSETS)
            binary = assets / ("llama-b13599" if skill or behavior is not None else "llama-b13415") / "llama-server"
            model_log = directory / "model.log"
            with model_log.open("wb") as out:
                server = sp.Popen(
                    [str(binary), "--host", "127.0.0.1", "--port", str(port),
                     "-m", str(assets / "model.gguf"), "--alias", MODEL, "-t", "2", "-c", "16384"],
                    env={"PATH": "/usr/bin:/bin", "HOME": env["HOME"], "LD_LIBRARY_PATH": str(binary.parent)},
                    cwd=directory / "work", stdout=out, stderr=sp.STDOUT,
                )
                try:
                    phase = "local_provider_start"
                    for _ in range(60):
                        if server.poll() is not None:
                            raise ContractError("pinned server exited before health check")
                        try:
                            with OPENER.open(f"http://127.0.0.1:{port}/health", timeout=1) as health:
                                if health.status == 200:
                                    break
                        except OSError:
                            time.sleep(0.5)
                    else:
                        raise ContractError("local provider health check timed out")
                    phase = "control_stream"
                    control(port, protocol)
                    verify_count(model_log, 1)
                    print(f"LOCAL_PROVIDER_PASS protocol={protocol}", flush=True)
                    if behavior is not None:
                        phase = "behavior"
                        with native_skill.relay(port, protocol, None, "behavior", behavior_body=body) as proxy:
                            env["HARNESS_PORT"] = str(proxy.server_port)
                            try:
                                result = invoke("behavior", 220)
                                verify_count(model_log, 2)
                            except BaseException:
                                try:
                                    proxy.verify()
                                except ValueError:
                                    pass
                                raise
                            proxy.verify()
                            if not behavior_receipt(result, ident, behavior):
                                raise ContractError("strict behavior output mismatch")
                        print(f"HARNESS_BEHAVIOR_PASS id={ident} fixture={behavior} scope=held-rubric-only", flush=True)
                        return 0
                    if skill:
                        marker = "BOARDROOM_" + secrets.token_hex(12).upper()
                        def execute(skill_phase):
                            nonlocal phase
                            i = 2 if skill_phase == "negative" else 3
                            phase = "skill_" + skill_phase
                            env["HARNESS_MARKER"] = marker
                            with native_skill.relay(port, protocol, marker, skill_phase) as proxy:
                                env["HARNESS_PORT"] = str(proxy.server_port)
                                try:
                                    result = invoke("skill-" + skill_phase, 220)
                                    verify_count(model_log, i)
                                except BaseException:
                                    # Emit sanitized receipt even when the adapter or generation count fails.
                                    # Keep the original failure rather than replacing it with diagnostics.
                                    try:
                                        proxy.verify()
                                    except ValueError:
                                        pass
                                    raise
                                proxy.verify()
                                # Only after provider completion/provenance and generation count
                                # pass may the schema-validated CLI receipt be published.
                                return skill_receipt(result, ident, marker, skill_phase)
                        if not qualify_skill_phases(execute):
                            phase = "skill_qualification"
                            raise ContractError("one or more strict skill outputs mismatched")
                        print(f"HARNESS_NATIVE_SKILL_PASS id={ident} scope=synthetic-text-only", flush=True)
                        return 0
                    phase = "harness_turn"
                    result = invoke("run", 220)
                    try:
                        verify_count(model_log, 2)
                        print("HARNESS_LOCAL_GENERATION_COUNT=1", flush=True)
                    finally:
                        result.check_returncode()
                    print(f"HARNESS_SMOKE_PASS id={ident}", flush=True)
                finally:
                    if server.poll() is None:
                        server.terminate()
                        try:
                            server.wait(timeout=5)
                        except sp.TimeoutExpired:
                            server.kill()
                            server.wait()
        return 0
    except (ContractError, OSError, ValueError, sp.SubprocessError) as error:
        print(f"HARNESS_SMOKE_FAIL id={ident} stage={phase} class={type(error).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    try:
        enabled = registry()
        if sys.argv[1:] == ["matrix"]:
            print(json.dumps({"include": [{"id": ident} for ident in sorted(enabled)]}, separators=(",", ":")))
        elif sys.argv[1:] == ["skill-matrix"]:
            skills = registry(skill_only=True)
            if not skills:
                raise ContractError("no native skill capability")
            print(json.dumps({"include": [{"id": ident} for ident in sorted(skills)]}, separators=(",", ":")))
        elif len(sys.argv) == 3 and sys.argv[1] == "behavior-matrix":
            ident = sys.argv[2]
            skills = registry(skill_only=True)
            candidates = behavior_skill.hosts(ident)
            if not candidates or any(host not in skills for host in candidates):
                raise ContractError("unregistered behavior host")
            print(json.dumps({"include": [{"id": host} for host in candidates]}, separators=(",", ":")))
        elif len(sys.argv) == 4 and sys.argv[1] == "behavior" and sys.argv[2] in registry(skill_only=True):
            sys.exit(run_harness(sys.argv[2], enabled[sys.argv[2]], behavior=sys.argv[3]))
        elif len(sys.argv) == 3 and sys.argv[1] == "skill" and sys.argv[2] in registry(skill_only=True):
            sys.exit(run_harness(sys.argv[2], enabled[sys.argv[2]], skill=True))
        elif len(sys.argv) == 3 and sys.argv[1] == "run" and sys.argv[2] in enabled:
            sys.exit(run_harness(sys.argv[2], enabled[sys.argv[2]]))
        else:
            sys.exit("usage: run.py matrix | run <registered-id> | skill-matrix | skill <capable-id>")
    except (ValueError, OSError) as error:
        sys.exit(f"invalid Harness registry: {error}")
