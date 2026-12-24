#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${HARNESS_DIR:?missing HARNESS_DIR}"
[[ $HARNESS_DIR == /* ]] || exit 2
for d in "$HARNESS_DIR" "$HARNESS_DIR/config" "$HARNESS_DIR/home" "$HARNESS_DIR/work"; do
  [[ -d $d && ! -L $d && -O $d && $(stat -c %a -- "$d") == 700 ]] || { echo 'Claude: invalid private directory' >&2; exit 2; }
done
version=2.1.351
asset=https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.351.tgz
archive_hash='/P3ZLAFSDDfeEs2Uo3HSZ/g1RPOdNJ4Jl5n+aGNiFbvDyazzBlUj7AP+CX876oRwCgfTugSvRz5AG74gL7JdYg=='
exe_hash='z9Znw8EeXYZ4vCIwppVTvTlBMy+xY7IB3KcYdYRECFA='
exe="$HARNESS_DIR/claude"
base_env=(env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME="$HARNESS_DIR/home" CLAUDE_CONFIG_DIR="$HARNESS_DIR/config" TMPDIR="$HARNESS_DIR/config" DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_NONESSENTIAL_MODEL_CALLS=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1)
hash_b64() { openssl dgst "$1" -binary -- "$2" | openssl base64 -A; }
preflight() {
  [[ -x $exe && ! -L $exe && $(hash_b64 -sha256 "$exe") == "$exe_hash" ]] || { echo 'Claude: binary pin mismatch' >&2; exit 1; }
  local got
  got=$(cd "$HARNESS_DIR/work" && timeout -k 2s 15s "${base_env[@]}" "$exe" --version 2>/dev/null)
  [[ $got == "$version" || $got == "$version (Claude Code)" ]] || { echo 'Claude: version mismatch' >&2; exit 1; }
  printf 'claude-code version=%s pin=verified\n' "$version"
}
case "${1-}" in
  install)
    [[ $(uname -s):$(uname -m) == Linux:x86_64 ]] || { echo 'Claude: unsupported runner platform' >&2; exit 1; }
    tmp=$(mktemp -d -- "$HARNESS_DIR/.claude-install.XXXXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    curl --fail --silent --show-error --proto '=https' --connect-timeout 15 --max-time 150 --output "$tmp/package.tgz" "$asset"
    [[ $(hash_b64 -sha512 "$tmp/package.tgz") == "$archive_hash" ]] || { echo 'Claude: archive pin mismatch' >&2; exit 1; }
    tar -xOzf "$tmp/package.tgz" package/claude > "$tmp/claude"
    [[ $(hash_b64 -sha256 "$tmp/claude") == "$exe_hash" ]] || { echo 'Claude: extracted binary pin mismatch' >&2; exit 1; }
    chmod 700 -- "$tmp/claude"
    mv -fT -- "$tmp/claude" "$exe"
    ;;
  preflight) preflight ;;
  run|skill-negative|skill-positive|behavior)
    preflight
    : "${HARNESS_PORT:?missing HARNESS_PORT}" "${HARNESS_MODEL:?missing HARNESS_MODEL}" "${HARNESS_MARKER:?missing HARNESS_MARKER}"
    [[ $HARNESS_PORT =~ ^[1-9][0-9]{0,4}$ && $HARNESS_PORT -le 65535 && $HARNESS_MODEL =~ ^[A-Za-z0-9._-]{1,64}$ && $HARNESS_MARKER =~ ^[A-Za-z0-9_\ -]{1,64}$ ]] || { echo 'Claude: invalid synthetic parameters' >&2; exit 2; }
    phase_work="$HARNESS_DIR/work"
    prompt="Reply with only this exact marker: $HARNESS_MARKER"
    skill_flags=()
    if [[ $1 == behavior ]]; then
      : "${HARNESS_FIXTURE:?missing HARNESS_FIXTURE}"
      phase_work="$HARNESS_DIR/behavior-work"; phase_home="$HARNESS_DIR/behavior-home"; phase_config="$HARNESS_DIR/behavior-config"
      [[ -d $phase_work && ! -L $phase_work && -O $phase_work && $(stat -c %a -- "$phase_work") == 700 ]] || exit 2
      mkdir -m 700 -- "$phase_home" "$phase_config"
      git -C "$phase_work" init -q
      prompt=$(python3 "$(dirname -- "$0")/../behavior_skill.py" prompt "$HARNESS_FIXTURE")
      base_env+=(HOME="$phase_home" CLAUDE_CONFIG_DIR="$phase_config" TMPDIR="$phase_config" CLAUDE_CODE_MAX_OUTPUT_TOKENS=96)
      skill_flags=(--setting-sources project --system-prompt "Follow the user and the native skill. No tools.")
    elif [[ $1 == skill-* ]]; then
      phase_work="$HARNESS_DIR/$1-work"; phase_home="$HARNESS_DIR/$1-home"; phase_config="$HARNESS_DIR/$1-config"
      mkdir -m 700 -- "$phase_work" "$phase_home" "$phase_config"
      git -C "$phase_work" init -q
      prompt=$(python3 "$(dirname -- "$0")/../native_skill.py" "$phase_work" "${1#skill-}" claude-code)
      base_env+=(HOME="$phase_home" CLAUDE_CONFIG_DIR="$phase_config" TMPDIR="$phase_config" CLAUDE_CODE_MAX_OUTPUT_TOKENS=96)
      skill_flags=(--setting-sources project --system-prompt "Follow the user and the native skill. No tools.")
    else
      skill_flags=(--setting-sources '')
    fi
    cd -- "$phase_work"
    shopt -s dotglob nullglob
    entries=(*)
    [[ $1 == skill-* || $1 == behavior ]] || ((${#entries[@]} == 0)) || { echo 'Claude: work directory not empty' >&2; exit 2; }
    stdout=$(mktemp -- "$HARNESS_DIR/.claude-result.XXXXXXXX")
    stderr=$(mktemp -- "$HARNESS_DIR/.claude-stderr.XXXXXXXX")
    trap 'rm -f -- "$stdout" "$stderr"' EXIT
    rc=0
    timeout -k 5s 120s "${base_env[@]}" ANTHROPIC_BASE_URL="http://127.0.0.1:$HARNESS_PORT" ANTHROPIC_AUTH_TOKEN=local-smoke-only ANTHROPIC_MODEL="$HARNESS_MODEL" "$exe" -p --model "$HARNESS_MODEL" --output-format stream-json --verbose --max-turns 1 --tools '' --strict-mcp-config --mcp-config '{"mcpServers":{}}' "${skill_flags[@]}" --no-session-persistence "$prompt" >"$stdout" 2>"$stderr" || rc=$?
    if ((rc != 0)); then printf 'Claude: invocation failed (exit=%s; raw output withheld)\n' "$rc" >&2; exit "$rc"; fi
    python3 - "$stdout" "$HARNESS_MARKER" "$1" "$(dirname -- "$0")/../native_skill.py" "${HARNESS_FIXTURE:-}" <<'PY'
import json, sys
try:
    with open(sys.argv[1], encoding='utf-8') as f:
        events = [json.loads(line) for line in f if line.strip()]
    assert all(isinstance(event, dict) for event in events)
    turns = [event for event in events if event.get('type') == 'result']
    assert len(turns) == 1 and turns[0] == events[-1]
    value = turns[0]
    assert value['subtype'] == 'success'
    messages = [event['message'] for event in events if event.get('type') in ('assistant', 'user')]
    content = [part for message in messages for part in message.get('content', []) if isinstance(part, dict)]
    assert all(part.get('type') not in ('tool_use', 'tool_result', 'server_tool_use') for part in content)
    assert any(part.get('type') == 'text' and isinstance(part.get('text'), str) and part['text'].strip() for part in content)
    usage = value.get('usage', {})
    assert type(usage.get('output_tokens')) is int and usage['output_tokens'] > 0
    assert value['is_error'] is False and type(value['num_turns']) is int and value['num_turns'] == 1
    assert value.get('stop_reason') in ('end_turn', 'stop_sequence') and value.get('permission_denials') == []
    assert isinstance(value['result'], str) and value['result'].strip()
except (OSError, ValueError, KeyError, AssertionError):
    sys.exit('Claude: invalid or incomplete one-turn result (raw output withheld)')
if len(sys.argv) > 3 and sys.argv[3].startswith("skill-"):
    import runpy
    result = runpy.run_path(sys.argv[4])["assess"](value["result"], sys.argv[2], sys.argv[3][6:])
    print(json.dumps({"adapter": "claude-code", "phase": sys.argv[3][6:], "infrastructure_pass": True, "completed_turns": 1, "output_tokens": usage["output_tokens"], "tool_items": 0, **result}, sort_keys=True))
    sys.exit(0 if result["strict_exact"] else 3)
if len(sys.argv) > 5 and sys.argv[3] == "behavior":
    import runpy
    from pathlib import Path
    result = runpy.run_path(str(Path(sys.argv[4]).with_name("behavior_skill.py")))["assess"](value["result"], sys.argv[5])
    print(json.dumps({"adapter": "claude-code", "fixture": sys.argv[5], "infrastructure_pass": True, "completed_turns": 1, "output_tokens": usage["output_tokens"], "tool_items": 0, **result}, sort_keys=True))
    sys.exit(0 if result["strict_exact"] else 3)
print('claude-code inference=completed turns=1 tools=disabled marker_match=' + ('yes' if value['result'].strip() == sys.argv[2] else 'no'))
PY
    ;;
  *) echo 'usage: claude-code.sh install|preflight|run|skill-negative|skill-positive|behavior' >&2; exit 2 ;;
esac
