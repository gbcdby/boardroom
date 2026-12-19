"""Identify the fixed browser reports and visual captures before preview acceptance."""
import hashlib
import json
import math
from pathlib import Path
import re

from resource_browser_preview_registry import _constant, _object

_PREFIXES = ("managed-web-e2e", "webui-e2e", "tasks-web-e2e", "resource-web-e2e", "decision-web-e2e",
             "mcp-catalog-web-e2e", "memory-web-e2e", "settings-web-e2e", "navigation-web-e2e", "theme-web-e2e",
             "v1-load-web/postgres")
REPORTS = tuple(f"{prefix}/report.json" for prefix in _PREFIXES)
LOAD = tuple(f"v1-load-web/postgres/postgres-{n}.json" for n in (1000, 10000))
SCREENSHOTS = (
    *(f"resource-web-e2e/resource-{state}-{width}.png" for state in ("list", "draft", "final") for width in (1440, 390)),
    *(f"mcp-catalog-web-e2e/mcp-catalog-{width}-{theme}.png" for width in (1440, 390) for theme in ("light", "dark")),
    "mcp-catalog-web-e2e/mcp-editor-1440-dark.png",
    *(f"decision-web-e2e/{width}-{kind}.png" for width in (1440, 390) for kind in (
        "http-hint", "mcp-http-hint", "http-dropped-fallback", "stdio-fallback")),
)
CAPTURES = (
    *SCREENSHOTS,
    *(f"{kind}-web-e2e/trace-{width}.zip" for kind in ("resource", "decision") for width in (1440, 390)),
    "mcp-catalog-web-e2e/trace.zip",
)
EXPECTED_FILES = frozenset((*REPORTS, *LOAD, *CAPTURES))
REPORT_BYTES = 16 * 1024**2
CAPTURE_BYTES = 256 * 1024**2


def _open(root, name):
    path = root / name
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError("missing or nonregular browser evidence: " + name)
    return path.open("rb")


def _identity(report, expected):
    return type(report) is dict and all(report.get(key) == expected[key] for key in ("commit", "tree"))


def _load_case(value, expected, count):
    cleanup, fixture = value.get("cleanup"), value.get("fixture")
    rounds = value.get("rounds")
    if (type(value.get("historyCount")) is not int or value["historyCount"] != count or value.get("status") != "PASS"
            or type(fixture) is not dict or fixture.get("engine") != "postgres"
            or type(cleanup) is not dict or any(cleanup.get(key) is not True for key in
                   ("schemaDropped", "temporaryDirectoryRemoved", "serverClosed"))
            or type(cleanup.get("clientSessionsTerminated")) is not int or cleanup["clientSessionsTerminated"] != 3
            or type(rounds) is not list or len(rounds) != 6):
        raise ValueError("incomplete PostgreSQL load evidence")
    for point in rounds:
        dom = point.get("webDom") if type(point) is dict else None
        ms = dom.get("elapsedMs") if type(dom) is dict else None
        if type(point) is not dict or point.get("status") != "PASS" or type(ms) not in (int, float) or not math.isfinite(ms) or not 0 <= ms <= 1000 or dom.get("documentVisibility") != "visible":
            raise ValueError("missing real DOM load timing")
    if value != expected:
        raise ValueError("PostgreSQL load report disagrees with its scenario")


def read_exact_reports(candidate_root, pair):
    """Return digests of precisely the completeness evidence, not a visual opinion."""
    root = Path(candidate_root) / ".agent-output"
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise ValueError("preview report root must be canonical")
    paths, sums = {}, {}
    for name in (*REPORTS, *LOAD):
        with _open(root, name) as handle:
            raw = handle.read(REPORT_BYTES + 1)
        if not 0 < len(raw) <= REPORT_BYTES:
            raise ValueError("invalid browser JSON size: " + name)
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_object, parse_constant=_constant)
        if type(value) is not dict or value.get("status") != "PASS":
            raise ValueError("browser report is not PASS: " + name)
        paths[name], sums[name] = value, hashlib.sha256(raw).hexdigest()
    nonnative = set(REPORTS) - {"resource-web-e2e/report.json", "decision-web-e2e/report.json",
                                "mcp-catalog-web-e2e/report.json", REPORTS[-1]}
    if any(paths[name].get("databaseDriver") != "postgres" for name in nonnative):
        raise ValueError("browser report does not bind PostgreSQL")
    resource = paths["resource-web-e2e/report.json"]
    decision = paths["decision-web-e2e/report.json"]
    mcp = paths["mcp-catalog-web-e2e/report.json"]
    if (not _identity(resource.get("candidate"), pair) or not _identity(resource.get("candidateAfter"), pair)
            or not _identity(decision.get("candidate"), pair) or not _identity(mcp, pair)
            or any(type(v.get("fixture")) is not dict or v["fixture"].get("driver") != "postgres"
                   for v in (resource, decision, mcp))):
        raise ValueError("native browser candidate or PostgreSQL fixture identity differs")
    load = paths[REPORTS[-1]]
    scenarios = load.get("scenarios")
    if not _identity(load, pair) or load.get("engine") != "postgres" or type(scenarios) is not list or len(scenarios) != 2:
        raise ValueError("PostgreSQL load summary is incomplete")
    for count, name, scenario in zip((1000, 10000), LOAD, scenarios):
        _load_case(paths[name], scenario, count)
    for name in CAPTURES:
        sha, size = hashlib.sha256(), 0
        with _open(root, name) as handle:
            while buf := handle.read(1024**2):
                if not size and not buf.startswith(b"\x89PNG\r\n\x1a\n" if name.endswith(".png") else b"PK\x03\x04"):
                    raise ValueError("invalid browser capture type: " + name)
                size += len(buf)
                if size > CAPTURE_BYTES:
                    raise ValueError("browser capture exceeds bound: " + name)
                sha.update(buf)
        if not size:
            raise ValueError("browser capture empty: " + name)
        sums[name] = sha.hexdigest()
    return sums


def require_manifest(value):
    if (type(value) is not dict or value.keys() != EXPECTED_FILES
            or any(type(v) is not str or not re.fullmatch(r"[0-9a-f]{64}", v) for v in value.values())):
        raise ValueError("browser report manifest is incomplete")
    return value
