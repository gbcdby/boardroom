"""Unwired metadata-only verification for the exact preview producer artifact."""
import json
import re
from typing import NamedTuple

from resource_browser_preview_provenance import REPOSITORY_ID, _hex, _id
from resource_browser_preview_registry import _constant, _object
from resource_browser_preview_resolver import BASE
from resource_browser_raw_artifact import ZIP_MAX

PRODUCER_NAME = "浏览器预览 · 依赖准备（未启用）"
WORKFLOW_PATH = ".github/workflows/database-ci.yml"


class ActionsResponse(NamedTuple):
    url: str
    status: int
    body: bytes
    link: str | None = None


def _read(get, path, limit, *, unpaginated=False):
    url = BASE + path
    result = get(url, limit)
    if (type(result) is not ActionsResponse or result.url != url or type(result.status) is not int
            or result.status != 200 or type(result.body) is not bytes or not 0 < len(result.body) <= limit
            or (result.link is not None and type(result.link) is not str)
            or (unpaginated and result.link)):
        raise ValueError("invalid GitHub Actions metadata response or pagination")
    data = json.loads(result.body.decode("utf-8"), object_pairs_hook=_object, parse_constant=_constant)
    if type(data) is not dict:
        raise ValueError("invalid GitHub Actions metadata")
    return data


def _matches_id(value, expected):
    return _id(value) and value == expected


def _repo(value):
    return type(value) is dict and _matches_id(value.get("id"), REPOSITORY_ID)


def _digest(value):
    if type(value) is str and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", value):
        return value.removeprefix("sha256:")
    raise ValueError("invalid uploader digest")


def verify_producer_actions_receipt(get, *, run_id, current_attempt, controller_sha,
                                    needs_result, producer_attempt, artifact_id, uploader_digest):
    """Reconcile trusted native inputs and already-authenticated exact REST responses.

    get(url, byte_limit) must use verified GitHub transport, no redirects, bounded
    actual reads and genuine Link headers. This helper supplies only fixed URLs.
    needs_result, producer_attempt, artifact_id and uploader_digest must come from
    the same named direct job's genuine outputs; never obtain them from an artifact
    body/name or workflow_dispatch input. REST artifact metadata has no attempt/job
    ID by itself and cannot replace that caller obligation. Candidate identity is
    separately measured, never inferred from the run's controller head_sha.
    """
    if (not all(_id(x) for x in (run_id, current_attempt, producer_attempt, artifact_id))
            or producer_attempt > current_attempt or not _hex(controller_sha, 40)
            or needs_result != "success"):
        raise ValueError("invalid native producer inputs")
    digest = _digest(uploader_digest)
    scope = "/actions/runs/" + str(run_id)
    run = _read(get, scope, 262144)
    if (not _matches_id(run.get("id"), run_id) or not _matches_id(run.get("run_attempt"), current_attempt)
            or run.get("event") != "workflow_dispatch"
            or run.get("path") not in (WORKFLOW_PATH, WORKFLOW_PATH + "@main", WORKFLOW_PATH + "@refs/heads/main")
            or run.get("head_sha") != controller_sha or run.get("head_branch") != "main"
            or not _repo(run.get("repository")) or not _repo(run.get("head_repository"))):
        raise ValueError("wrong Actions run identity")
    page = _read(get, scope + "/attempts/" + str(producer_attempt) + "/jobs?per_page=100",
                 1024**2, unpaginated=True)
    jobs = page.get("jobs")
    count = page.get("total_count")
    if (type(jobs) is not list or type(count) is not int or count != len(jobs) or not 1 <= count <= 100
            or any(type(job) is not dict for job in jobs)):
        raise ValueError("incomplete producer-attempt job list")
    named = [job for job in jobs if job.get("name") == PRODUCER_NAME]
    if len(named) != 1:
        raise ValueError("missing or ambiguous producer job")
    job = named[0]
    if (not _id(job.get("id")) or not _matches_id(job.get("run_id"), run_id)
            or ("run_attempt" in job and not _matches_id(job["run_attempt"], producer_attempt))
            or job.get("head_sha") != controller_sha or job.get("status") != "completed"
            or job.get("conclusion") != "success"):
        raise ValueError("producer job did not complete successfully")
    artifact = _read(get, "/actions/artifacts/" + str(artifact_id), 65536)
    origin = artifact.get("workflow_run")
    if (not _matches_id(artifact.get("id"), artifact_id) or artifact.get("expired") is not False
            or artifact.get("digest") != "sha256:" + digest or not _id(artifact.get("size_in_bytes"))
            or artifact["size_in_bytes"] > ZIP_MAX or type(origin) is not dict
            or not _matches_id(origin.get("id"), run_id)
            or not _matches_id(origin.get("repository_id"), REPOSITORY_ID)
            or not _matches_id(origin.get("head_repository_id"), REPOSITORY_ID)
            or origin.get("head_branch") != "main" or origin.get("head_sha") != controller_sha):
        raise ValueError("wrong Actions artifact identity")
    return {"run_id": run_id, "attempt": producer_attempt, "job_id": job["id"],
            "artifact_id": artifact_id, "sha256": digest, "conclusion": "success"}
