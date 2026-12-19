"""Unwired trusted setup for an already downloaded preview artifact."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

import resource_browser_binding as native
from resource_browser_preview_checkout import CANDIDATE_DIR, public_preflight_exception_reason, verify_checkout
from resource_browser_preview_consumer_receipt import consumer_receipt
from resource_browser_preview_dependencies import verified_preview_dependencies
from resource_browser_preview_observation import save_preview_observation
from resource_browser_preview_preflight import Denied
from resource_browser_preview_provenance import REPOSITORY_ID
from resource_browser_preview_runtime import create_preview_runtime_binding
from resource_browser_preview_unpack import unpack_preview_dependencies

DOWNLOAD_DIR = "boardroom-browser-preview-download"
_METADATA = ("environment.json", "producer.json")


def _directory(path):
    path = Path(path)
    if (not path.is_absolute() or path.resolve(strict=True) != path
            or not path.is_dir() or path.stat().st_uid != os.geteuid()):
        raise Denied("invalid_preview_owned_directory")
    return path


def _download(temp):
    folder = _directory(temp / DOWNLOAD_DIR)
    with os.scandir(folder) as entries:
        entry = next(entries, None)
        if entry is None or next(entries, None) is not None or not entry.name.endswith(".zip"):
            raise Denied("expected_one_raw_preview_zip")
        details = entry.stat(follow_symlinks=False)
        if not stat.S_ISREG(details.st_mode) or details.st_uid != os.geteuid() or details.st_nlink != 1:
            raise Denied("expected_one_raw_preview_zip")
        return folder / entry.name


def _inputs(env, provenance, checkout):
    if (provenance["status"] != "producer_metadata_only" or checkout["status"] != "verified_checkout_data_only"
            or any(provenance[key] != checkout[key] for key in ("controller", "admission", "run_id", "attempt"))):
        raise Denied("preview_admission_changed")
    identity = checkout["controller"]
    approved = checkout["admission"]
    info = provenance["producer"]
    if (str(info["artifact_id"]) != env.get("RESOURCE_BROWSER_ARTIFACT_ID")
            or info["sha256"] != env.get("RESOURCE_BROWSER_ARTIFACT_SHA256")):
        raise Denied("preview_artifact_identity_changed")
    candidate = dict(repository_id=REPOSITORY_ID, checkout=approved["candidate"])
    controller = dict(repository_id=REPOSITORY_ID, ref="refs/heads/main", platform_sha=env["GITHUB_SHA"],
                      checkout=identity, run_id=checkout["run_id"], attempt=checkout["attempt"])
    common = dict(controller=identity, candidate=approved["candidate"], run_id=checkout["run_id"],
                  artifact_id=info["artifact_id"], sha256=info["sha256"])
    producer = common | dict(run_id=info["run_id"], attempt=info["attempt"], conclusion=info["conclusion"])
    consumer = common | dict(attempt=checkout["attempt"])
    name = approved["candidate_id"]
    return dict(registry={name: candidate}, name=name, controller=controller, candidate=candidate,
                producer=producer, consumer=consumer)


def _publish(candidate, npm_tree, prepared):
    modules, output = candidate / "node_modules", candidate / ".agent-output"
    # Caller guarantees exclusive ownership before any candidate runs. Do not replace prior state.
    if os.path.lexists(modules) or os.path.lexists(output):
        raise Denied("preview_candidate_not_empty")
    npm_tree.rename(modules)
    try:
        prepared.rename(output)
    except OSError:
        modules.rename(npm_tree)
        raise


def setup_preview_consumer(env, root, *, receipt=consumer_receipt, checkout=verify_checkout, retain=None):
    """Prepare dependency and binding data only. Requires a trusted exclusive workspace."""
    provenance = receipt(env, root)
    verified = checkout(env, root)
    inputs = _inputs(env, provenance, verified)
    temp = Path(env.get("RUNNER_TEMP", ""))
    if not temp.is_absolute() or temp.resolve(strict=True) != temp:
        raise Denied("invalid_preview_temp_mount")
    raw = _download(temp)
    candidate = _directory(Path(env["GITHUB_WORKSPACE"]) / CANDIDATE_DIR)
    if env.get("NODE_OPTIONS") or env.get("NODE_PATH") or os.environ.get("NODE_OPTIONS") or os.environ.get("NODE_PATH"):
        raise Denied("preview_node_environment_not_plain")
    runtime, lock = native._runtime(), native._lock_sha(candidate)
    with verified_preview_dependencies(raw, owned_parent=raw.parent, **inputs, runtime=runtime,
                                       lock_sha256=lock) as (stage, hashes):
        with unpack_preview_dependencies(stage / "node_modules.tar.gz", private_parent=candidate.parent) as npm_tree:
            binding = create_preview_runtime_binding(**inputs, runtime=runtime, lock_sha256=lock,
                                                     verified_hashes=hashes, root=candidate)
            with tempfile.TemporaryDirectory(prefix="browser-binding-", dir=candidate.parent) as work:
                prepared = Path(work) / ".agent-output"
                retained = prepared / "browser-preview-dependencies"
                retained.mkdir(mode=0o700, parents=True)
                for name in _METADATA:
                    with (stage / name).open("rb") as handle:
                        data = handle.read(native.MAX_METADATA_BYTES + 1)
                    if (not 0 < len(data) <= native.MAX_METADATA_BYTES
                            or hashlib.sha256(data).hexdigest() != hashes[name]):
                        raise Denied("preview_retained_metadata_changed")
                    (retained / name).write_bytes(data)
                (retained / "runtime-binding.json").write_text(
                    json.dumps(binding, sort_keys=True) + "\n", encoding="utf-8")
                _publish(candidate, npm_tree, prepared)
    if retain is not None:
        retain(provenance)
    return {"status": "preview_dependencies_ready", "runId": verified["run_id"],
            "attempt": verified["attempt"], "artifactId": inputs["producer"]["artifact_id"]}


def main():
    try:
        if len(sys.argv) != 1:
            raise Denied("invalid_invocation")
        env = os.environ

        def retain(observation):
            digest = save_preview_observation(env, observation)
            with open(env["GITHUB_OUTPUT"], "a", encoding="ascii") as stream:
                print("observation_sha256=" + digest, file=stream)

        if env.get("PREVIEW_EMIT_OBSERVATION") == "1":
            result = setup_preview_consumer(env, Path.cwd(), retain=retain)
        else:
            result = setup_preview_consumer(env, Path.cwd())
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError, http.client.HTTPException) as error:
        reason = public_preflight_exception_reason(error, fallback="preview_dependency_setup")
        print(json.dumps({"status": "denied", "reason": reason}, separators=(",", ":")))
        return 1
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
