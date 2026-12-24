"""Offline verifier for one reviewed C1 run. No network, extraction, DB or selector.

The checked-in trust anchor is an independently reviewed snapshot of authenticated
GitHub metadata, not a platform signature. It is not supplied by the caller.
A raw successful archive is NOT a P0 receipt: the independently approved
control-obligation mapping/receipt adapter is still absent.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import zipfile

ANCHOR = Path(__file__).with_name("c1-archive-trust-anchor.json")
ANCHOR_SHA256 = "14e2dbbba7f8abd7a68e62fd45e9b9490a18bc096321eca9bfe0c00ff4e0606e"
HEX40 = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
DBS = ["boardroom_c1", "postgres", "template0", "template1"]
ENTRIES = ("c1-private-commit", "c1-private-cleanup", "c1-private-prefix")
MEMBERS = ("bootstrap-access.json", "c1/after.json", "c1/before.json",
           "c1/canary.log", "c1/guard.log", "c1/test.tap", "child-identity.json",
           "launcher-transport.json", "lifecycle.json")


class VerificationError(ValueError):
    pass


def need(condition, label):
    if not condition:
        raise VerificationError(label)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        need(key not in result, "duplicate JSON field")
        result[key] = value
    return result


def load_json(data):
    result = json.loads(data, object_pairs_hook=unique_pairs)
    need(type(result) is dict, "JSON object required")
    return result


def load_anchor():
    raw = ANCHOR.read_bytes()
    need(sha(raw) == ANCHOR_SHA256, "reviewed anchor identity changed")
    return load_json(raw)


def read_pinned_zip(directory, spec):
    """Read a regular file, compare authoritative platform bytes before parsing."""
    path = directory / spec["filename"]
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        s = os.fstat(fd)
        need(stat.S_ISREG(s.st_mode) and s.st_size == spec["zip_bytes"] <= 65536,
             "raw ZIP size or type mismatch")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            raw = handle.read(spec["zip_bytes"] + 1)
        need(len(raw) == spec["zip_bytes"] and sha(raw) == spec["zip_sha256"],
             "raw ZIP digest mismatch")
        return raw
    finally:
        os.close(fd)


def read_members(raw, mode):
    prefix = "linux-ci-isolation/" + mode + "/"
    common = ("linux-ci-isolation/final-cleanup.json",
              "maintenance-native-diagnostics/pg-fixture/receipt.json")
    expected = {prefix + name for name in MEMBERS} | set(common)
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        infos = z.infolist()
        need(len(infos) == len(expected) and {x.filename for x in infos} == expected,
             "ZIP member set mismatch")
        need(all(0 < x.file_size <= 128 * 1024 and not x.is_dir() and
                 not stat.S_ISLNK(x.external_attr >> 16) and not x.flag_bits & 1 for x in infos)
             and sum(x.file_size for x in infos) <= 512 * 1024, "ZIP expansion/type bound")
        need(z.testzip() is None, "ZIP CRC mismatch")
        # Never extract. Only exact reviewed member names are read.
        result = {name: z.read(prefix + name) for name in MEMBERS}
        result.update(final_cleanup=z.read(common[0]), fixture=z.read(common[1]))
    return result


def exact_tap(raw, spec):
    need(sha(raw) == spec["tap_sha256"], "per-mode TAP digest mismatch")
    text = raw.decode("utf-8")
    count = spec["tests"]
    counts = {"tests": count, "suites": 0, "pass": count, "fail": 0,
              "cancelled": 0, "skipped": 0, "todo": 0}
    need(text.startswith("TAP version 13\n"), "TAP framing")
    for key, value in counts.items():
        need(re.findall(r"^# " + key + r" (\d+)$", text, re.M) == [str(value)],
             "TAP summary mismatch")
    titles = [title.replace("#", r"\#") for title in spec["titles"]]
    need(re.findall(r"^# Subtest: (.*)$", text, re.M) == titles and
         len(re.findall(r"^\s*ok \d+ - ", text, re.M)) == count and
         not re.search(r"^\s*not ok ", text, re.M) and
         not re.search(r"^\s*ok .* # (?:skip|todo)\b", text, re.M | re.I), "TAP test/title mismatch")
    return {**counts, "sha256": sha(raw)}


def guard_receipt(canary_raw, guard_raw):
    canary = canary_raw.decode("ascii").splitlines()
    guard = guard_raw.decode("ascii").splitlines()
    need(len(canary) == 2 and re.fullmatch(r"startup:[1-9][0-9]*", canary[0]) is not None
         and canary[1] == canary[0].replace("startup:", "attempt:"), "guard canary mismatch")
    need(all(re.fullmatch(r"(startup|child):[1-9][0-9]*", row) is not None for row in guard),
         "SQLite guard recorded attempt or malformed log")
    startups = {r.split(":")[1] for r in guard if r.startswith("startup:")}
    children = {r.split(":")[1] for r in guard if r.startswith("child:")}
    need(bool(children) and children <= startups, "guard child evidence absent")
    return {"canary": {"attempts": 1, "records": 2},
            "guard": {"attempts": 0, "records": len(guard)}}


def verify_members(raw, anchor, mode, spec):
    m = read_members(raw, mode)
    life, child, boot, transport, pre, before, after, clean = map(
        lambda k: load_json(m[k]),
        ("lifecycle.json", "child-identity.json", "bootstrap-access.json",
         "launcher-transport.json", "fixture", "c1/before.json", "c1/after.json", "final_cleanup"))
    need(all(x["candidate"] == anchor["head"] and x["tree"] == anchor["tree"]
             and x["entry"] == mode for x in (life, child, boot)), "source or mode mismatch")
    need(life["source_snapshot"] == {"tracked_blobs": 1625, "all_blob_ids_and_modes_match": True},
         "source snapshot mismatch")
    need(set(life["archives"]) == {"source.tar", "dependencies.tar", "pg-tools.tar"} and
         all(type(v) is str and HEX64.fullmatch(v) for v in life["archives"].values()),
         "reported transport identities missing")
    need(life["command_exit"] == life["exit_code"] == 0 and life["errors"] == [] and
         life["setup_complete"] is True and life["cleanup_complete"] is True and
         life["product_entry_status"] == "exec_attempted" and life["cleanup_only"] is False,
         "lifecycle unsuccessful")
    for run in (life["execution"], transport):
        need(run["returncode"] == 0 and run["timed_out"] is False and run["signal"] is None
             and run["reaped"] is True, "process result unsuccessful")
    identity = life["identity"]
    need(child["scope"] == "PARTIAL_PG" and type(identity["uid"]) is int and identity["uid"] > 0
         and type(identity["gid"]) is int and identity["gid"] > 0 and identity["private_mode"] == "0700"
         and child["uid"] == [identity["uid"]] * 4 and child["gid"] == [identity["gid"]] * 4
         and child["groups"] == [] and child["no_new_privs"] == 1
         and set(child["capabilities"]) == {"CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"}
         and all(x == "0000000000000000" for x in child["capabilities"].values())
         and child["complete_proc"] is True and child["supervisor_visible"] is True
         and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", child["boot_id"]),
         "nonroot isolation identity mismatch")
    need(boot["status"] == "PASS" and boot["errors"] == [] and
         boot["observer_uid"] == identity["uid"] and boot["observer_gid"] == identity["gid"],
         "bootstrap access mismatch")
    probes = {x["label"]: x for x in boot["probes"]}
    need(set(probes) == {"node-version", "native-dependency", "postgres", "initdb", "pg_ctl",
                         "pg_dump", "pg_restore", "psql"} and len(probes) == len(boot["probes"])
         and all(x["exit_code"] == 0 for x in probes.values())
         and probes["node-version"]["stdout"].strip() == "v24.22.3"
         and probes["native-dependency"]["stdout"].strip() == "native dependency loaded"
         and all("PostgreSQL) 16.15" in probes[k]["stdout"] for k in
                 ("postgres", "initdb", "pg_ctl", "pg_dump", "pg_restore", "psql")),
         "bootstrap probe identity mismatch")
    need(clean == {"run_id": anchor["run_id"], "attempt": anchor["run_attempt"],
                   "checked_entries": list(ENTRIES), "errors": [], "status": "PASS"},
         "final cleanup receipt mismatch")
    cleanup = life["cleanup"]
    need(cleanup["remaining_processes"] == [] and cleanup["account_removed"] is True and
         cleanup["group_removed"] is True and set(cleanup["removed_paths"]) == {"work", "home", "tmp", "npm-cache"}
         and cleanup["process_cleanup"]["remaining"] == [] and cleanup["process_cleanup"]["errors"] == [],
         "owned cleanup incomplete")
    rd = pre["readback"]
    need(pre["status"] == "PASS" and pre["role"] == "read-only-owned-c1-service-preflight" and
         pre["stage"] == "complete" and pre["ports"] == ["0.0.0.0:55432", "[::]:55432"]
         and rd["serverVersionNum"] == 160016 and rd["autovacuum"] == "off"
         and rd["fsync"] == "on" and rd["maxPreparedTransactions"] == 8 and rd["readOnly"] == "on",
         "private PostgreSQL preflight mismatch")
    expected = {"status": "PASS", "systemIdentifier": rd["systemIdentifier"],
                "postmasterStartedAt": rd["postmasterStartedAt"], "database": "boardroom_c1",
                "user": "boardroom", "otherClients": 0, "prepared": 0, "databases": DBS}
    need(rd["database"] == "boardroom_c1" and rd["user"] == "boardroom" and
         re.fullmatch(r"[0-9]{1,24}", rd["systemIdentifier"]) and bool(rd["postmasterStartedAt"])
         and before == {**expected, "phase": "before"} and after == {**expected, "phase": "after"},
         "PostgreSQL service before/after mismatch")
    tap = exact_tap(m["c1/test.tap"], spec)
    guards = guard_receipt(m["c1/canary.log"], m["c1/guard.log"])
    need(life["c1"] == {"scope": "PARTIAL_PG", "path": spec["test_path"], "tap": tap,
                      **guards, "service": {"before": before, "after": after}}, "C1 lifecycle evidence mismatch")
    return {"mode": mode, "artifact_id": spec["artifact_id"], "job_id": spec["job_id"],
            "zip_sha256": spec["zip_sha256"], "zip_bytes": spec["zip_bytes"], "zip_crc": "PASS",
            "test_path": spec["test_path"], "tap": tap, **guards, "cleanup": "PASS",
            "service_id": rd["systemIdentifier"], "boot_id": child["boot_id"],
            "reported_archive_sha256": life["archives"]}


def git_bytes(repo, *args):
    # Exact object IDs only, no remote or lazy fetching. Deny every Git
    # transport protocol as defense in depth even on older Git versions.
    # Ignore replace refs and ambient Git config/credentials.
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LC_ALL": "C",
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""}
    p = subprocess.run(["git", "--no-replace-objects", "-C", str(repo), *args],
                       env=env, capture_output=True, timeout=30)
    need(p.returncode == 0, "offline Git object read failed")
    return p.stdout


def git_read(repo, *args):
    return git_bytes(repo, *args).decode("ascii").strip()


OBJECT_LIMITS = {"commit": 1024 * 1024, "tree": 4 * 1024 * 1024, "blob": 4 * 1024 * 1024}


def checked_object(repo, oid, kind):
    """Prove the requested Git object's bytes, not merely ls-tree metadata."""
    need(type(oid) is str and HEX40.fullmatch(oid) is not None and kind in OBJECT_LIMITS,
         "Git object identity invalid")
    need(git_read(repo, "cat-file", "-t", oid) == kind, "exact " + kind + " object required")
    size = git_read(repo, "cat-file", "-s", oid)
    need(re.fullmatch(r"[0-9]{1,10}", size) is not None and int(size) <= OBJECT_LIMITS[kind],
         "Git object size bound")
    raw = git_bytes(repo, "cat-file", kind, oid)
    need(len(raw) == int(size), "Git object size mismatch")
    header = (kind + " " + str(len(raw))).encode("ascii") + b"\0"
    need(hashlib.sha1(header + raw).hexdigest() == oid, "Git object digest mismatch")
    return raw


def tree_entries(raw):
    """Parse verified raw Git SHA-1 tree bytes, retain exact modes and IDs."""
    rows = {}
    pos = 0
    while pos < len(raw):
        space = raw.find(b" ", pos)
        stop = raw.find(b"\0", space + 1)
        need(pos < space < stop and stop + 21 <= len(raw), "Git tree framing")
        mode, name = raw[pos:space], raw[space+1:stop]
        need(mode in (b"40000", b"100644", b"100755", b"120000", b"160000")
             and name not in (b"", b".", b"..") and b"/" not in name and name not in rows,
             "Git tree entry invalid")
        rows[name] = (mode, raw[stop+1:stop+21].hex())
        pos = stop + 21
    return rows


def verify_pins(repo, target, anchor):
    need(type(target) is str and HEX40.fullmatch(target) is not None, "target must be an exact commit SHA")
    pins = anchor["source_pins"]
    need(len(pins) == 42, "reviewed pin count mismatch")
    trees, verified_blobs = {}, set()
    def tree(oid):
        if oid not in trees:
            trees[oid] = tree_entries(checked_object(repo, oid, "tree"))
        return trees[oid]
    def check(commit):
        raw = checked_object(repo, commit, "commit")
        first = raw.split(b"\n", 1)[0]
        need(re.fullmatch(rb"tree [0-9a-f]{40}", first) is not None, "commit tree identity invalid")
        root = first[5:].decode("ascii")
        modes = {}
        for path, expected in pins.items():
            parts = path.encode("utf-8").split(b"/")
            need(all(part not in (b"", b".", b"..") for part in parts), "reviewed pin path invalid")
            current = root
            for part in parts[:-1]:
                node = tree(current).get(part)
                need(node is not None and node[0] == b"40000", "bounded source/dependency path missing")
                current = node[1]
            node = tree(current).get(parts[-1])
            need(node is not None and node[0] in (b"100644", b"100755"), "source pin object invalid")
            mode, oid = node
            need(oid == expected, "bounded source/dependency pin mismatch")
            if oid not in verified_blobs:
                checked_object(repo, oid, "blob")
                verified_blobs.add(oid)
            modes[path] = mode
        return root, modes
    historical_tree, historical_modes = check(anchor["head"])
    need(historical_tree == anchor["tree"], "historical tested tree mismatch")
    target_tree, target_modes = check(target)
    need(historical_modes == target_modes, "source pin mode changed")
    return {"historical_tree": historical_tree, "target_commit": target,
            "target_tree": target_tree, "bounded_pins": len(pins),
            "unique_blob_objects_verified": len(verified_blobs),
            "tree_objects_verified": len(trees), "modes_match": True, "status": "PASS"}


def verify(directory, repo, target):
    anchor = load_anchor()
    pins = verify_pins(repo, target, anchor)
    results = []
    for mode in ENTRIES:
        spec = anchor["entries"][mode]
        results.append(verify_members(read_pinned_zip(directory, spec), anchor, mode, spec))
    need(len({r["boot_id"] for r in results}) == len({r["service_id"] for r in results}) ==
         len({r["artifact_id"] for r in results}) == len({r["zip_sha256"] for r in results}) ==
         len({r["tap"]["sha256"] for r in results}) == 3, "distinct C1 receipt identity required")
    return {"schema": "boardroom-c1-offline-verification/v1",
            "status": "VERIFIED_RAW_NOT_QUALIFIED", "scope": "PARTIAL_PG",
            "run_id": anchor["run_id"], "run_attempt": anchor["run_attempt"], "tested_head": anchor["head"],
            "pins": pins, "entries": results, "ledger_receipts": None,
            "qualification_blockers": [
                "Independent control-obligation IDs/destination mapping and reviewed receipt adapter are absent; raw archives do not bind a P0 cohort/control digest.",
                "Transport source/dependency/tool archive SHA values are reported by trusted lifecycle, but those tar bodies are not in these ZIPs.",
                "Trust anchor is a reviewed authenticated API snapshot, not a live platform signature or runtime qualification."
            ], "execution": "NOT_RUN"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive-dir", type=Path, required=True)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--target", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.archive_dir, args.repo, args.target), sort_keys=True))
        return 0
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "VERIFICATION_FAILED", "kind": type(error).__name__}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
