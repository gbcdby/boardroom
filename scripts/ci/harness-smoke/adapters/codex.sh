#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ $# == 1 ]] || { echo 'usage: codex.sh install|preflight|run|skill-negative|skill-positive' >&2; exit 2; }
: "${HARNESS_DIR:?private absolute scratch directory required}"
[[ $HARNESS_DIR = /* && $HARNESS_DIR != / && -O $HARNESS_DIR && ! -L $HARNESS_DIR && $(stat -c %a -- "$HARNESS_DIR") == 700 ]] || exit 2
d="$HARNESS_DIR/codex"
cli="$d/pkg/package/vendor/x86_64-unknown-linux-musl/bin/codex"
integrity='4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA=='
isolated() {
  env -i PATH=/usr/bin:/bin HOME="${phase_home:-$d/home}" CODEX_HOME="${phase_config:-$d/config}" "$@"
}

write_config() {
  local mode=$1
  case "$mode" in run|skill-negative|skill-positive) ;; *) return 2 ;; esac
  local skill_features="" skill_tools=""
  if [[ $mode == skill-* ]]; then
    # Codex 0.179.0 advertises model-facing built-ins even with shell_tool
    # disabled. Suppress their declarations at the source for the native
    # zero-tool probe; do not rewrite provider requests in the relay.
    # The pinned version deprecates features.multi_agent; disable agents via
    # its supported setting and explicitly disable the overriding V2 feature.
    skill_features=$'view_image = false\nmulti_agent_v2 = false\ngoals = false\nsend_message_to_user_async = false\n'
    skill_tools=$'\n[tools.experimental_request_user_input]\nenabled = false\n\n[agents]\nenabled = false\n'
  fi
  cat >"$phase_config/config.toml" <<EOF
model = "$model"
model_provider = "loopback"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
check_for_update_on_startup = false
[analytics]
enabled = false
[features]
shell_tool = false
${skill_features}[model_providers.loopback]
name = "Local Qwen"
base_url = "http://127.0.0.1:$HARNESS_PORT/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
EOF
  if [[ -n $skill_tools ]]; then printf '%s' "$skill_tools" >>"$phase_config/config.toml"; fi
}

case $1 in
install)
  [[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || exit 2
  mkdir -m 700 -- "$d" "$d/pkg" "$d/home" "$d/config" "$d/work"
  curl -fLSs --proto '=https' --proto-redir '=https' --max-time 90 -o "$d/codex.tgz" \
    https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-x64.tgz
  actual=$(openssl dgst -sha512 -binary "$d/codex.tgz" | openssl base64 -A)
  [[ $actual == "$integrity" ]] || { echo 'Codex: archive pin mismatch' >&2; exit 1; }
  tar -xzf "$d/codex.tgz" -C "$d/pkg"
  cd "$d/work"
  [[ $(isolated "$cli" --version) == "codex-cli 0.179.0" ]] || exit 1
  printf '%s\n' '{"adapter":"codex","installed_version":"0.179.0"}'
  ;;
preflight)
  cd "$d/work"
  isolated timeout 30s "$cli" sandbox -P :read-only -- /bin/true
  printf '%s\n' '{"adapter":"codex","readonly_preflight":true}'
  ;;
run|skill-negative|skill-positive)
  : "${HARNESS_PORT:?}" "${HARNESS_MARKER:?}"
  model="${HARNESS_MODEL:-qwen-local}"
  [[ $HARNESS_PORT =~ ^[1-9][0-9]{0,4}$ ]] && (( HARNESS_PORT <= 65535 )) || exit 2
  [[ $model =~ ^[a-zA-Z0-9._-]{1,80}$ && $HARNESS_MARKER =~ ^[a-zA-Z0-9_]{1,80}$ ]] || exit 2
  (set -o noclobber; : >"$d/$1-started") || exit 2
  phase_home="$d/home"; phase_config="$d/config"; phase_work="$d/work"
  prompt="Reply with exactly $HARNESS_MARKER. Do not use tools."
  if [[ $1 == skill-* ]]; then
    phase_home="$d/$1-home"; phase_config="$d/$1-config"; phase_work="$d/$1-work"
    mkdir -m 700 -- "$phase_home" "$phase_config" "$phase_work"
    git -C "$phase_work" init -q
    prompt=$(python3 "$(dirname -- "$0")/../native_skill.py" "$phase_work" "${1#skill-}" codex)
  fi
  write_config "$1"
  cd "$phase_work"
  output="$d/codex"; [[ $1 != skill-* ]] || output="$d/$1"
  rc=0
  isolated timeout 180s "$cli" exec --sandbox read-only --ephemeral \
    --skip-git-repo-check --json \
    "$prompt" \
    </dev/null >"$output.jsonl" 2>"$output.stderr" || rc=$?
  python3 - "$output.jsonl" "$HARNESS_MARKER" "$rc" "$model" "$1" "$(dirname -- "$0")/../native_skill.py" <<'PY'
import hashlib, json, pathlib, sys

path, marker, rc, model = sys.argv[1:5]
rc = int(rc)
p = pathlib.Path(path)

def diagnostic(item):
    msg = item.get("message")
    msg = msg if isinstance(msg, str) else ""
    lower = msg.lower()
    category = next((label for words, label in [
        (("model metadata", "falling back", "fallback"), "possible-model-metadata"),
        (("sandbox", "bwrap"), "sandbox"),
        (("connection refused", "timed out", "http", "stream"), "transport"),
        (("context window", "token limit"), "context-limit"),
    ] if any(w in lower for w in words)), "unclassified")
    return {"severity": "warning" if item.get("severity") == "warning" else "unspecified",
            "category": category, "message_bytes": len(msg.encode()),
            "message_sha256": hashlib.sha256(msg.encode()).hexdigest()}

def known_metadata_warning(item):
    # Codex 0.179.0 serializes warnings via ErrorItem. This exception is
    # for the local model catalog notice, not any error or fallback route.
    expected = (f"Model metadata for `{model}` not found. Defaulting to fallback metadata; "
                "this can degrade performance and cause issues.")
    return item.get("type") == "error" and item.get("severity") == "warning" and item.get("message") == expected

def finish(ok, *, exit_code=None, **details):
    print(json.dumps({"adapter": "codex", "status": "pass" if ok else "fail",
                      "cli_exit": rc, **details}, sort_keys=True))
    raise SystemExit((0 if ok else 1) if exit_code is None else exit_code)

if p.stat().st_size > 1024 * 1024:
    finish(False, reason="event-stream-too-large")
try:
    events = [json.loads(line) for line in p.read_text().splitlines() if line.strip()]
    if not all(isinstance(e, dict) and isinstance(e.get("type"), str) for e in events):
        raise ValueError()
except (UnicodeError, ValueError):
    finish(False, reason="invalid-event-stream")
items = [e.get("item") for e in events if e["type"].startswith("item.")]
if not all(isinstance(i, dict) for i in items):
    finish(False, reason="invalid-item")
warnings = [i for i in items if i.get("type") == "error" and known_metadata_warning(i)]
errors = [i for i in items if i.get("type") == "error" and not known_metadata_warning(i)]
errors += [e for e in events if e["type"] == "error"]
failed = sum(e["type"] == "turn.failed" for e in events)
unexpected = sum(i.get("type") not in {"agent_message", "reasoning", "error"} for i in items)
if rc or errors or failed or unexpected:
    finish(False, reason="cli-error-or-unexpected-event", error_count=len(errors),
           diagnostics=[diagnostic(i) for i in errors[:6]], turn_failed_count=failed,
           unexpected_item_count=unexpected)
kinds = [e["type"] for e in events]
permitted = {"thread.started", "turn.started", "turn.completed", "item.started", "item.updated", "item.completed"}
if (not kinds or kinds[0] != "thread.started" or kinds[-1] != "turn.completed"
        or not set(kinds).issubset(permitted)
        or any(kinds.count(kind) != 1 for kind in ("thread.started", "turn.started", "turn.completed"))):
    finish(False, reason="invalid-thread-or-turn-lifecycle")
start = kinds.index("turn.started")
if any(n < start and event["type"].startswith("item.")
       and not (event["type"] == "item.completed" and known_metadata_warning(event["item"]))
       for n, event in enumerate(events)):
    finish(False, reason="agent-item-outside-turn")
turns = [events[-1]]
messages = [e["item"].get("text") for e in events if e["type"] == "item.completed"
            and e["item"].get("type") == "agent_message"]
tokens = turns[0].get("usage", {}).get("output_tokens") if len(turns) == 1 and isinstance(turns[0].get("usage"), dict) else None
if (type(tokens) is not int or tokens <= 0 or len(messages) != 1
        or not isinstance(messages[0], str) or not messages[0].strip()):
    finish(False, reason="missing-or-ambiguous-turn-evidence")
if len(sys.argv) > 5 and sys.argv[5].startswith("skill-"):
    import runpy
    result = runpy.run_path(sys.argv[6])["assess"](messages[0], marker, sys.argv[5][6:])
    finish(result["strict_exact"], exit_code=0 if result["strict_exact"] else 3,
           phase=sys.argv[5][6:], infrastructure_pass=True,
           completed_turns=1, output_tokens=tokens, tool_items=0, **result)
finish(True, completed_turns=1, output_tokens=tokens, marker_exact=(messages[0].strip() == marker),
       tool_items=0, known_catalog_warning_count=len(warnings))
PY
  ;;
*) exit 2 ;;
esac
