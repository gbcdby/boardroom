"""Explicit preview-v2 browser binding; standard v1 policy remains in its own module."""
import copy
import hashlib
import json
import os
from pathlib import Path

import resource_browser_binding as v1
from resource_browser_preview_checkout import CANDIDATE_DIR, CONTROLLER_DIR, checked_git_pair
from resource_browser_preview_dependencies import PURPOSE
from resource_browser_preview_provenance import verify_browser_preview

PREVIEW = "RESOURCE_BROWSER_PREVIEW_PRODUCT"
_CONTEXT_FIELDS = ("schema", "purpose", "source", "consumer", "dependencies", "closeTransport",
                   "controller", "artifactDigest")


class PreviewBinding(dict):
    """Only explicit preview load/creation returns this session marker."""


def _candidate_context(root):
    workspace = Path(os.environ.get("GITHUB_WORKSPACE", ""))
    if not workspace.is_absolute() or workspace.resolve(strict=True) != workspace:
        raise ValueError("preview: invalid trusted workspace")
    root = Path(root)
    controller = workspace / CONTROLLER_DIR
    if (root != workspace / CANDIDATE_DIR or root.is_symlink() or controller.is_symlink()
            or root.stat().st_uid != os.geteuid() or controller.stat().st_uid != os.geteuid()):
        raise ValueError("preview: fixed checkout roots required")
    source, control = checked_git_pair(root), checked_git_pair(controller)
    if (os.environ.get("GITHUB_SHA") != control["commit"] or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or os.environ.get("GITHUB_REPOSITORY_ID") != "1428690613"
            or os.environ.get("GITHUB_EVENT_NAME") != "workflow_dispatch"):
        raise ValueError("preview: platform controller mismatch")
    if v1.load_profile(root) != v1.load_profile(controller):
        raise ValueError("preview: candidate browser profile differs from trusted controller")
    digest = os.environ.get("RESOURCE_BROWSER_ARTIFACT_SHA256")
    v1._hash(digest, 64, "preview outer artifact")
    return source, control, {
        "runId": v1._env_id("GITHUB_RUN_ID"), "attempt": v1._env_id("GITHUB_RUN_ATTEMPT"),
    }, v1._env_id("RESOURCE_BROWSER_ARTIFACT_ID"), digest


def _native_view(binding, root):
    # Validate the common runtime/closeTransport shape with unchanged v1 rules.
    # This projection is never persisted, exposed, or given to the v1 CI loader.
    projection = {k: copy.deepcopy(binding[k]) for k in _CONTEXT_FIELDS[:-2]}
    projection.update(schema=1, purpose="RESOURCE_BROWSER_PRODUCT")
    v1.validate_binding(projection, root=root)


def _preview_metadata(binding):
    deps = binding["dependencies"]
    env, producer = deps["environment"], deps["producer"]
    common = dict(schema=2, purpose=PURPOSE, controller=binding["controller"], candidate=binding["source"])
    return {
        "environment.json": common | {key: env[key] for key in ("node", "abi", "platform", "arch", "libc", "lockSha256")},
        "producer.json": common | {"runId": producer["runId"], "attempt": producer["attempt"]},
    }


def validate_preview_runtime_binding(binding, root=v1.ROOT):
    v1._keys(binding, _CONTEXT_FIELDS, "preview runtime binding")
    if type(binding["schema"]) is not int or binding["schema"] != 2 or binding["purpose"] != PREVIEW:
        raise ValueError("preview runtime binding: invalid schema/purpose")
    source, controller, consumer, artifact_id, digest = _candidate_context(root)
    if (binding["source"] != source or binding["controller"] != controller or binding["consumer"] != consumer
            or binding["artifactDigest"] != digest):
        raise ValueError("preview runtime binding: current context differs")
    _native_view(binding, root)
    deps = binding["dependencies"]
    if deps["artifactId"] != artifact_id:
        raise ValueError("preview runtime binding: artifact ID differs")
    for filename, expected in _preview_metadata(binding).items():
        raw = (json.dumps(expected, sort_keys=True) + "\n").encode("utf-8")
        key = filename.removesuffix(".json") + "Sha256"
        if hashlib.sha256(raw).hexdigest() != deps[key]:
            raise ValueError("preview runtime binding: canonical metadata digest differs")
    return PreviewBinding(copy.deepcopy(dict(binding)))


def create_preview_runtime_binding(*, registry, name, controller, candidate, producer, consumer,
                                   runtime, lock_sha256, verified_hashes, root=v1.ROOT):
    """Use fresh trusted Actions observations and hashes from verified_preview_dependencies."""
    verify_browser_preview(registry, name, controller, candidate, producer, consumer)
    v1._keys(verified_hashes, v1.ARTIFACT_NAMES, "verified dependency hashes")
    source = candidate["checkout"]
    if runtime != v1._runtime() or lock_sha256 != v1._lock_sha(root):
        raise ValueError("preview runtime binding: runtime or lock differs")
    env = {"candidate": source["commit"], **runtime, "lockSha256": lock_sha256}
    deps = {"artifactId": producer["artifact_id"], "tarSha256": verified_hashes["node_modules.tar.gz"],
            "environmentSha256": verified_hashes["environment.json"], "producerSha256": verified_hashes["producer.json"],
            "producer": {"schema": 1, "runId": producer["run_id"], "attempt": producer["attempt"],
                         "candidate": source["commit"], "tree": source["tree"]}, "environment": env}
    close = copy.deepcopy(v1.load_profile(root)["closeTransport"])
    close["producer"] = {"artifactId": deps["artifactId"], "tarSha256": deps["tarSha256"],
                         "environmentSha256": deps["environmentSha256"], "lockSha256": lock_sha256}
    return validate_preview_runtime_binding(dict(schema=2, purpose=PREVIEW, source=source,
        controller=controller["checkout"], consumer={"runId": consumer["run_id"], "attempt": consumer["attempt"]},
        artifactDigest=producer["sha256"], dependencies=deps, closeTransport=close), root=root)


def load_selected_runtime_binding(path, version=1, root=v1.ROOT):
    if type(version) is int and version == 1:
        return v1.load_runtime_binding(path, root=root)
    if type(version) is not int or version != 2:
        raise ValueError("unknown runtime binding version")
    _, document = v1._read_json(path)
    binding = validate_preview_runtime_binding(document, root=root)
    for filename, expected in _preview_metadata(binding).items():
        raw, observed = v1._read_json(Path(root) / ".agent-output/browser-preview-dependencies" / filename,
                                     v1.MAX_METADATA_BYTES)
        key = filename.removesuffix(".json") + "Sha256"
        if observed != expected or hashlib.sha256(raw).hexdigest() != binding["dependencies"][key]:
            raise ValueError("preview runtime binding: retained metadata differs")
    return binding


def validate_selected_session_binding(binding, root=v1.ROOT):
    if type(binding) is PreviewBinding:
        return validate_preview_runtime_binding(dict(binding), root=root)
    return v1.validate_binding(binding, root=root)
