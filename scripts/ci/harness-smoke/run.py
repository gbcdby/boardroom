"""Run a registered CLI against one real, loopback-only model endpoint."""
import hashlib
import json
import os
from pathlib import Path
import re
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


def registry(path=REGISTRY, adapters=ROOT / "adapters"):
    record = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(record, dict) or set(record) != {"schema", "harnesses"} or type(record["schema"]) is not int or record["schema"] != 1:
        raise ContractError("unsupported registry schema")
    rows = record["harnesses"]
    if not isinstance(rows, list) or not 1 <= len(rows) <= 12:
        raise ContractError("registry must contain 1 to 12 harnesses")
    ids = {}
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"id", "protocol"}:
            raise ContractError("each harness requires id and protocol only")
        ident, protocol = row["id"], row["protocol"]
        if not isinstance(ident, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", ident) or ident in ids:
            raise ContractError("invalid or duplicate harness id")
        if protocol not in ("messages", "responses"):
            raise ContractError("unsupported harness protocol")
        adapter = adapters / (ident + ".sh")
        if adapter.is_symlink() or not adapter.is_file():
            raise ContractError("harness adapter missing or not a regular file")
        ids[ident] = protocol
    if set(p.name for p in adapters.glob("*.sh")) != {ident + ".sh" for ident in ids}:
        raise ContractError("adapter exists without registry entry")
    return ids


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


def fetch_assets(directory):
    for name, (url, digest) in ASSETS.items():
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


def run_harness(ident, protocol):
    phase = "workspace"
    try:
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
                              env={**env, **install_proxy}, timeout=timeout)

            for action, timeout in (("install", 190), ("preflight", 45)):
                phase = action
                invoke(action, timeout).check_returncode()
            print("HARNESS_PREFLIGHT_PASS", flush=True)
            phase = "pinned_assets"
            assets = directory / "assets"
            fetch_assets(assets)
            binary = assets / "llama-b13415" / "llama-server"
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
        elif len(sys.argv) == 3 and sys.argv[1] == "run" and sys.argv[2] in enabled:
            sys.exit(run_harness(sys.argv[2], enabled[sys.argv[2]]))
        else:
            sys.exit("usage: run.py matrix | run <registered-id>")
    except (ValueError, OSError) as error:
        sys.exit(f"invalid Harness registry: {error}")
