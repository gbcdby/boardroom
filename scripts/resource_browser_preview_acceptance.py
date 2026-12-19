"""Preview acceptance from current named native step evidence, not job green alone."""
import json
from pathlib import Path

from resource_browser_preview_actions import WORKFLOW_PATH, _digest, _matches_id, _read, _repo
from resource_browser_preview_checkout import CANDIDATE_DIR, checked_git_pair
from resource_browser_preview_consumer_receipt import consumer_receipt
from resource_browser_preview_observation import load_preview_observation
from resource_browser_preview_http import AUTH_MODE_ENV, AUTH_TOKEN_ENV
from resource_browser_preview_provenance import REPOSITORY_ID, _id, _shape
from resource_browser_preview_registry import _constant, _object
from resource_browser_preview_reports import read_exact_reports, require_manifest

CONSUMER_NAME = "浏览器预览 · PostgreSQL Chromium"
CASE_STEPS = (
    "真实浏览器操作临时 PostgreSQL 服务",
    "工作台真实浏览器交互与布局验证",
    "任务与项目切换真实浏览器验证",
    "提交后资源刷新、断线对账与草稿真实浏览器验证",
    "Decision 五秒对账、显式选择与隐藏恢复真实浏览器验证",
    "MCP 全局连接、目录与失败恢复真实浏览器验证",
    "记忆编辑、冲突与历史真实浏览器验证",
    "只读设置、配置重启与键盘布局真实浏览器验证",
    "聊天式导航、项目范围与草稿保护真实浏览器验证",
    "三态主题、首帧与页面状态保持真实浏览器验证",
    "PostgreSQL 固定负载与真实 DOM 消息时延",
)
REQUIRED_STEPS = (
    "复验登记、解包产物并生成 v2 证据",
    "验证独立 PostgreSQL 服务并构建 WebUI",
    "安装固定版本 Playwright 并核对预置 Chromium",
    "核对固定原生桌面环境",
    "验证浏览器 PostgreSQL 夹具清理边界",
    *CASE_STEPS,
    "保存浏览器截图与逐项报告",
)
JOB_STEPS = REQUIRED_STEPS + ("写入本次浏览器验收回执", "独立上传本次验收回执")
MAX_RECEIPT = 8192


def _authority(env, root, refresh):
    # The real caller supplies workflow-owned context, never receipt fields.
    current = refresh(env, root)
    if current["status"] != "producer_metadata_only":
        raise ValueError("preview approval unavailable")
    admission = current["admission"]
    producer = current["producer"]
    return dict(schema=1, purpose="BROWSER_PREVIEW_NATIVE_CASES", run_id=current["run_id"],
                attempt=current["attempt"], controller=current["controller"],
                candidate_id=admission["candidate_id"], candidate=admission["candidate"],
                producer={k: producer[k] for k in ("run_id", "attempt", "artifact_id", "sha256")})


def _artifact_output(value):
    if not _shape(value, "id digest") or not _id(value["id"]):
        raise ValueError("invalid native upload identity")
    return {"id": value["id"], "sha256": _digest(value["digest"])}


def create_positive_receipt(env, root, *, outcomes, report_upload, refresh=consumer_receipt,
                            measure=checked_git_pair, reports=read_exact_reports):
    """outcomes: literal direct steps.<id>.outcome values, not scenario-produced JSON."""
    expected = _authority(env, root, refresh)
    candidate = Path(env["GITHUB_WORKSPACE"]) / CANDIDATE_DIR
    if candidate.is_symlink() or measure(candidate) != expected["candidate"]:
        raise ValueError("consumer checkout no longer matches approval")
    if type(outcomes) is not dict:
        raise ValueError("invalid native step outcomes")
    if set(outcomes) != set(REQUIRED_STEPS) or any(outcomes[name] != "success" for name in REQUIRED_STEPS):
        raise ValueError("incomplete successful native step outcomes")
    artifact = _artifact_output(report_upload)
    if artifact["id"] == expected["producer"]["artifact_id"]:
        raise ValueError("report cannot reuse producer dependencies artifact")
    manifest = require_manifest(reports(candidate, expected["candidate"]))
    return expected | {"report": artifact, "steps": list(REQUIRED_STEPS), "manifest": manifest}


def create_provisional_receipt(env, root, *, outcomes, report_upload):
    """After candidate code, emit evidence offline; this does not re-admit or accept."""
    if AUTH_MODE_ENV in env or AUTH_TOKEN_ENV in env:
        raise ValueError("provisional preview step must not receive API credentials")
    observed = load_preview_observation(env)
    return create_positive_receipt(env, root, outcomes=outcomes, report_upload=report_upload,
                                   refresh=lambda _env, _root: observed)


def _verify_native_job(get, run_id, attempt, sha):
    base = "/actions/runs/" + str(run_id)
    run = _read(get, base, 262144)
    if (not _matches_id(run.get("id"), run_id) or not _matches_id(run.get("run_attempt"), attempt)
            or run.get("event") != "workflow_dispatch" or run.get("head_sha") != sha
            or run.get("head_branch") != "main"
            or run.get("path") not in (WORKFLOW_PATH, WORKFLOW_PATH+"@main", WORKFLOW_PATH+"@refs/heads/main")
            or not _repo(run.get("repository")) or not _repo(run.get("head_repository"))):
        raise ValueError("wrong current preview workflow run")
    page = _read(get, base + "/attempts/" + str(attempt) + "/jobs?per_page=100", 1024**2, unpaginated=True)
    jobs = page.get("jobs")
    if (type(jobs) is not list or not 1 <= len(jobs) <= 100
            or type(page.get("total_count")) is not int or page["total_count"] != len(jobs)
            or any(type(job) is not dict for job in jobs)):
        raise ValueError("incomplete preview jobs page")
    matching = [job for job in jobs if job.get("name") == CONSUMER_NAME]
    if len(matching) != 1:
        raise ValueError("missing or ambiguous current preview job")
    job = matching[0]
    if (not _id(job.get("id")) or not _matches_id(job.get("run_id"), run_id)
            or ("run_attempt" in job and not _matches_id(job["run_attempt"], attempt))
            or job.get("head_sha") != sha or job.get("status") != "completed"
            or job.get("conclusion") != "success"):
        raise ValueError("current preview job is not successful")
    steps = job.get("steps")
    if type(steps) is not list or any(type(step) is not dict for step in steps):
        raise ValueError("invalid native preview steps")
    observed = [step for step in steps if step.get("name") in JOB_STEPS]
    if ([step["name"] for step in observed] != list(JOB_STEPS)
            or any(not _id(s.get("number")) or s.get("status") != "completed"
                   or s.get("conclusion") != "success" for s in observed)
            or any(x["number"] >= y["number"] for x, y in zip(observed, observed[1:]))):
        raise ValueError("native preview cases missing, reordered, skipped or failed")
    return job["id"]


def _verify_artifact(get, expected, run_id, sha):
    native = _read(get, "/actions/artifacts/" + str(expected["id"]), 65536)
    origin = native.get("workflow_run")
    if (not _matches_id(native.get("id"), expected["id"]) or native.get("expired") is not False
            or not _id(native.get("size_in_bytes")) or native.get("digest") != "sha256:" + expected["sha256"]
            or type(origin) is not dict or not _matches_id(origin.get("id"), run_id)
            or not _matches_id(origin.get("repository_id"), REPOSITORY_ID)
            or not _matches_id(origin.get("head_repository_id"), REPOSITORY_ID)
            or origin.get("head_branch") != "main" or origin.get("head_sha") != sha):
        raise ValueError("preview upload metadata mismatch")


def aggregate_positive_receipt(env, root, raw, *, report_upload, receipt_upload, get, refresh=consumer_receipt):
    """Re-admit current attempt. raw must come from the exact authenticated receipt ZIP.

    Caller must verify that ZIP against the native receipt upload digest before
    extracting its single bounded receipt, and supply the direct consumer's own
    native upload outputs. API metadata alone does not prove job/attempt ownership.
    """
    authority = _authority(env, root, refresh)
    report, receipt = map(_artifact_output, (report_upload, receipt_upload))
    if len({report["id"], receipt["id"], authority["producer"]["artifact_id"]}) != 3:
        raise ValueError("preview producer, report and receipt artifacts must be distinct")
    if type(raw) is not bytes or not 0 < len(raw) <= MAX_RECEIPT:
        raise ValueError("invalid preview receipt size")
    document = json.loads(raw.decode("utf-8"), object_pairs_hook=_object, parse_constant=_constant)
    if type(document) is not dict:
        raise ValueError("invalid preview acceptance document")
    manifest = require_manifest(document.get("manifest"))
    expected = authority | {"report": report, "steps": list(REQUIRED_STEPS), "manifest": manifest}
    if raw != (json.dumps(expected, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8") or document != expected:
        raise ValueError("preview receipt not bound to current approval and attempt")
    run_id, attempt, sha = authority["run_id"], authority["attempt"], authority["controller"]["commit"]
    job = _verify_native_job(get, run_id, attempt, sha)
    _verify_artifact(get, report, run_id, sha)
    _verify_artifact(get, receipt, run_id, sha)
    return {"status": "preview_native_cases_verified", "run_id": run_id, "attempt": attempt,
            "consumer_job_id": job, "candidate": authority["candidate"], "report": report, "receipt": receipt}
