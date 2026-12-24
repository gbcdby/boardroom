"""Derive bounded C1 evidence offline from the one reviewed map and raw archives.

This is not a receipt-import endpoint, selector, supervisor or new test run.
The envelope records the *derived* binding separately from raw provenance;
the old P0 receipt schema alone cannot carry that provenance.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import zipfile

SPEC = importlib.util.spec_from_file_location(
    "c1_raw_verifier", Path(__file__).with_name("verify-c1-archived-receipts.py"))
raw = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(raw)

# Independent REQ/STD review accepted exactly this artifact and control digest.
# The external JSON is evidence, not supplied authority. No arbitrary map accepted.
MAP_SHA256 = "27071717467fb49080c5a89b83b5e0b014b8100012087c97e925c73fb3fd0625"
MAP_BYTES = 36442
CONTROLS_SHA256 = "b26f03e25c5ed217eba4e0935e5a6bc3816b2c8d6a053211d9becc47119d6e9b"
HISTORICAL = "tests/00-maintenance-capture-failures-sqlite.test.ts"
HISTORICAL_BLOB = "3906ac78df82f864a409274de5ba7d7536c5a3af"
COUNTS = {"c1-private-commit": (5, 4), "c1-private-cleanup": (5, 4),
          "c1-private-prefix": (9, 7)}


def compact_digest(value):
    # Mirrors P0 JSON.stringify on these ASCII-only digest inputs.
    return raw.sha(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def read_map(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        raw.need(stat.S_ISREG(st.st_mode) and st.st_size == MAP_BYTES, "reviewed map size or type")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            data = handle.read(MAP_BYTES + 1)
        raw.need(len(data) == MAP_BYTES and raw.sha(data) == MAP_SHA256, "reviewed map digest")
    finally:
        os.close(fd)
    m = raw.load_json(data)
    controls = sorted(({k: c[k] for k in ("id", "lane", "path", "mode")}
                       for c in m["controls"]), key=lambda c: c["id"])
    raw.need(len(controls) == 30 and len({c["id"] for c in controls}) == 30 and
             m["controlsSha256"] == compact_digest(controls) == CONTROLS_SHA256,
             "reviewed control digest")
    return m, controls


def historical_pin(repo, commit):
    # Unlike the live 42-pin verifier, the legacy wrapper is a logical
    # disposition only; verify its actual bytes/mode without executing it.
    first = raw.checked_object(repo, commit, "commit").split(b"\n", 1)[0]
    raw.need(re.fullmatch(rb"tree [0-9a-f]{40}", first) is not None, "commit root")
    oid = first[5:].decode("ascii")
    for part in HISTORICAL.split("/")[:-1]:
        mode, oid = raw.tree_entries(raw.checked_object(repo, oid, "tree"))[part.encode()]
        raw.need(mode == b"40000", "historical parent tree")
    mode, oid = raw.tree_entries(raw.checked_object(repo, oid, "tree"))[HISTORICAL.split("/")[-1].encode()]
    raw.need(mode in (b"100644", b"100755") and oid == HISTORICAL_BLOB, "historical source pin")
    raw.checked_object(repo, oid, "blob")
    return mode


def tap_leaves(data):
    """Only the exact pinned Node TAP format is accepted; parent rows aren't leaves."""
    rows = []
    parent = None
    children = []
    pending = None
    for line in data.decode("utf-8").splitlines():
        m = re.fullmatch(r"( {0}| {4})# Subtest: (.+)", line)
        if m:
            depth, title = len(m[1]), m[2].replace(r"\#", "#")
            if depth == 0:
                raw.need(parent is None and pending is None, "unclosed TAP parent")
                parent, children = title, []
            else:
                raw.need(parent is not None and pending is None, "TAP child outside parent")
                pending = title
            continue
        m = re.fullmatch(r"( {0}| {4})ok [1-9][0-9]* - (.+)", line)
        if m:
            depth, title = len(m[1]), m[2].replace(r"\#", "#")
            if depth == 4:
                raw.need(parent is not None and pending == title, "TAP child title mismatch")
                children.append((parent, title))
                pending = None
            else:
                raw.need(parent == title and pending is None, "TAP parent title mismatch")
                rows.extend(children or [(parent,)])
                parent = None
    raw.need(parent is None and pending is None and len(rows) == len(set(rows)), "unclosed or duplicated TAP leaf")
    return rows


def normalize(directory, repo, target, map_path):
    m, controls = read_map(map_path)
    # Reauthenticate all three exact raw archives and all 42 historical/current
    # Git object bytes + modes before deriving any envelope.
    verified = raw.verify(directory, repo, target)
    anchor = raw.load_anchor()
    raw.need(verified["status"] == "VERIFIED_RAW_NOT_QUALIFIED" and verified["scope"] == "PARTIAL_PG"
             and verified["ledger_receipts"] is None and verified["execution"] == "NOT_RUN",
             "raw verification status")
    raw.need(m["source"]["tested_head"] == anchor["head"] and
             m["source"]["tested_tree"] == anchor["tree"], "map tested identity")
    raw.need(historical_pin(repo, anchor["head"]) == historical_pin(repo, target), "historical source mode changed")
    reviewed = m["source"]["six_reviewed_blobs_identical"]
    raw.need(len(reviewed) == 6 and reviewed[HISTORICAL] == HISTORICAL_BLOB and
             all(anchor["source_pins"][p] == oid for p, oid in reviewed.items() if p != HISTORICAL),
             "map source dependencies")
    raw.need(m["raw"]["run_id"] == anchor["run_id"] and
             m["raw"]["run_attempt"] == anchor["run_attempt"], "map run identity")

    paths = {e["test_path"] for e in verified["entries"]}
    deps = {p: oid for p, oid in anchor["source_pins"].items() if p not in paths}
    raw.need(len(paths) == 3 and len(deps) == 39, "fixed dependency set")
    envelopes = []
    seen = set()
    historical = [c for c in controls if c["lane"] == "historical"]
    raw.need(len(historical) == 15 and all(c["path"] == HISTORICAL and c["mode"] == "historical" for c in historical),
             "historical mapping")
    for entry in verified["entries"]:
        mode, path = entry["mode"], entry["test_path"]
        expected, leaves = COUNTS[mode]
        spec = anchor["entries"][mode]
        mapped = m["raw"]["entries"][mode.removeprefix("c1-private-")]
        raw.need(all(mapped[k] == entry[k] for k in ("artifact_id", "job_id", "zip_sha256", "zip_bytes")) and
                 mapped["tap_sha256"] == entry["tap"]["sha256"] and mapped["tap_tests"] == expected and
                 mapped["leaf_controls"] == leaves, "map raw archive identity")
        # Read and hash the *same fixed ZIP bytes* again, not an externally
        # submitted extracted TAP, and recheck the complete raw verifier.
        zip_bytes = raw.read_pinned_zip(directory, spec)
        members = raw.read_members(zip_bytes, mode)
        raw.need(raw.verify_members(zip_bytes, anchor, mode, spec) == entry, "raw verification changed")
        observed = tap_leaves(members["c1/test.tap"])
        rows = [r for r in m["current_evidence"] if r["mode"] == mode]
        ids = sorted(c["id"] for c in controls if c["lane"] == "current" and c["mode"] == mode and c["path"] == path)
        raw.need(len(rows) == len(ids) == len(observed) == leaves and
                 sorted(r["id"] for r in rows) == ids and
                 all(r["path"] == path and r["evidence_status"] == "ACTUAL_PASS_BOUNDED_LEAF" for r in rows) and
                 [tuple(r["tap_path"]) for r in rows] == observed and not seen.intersection(ids),
                 "exact reviewed TAP leaf mapping")
        seen.update(ids)
        file = {"path": path, "blob": anchor["source_pins"][path], "dependencies": deps,
                "controls": ids, "tests": expected}
        binding = compact_digest({"id": mode, "mode": mode, "files": [{
            **file, "dependencies": sorted(deps.items())}]})
        receipt = {"mode": mode, "bindingSha256": binding, "tree": anchor["tree"],
                   "tapSha256": entry["tap"]["sha256"],
                   "files": [{"path": path, "tests": expected, "passed": expected, "failed": 0,
                              "skipped": 0, "cancelled": 0, "todo": 0}],
                   "artifact": {"runId": anchor["run_id"], "runAttempt": anchor["run_attempt"],
                                "artifactId": entry["artifact_id"], "artifactSha256": entry["zip_sha256"],
                                "head": anchor["head"]}}
        envelopes.append({"cohort": {"id": mode, "mode": mode, "files": [file], "receipt": receipt},
                          "provenance": {"kind": "DERIVED_FROM_REVIEWED_ARCHIVE_NOT_RAW_BINDING",
                                         "map_sha256": MAP_SHA256, "controls_sha256": CONTROLS_SHA256,
                                         "trust_anchor_sha256": raw.ANCHOR_SHA256, "job_id": entry["job_id"],
                                         "zip_bytes": entry["zip_bytes"], "tap_leaf_count": leaves,
                                         "raw": entry},
                          "requiresSupervisor": True, "executionPolicy": "NOT_EXECUTABLE", "invocations": []})
    raw.need(len(seen) == 15 and seen == {c["id"] for c in controls if c["lane"] == "current"}, "current controls incomplete")
    return {"schema": "boardroom-c1-offline-normalized-evidence/v1",
            "status": "DERIVED_ARCHIVED_EVIDENCE", "scope": "PARTIAL_PG", "execution": "NOT_RUN",
            "review": {"map_sha256": MAP_SHA256, "controls_sha256": CONTROLS_SHA256,
                       "decision": "INDEPENDENT_REQ_STD_PASS_EXACT_MAP"},
            "source": verified["pins"], "bounded_historical_logical_pin": HISTORICAL_BLOB,
            "reviewed_controls": controls, "derived_envelopes": envelopes,
            "historical": {"status": "HISTORICAL_NOT_RUN", "controls": historical},
            "limitations": ["P0 receipt body alone does not retain reviewed-map provenance; do not import it as trusted JSON.",
                            "Only this offline process reauthenticates the raw evidence; no generic callback or live selector.",
                            "Reported archive tar hashes are not delivered tar bodies; bounded pins are not transitive closure.",
                            "No complete AC, full CI, fresh execution or supervisor authorization."]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive-dir", type=Path, required=True)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--map", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(normalize(args.archive_dir, args.repo, args.target, args.map), sort_keys=True))
        return 0
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "NORMALIZATION_FAILED", "kind": type(error).__name__}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
