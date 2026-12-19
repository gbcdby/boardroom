"""First trusted consumer step: check fresh admission and exact producer metadata."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys

from resource_browser_preview_actions import verify_producer_actions_receipt
from resource_browser_preview_checkout import CONTROLLER_DIR, checked_git_pair
from resource_browser_preview_http import public_actions_reader, runner_auth_kwargs
from resource_browser_preview_preflight import Denied, _id, preflight


def consumer_receipt(env, root, *, admit=preflight, reader=public_actions_reader):
    workspace = Path(env.get("GITHUB_WORKSPACE", ""))
    if (not workspace.is_absolute() or workspace.resolve(strict=True) != workspace
            or root != workspace / CONTROLLER_DIR or root.is_symlink()):
        raise Denied("invalid_workspace_layout")
    approval = admit(env)
    controller = checked_git_pair(root, require_clean=True)
    if controller != approval["controller"]:
        raise Denied("wrong_controller_checkout")
    artifact = verify_producer_actions_receipt(
        reader(**runner_auth_kwargs(env)), run_id=approval["run_id"], current_attempt=approval["attempt"],
        controller_sha=controller["commit"], needs_result=env.get("PREVIEW_PRODUCER_RESULT"),
        producer_attempt=_id(env.get("PREVIEW_PRODUCER_ATTEMPT")),
        artifact_id=_id(env.get("PREVIEW_PRODUCER_ARTIFACT_ID")),
        uploader_digest=env.get("PREVIEW_PRODUCER_DIGEST"),
    )
    return {**approval, "status": "producer_metadata_only", "producer": artifact}


def main():
    try:
        if len(sys.argv) != 1:
            raise Denied("invalid_invocation")
        value = consumer_receipt(os.environ, Path.cwd())
    except (ValueError, OSError, subprocess.SubprocessError, http.client.HTTPException):
        # Never echo response content, credentials or a candidate-provided field.
        print('{"status":"denied","reason":"preview_consumer_provenance"}')
        return 1
    print(json.dumps(value, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
