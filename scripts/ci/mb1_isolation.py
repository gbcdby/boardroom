"""Fixed, synthetic-only external isolation capability gate. No DB or guest."""
from __future__ import annotations

import json
import os
import platform
import re
import socket
import stat
import struct
import subprocess
import sys
import time
import uuid
from pathlib import Path

# Official Docker library published platform manifest/config, single 2,210,832B
# compressed layer. Never use a mutable tag, Node/dev/DB image or another arch.
# https://raw.githubusercontent.com/docker-library/repo-info/master/repos/busybox/remote/1.37.0-glibc.md
IMAGE = "docker.io/library/busybox@sha256:aa0fa572d0630601cc88d8f42cd617c4703cef2448bef4a1dbfdcd7c64c39e8a"
IMAGE_ID = "sha256:6829467b9c16a1c6e24da47133fdfd63f0a297a39d39e3d642c3454b2d03ceb2"
LABEL = "boardroom.mb1.synthetic"
PROBE = r'''
set -eu
export LC_ALL=C
deny() { printf 'MB1_SYNTHETIC_DENIED:%s\n' "$1" >&2; exit 91; }
field() { awk -v key="$1:" '$1==key { $1=""; sub(/^[ \t]+/,""); gsub(/[ \t]+/," "); sub(/ $/,""); print; found++ } END{if(found!=1)exit 1}' "/proc/$$/status"; }
expect() { code=$1; expected=$2; shift 2; actual=$("$@" 2>/dev/null) || deny "$code"; test "$actual" = "$expected" || deny "$code"; }
expect uid '1000 1000 1000 1000' field Uid
expect gid '1000 1000 1000 1000' field Gid
groups=$(field Groups 2>/dev/null) || deny groups-read
test -z "$groups" || deny groups-nonempty
for cap in CapInh CapPrm CapEff CapBnd CapAmb; do expect "$cap" 0000000000000000 field "$cap"; done
expect no-new-privs 1 field NoNewPrivs
expect seccomp 2 field Seccomp
expect network-interfaces lo ls -1 /sys/class/net
route_count=$({ wc -l < /proc/net/route | tr -d ' '; } 2>/dev/null) || deny ipv4-routes
test "$route_count" = 1 || deny ipv4-routes
awk 'NF && $NF!="lo" {bad=1} END {exit bad}' /proc/net/ipv6_route 2>/dev/null || deny ipv6-routes
awk '$5=="/" && $6 ~ /(^|,)ro(,|$)/ {found++} END{exit found!=1}' /proc/self/mountinfo 2>/dev/null || deny root-mount
awk '$5=="/scratch" && $6 ~ /(^|,)rw(,|$)/ && $6 ~ /(^|,)nosuid(,|$)/ && $6 ~ /(^|,)nodev(,|$)/ && $6 ~ /(^|,)noexec(,|$)/ && / - tmpfs / {found++} END{exit found!=1}' /proc/self/mountinfo 2>/dev/null || deny scratch-mount
expect scratch-owner '1000:1000:700' stat -c '%u:%g:%a' /scratch
scratch_kb=$({ df -k /scratch | awk 'NR==2 {print $2}'; } 2>/dev/null) || deny scratch-size
test "$scratch_kb" = 8192 || deny scratch-size
expect memory-max 134217728 cat /sys/fs/cgroup/memory.max
expect swap-max 0 cat /sys/fs/cgroup/memory.swap.max
expect pids-max 16 cat /sys/fs/cgroup/pids.max
expect cpu-max '50000 100000' cat /sys/fs/cgroup/cpu.max
if (set -C; : > /mb1-synthetic-root-forbidden) 2>/dev/null; then deny root-write; fi
expect scratch-not-empty-before '' ls -A /scratch
trap 'rm -f /scratch/size-canary 2>/dev/null || deny scratch-cleanup' EXIT
if err=$(dd if=/dev/zero of=/scratch/size-canary bs=1048576 count=9 2>&1); then deny scratch-overflow; fi
case "$err" in *"No space left on device"*) ;; *) deny scratch-enospc ;; esac
expect scratch-written-size 8388608 stat -c '%s' /scratch/size-canary
rm /scratch/size-canary 2>/dev/null || deny scratch-cleanup
expect scratch-not-empty-after '' ls -A /scratch
trap - EXIT
printf '%s\n' 'MB1_SYNTHETIC_ISOLATION_PASS uid=1000 gid=1000 groups=empty caps=zero nnp=1 seccomp=2 net=lo root=ro tmpfs=8388608 memory=134217728 swap=0 pids=16 cpu=50000:100000'
if test "$1" = blocked; then
  sh -c 'sleep 600 & printf "MB1_SYNTHETIC_DESCENDANT:%s:%s\n" "$$" "$!"; wait' &
  wait
fi
'''
MARKER = "MB1_SYNTHETIC_ISOLATION_PASS uid=1000 gid=1000 groups=empty caps=zero nnp=1 seccomp=2 net=lo root=ro tmpfs=8388608 memory=134217728 swap=0 pids=16 cpu=50000:100000"


DENIALS = frozenset((
    "uid", "gid", "groups-read", "groups-nonempty",
    "CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb",
    "no-new-privs", "seccomp", "network-interfaces", "ipv4-routes", "ipv6-routes",
    "root-mount", "scratch-mount", "scratch-owner", "scratch-size",
    "memory-max", "swap-max", "pids-max", "cpu-max", "root-write",
    "scratch-not-empty-before", "scratch-overflow", "scratch-enospc",
    "scratch-written-size", "scratch-cleanup", "scratch-not-empty-after",
))


def observed_state(state):
    # State.Error can carry provider details. Record only its presence.
    need(type(state) is dict and type(state.get("Running")) is bool and
         type(state.get("Pid")) is int and state["Pid"] >= 0 and
         type(state.get("ExitCode")) is int and 0 <= state["ExitCode"] <= 255 and
         type(state.get("OOMKilled")) is bool and type(state.get("Error")) is str,
         "container-state-shape")
    return {k: state[k] for k in ("Running","Pid","ExitCode","OOMKilled")} | {
        "error_present":bool(state["Error"])}


def observe_logs(rec, logs):
    # Only fixed protocol output may be preserved, never arbitrary process
    # stderr/stdout (including unexpected utility diagnostics).
    size = len(logs.stdout.encode()) + len(logs.stderr.encode())
    rec["log_bytes"] = size
    need(size <= 8192, "synthetic-log-budget")
    lines = logs.stdout.splitlines()
    known = (not lines or lines == [MARKER] or
             (len(lines)==2 and lines[0]==MARKER and
              re.fullmatch(r"MB1_SYNTHETIC_DESCENDANT:[1-9][0-9]*:[1-9][0-9]*",lines[1])))
    rec["stdout"] = logs.stdout if known else "UNRECOGNIZED"
    match = re.fullmatch(r"MB1_SYNTHETIC_DENIED:([A-Za-z0-9-]+)\n", logs.stderr)
    denial = match[1] if match and match[1] in DENIALS else None
    rec["stderr"] = logs.stderr if denial else ("UNRECOGNIZED" if logs.stderr else "")
    return denial


def terminal_failure(rec, code, denial, fallback):
    # An unexpected, absent or spoofed marker never converts a failure into
    # success. A known denial is contextual only at the fixed exit code.
    if code == 91 and denial:
        rec["denial"] = denial
    raise GateFailure(fallback)


# Only explicitly enumerated internal gate diagnostics can reach a receipt.
GATE_LABELS = frozenset((
    "ambient-docker-configuration",
    "blocked-actor-exited",
    "blocked-control-stderr",
    "blocked-terminal-logs",
    "case-not-complete",
    "cgroup-events-shape",
    "cgroup-membership",
    "cgroup-not-directory",
    "cgroup-path-relocated",
    "cgroup-residue-or-replaced",
    "cleanup-ownership-unknown",
    "cleanup-residue-or-unknown",
    "cleanup-running",
    "container-id",
    "container-id-changed",
    "container-inspect-shape",
    "container-isolation-config",
    "container-owner-unknown",
    "container-resource-config",
    "container-state-shape",
    "container-terminal-state",
    "descendant-host-binding",
    "descendant-marker-missing",
    "descendant-parent-binding",
    "descendant-residue",
    "descendants-changed-before-kill",
    "docker-create-failed",
    "docker-empty-config",
    "docker-image-failed",
    "docker-inspect-failed",
    "docker-kill-failed",
    "docker-logs-failed",
    "docker-output-budget",
    "docker-pull-failed",
    "docker-rm-failed",
    "docker-start-failed",
    "docker-top-failed",
    "docker-version-failed",
    "docker-wait-failed",
    "docker-x64-version-required",
    "external-mount",
    "fixed-receipt-only",
    "foreign-cgroup",
    "host-container-pid",
    "host-observation-budget",
    "host-observation-mount-changed",
    "hosted-job-identity",
    "image-identity",
    "image-manifest-binding",
    "isolation-facts-missing",
    "linux-x64-required",
    "local-docker-binding-changed",
    "local-docker-peer-identity",
    "local-docker-socket",
    "marker-pid-binding",
    "marker-pid-identity",
    "observed-process-still-present",
    "proc-birth-changed",
    "proc-cgroup-v2",
    "proc-host-pid",
    "proc-stat-shape",
    "proc-status-identity",
    "proc-status-shape",
    "receipt-path",
    "synthetic-control-failed",
    "synthetic-deadline",
    "synthetic-log-budget",
    "synthetic-mode",
    "synthetic-readiness-deadline",
    "task-tmpfs-config",
    "timeout-exit",
    "top-budget",
    "top-duplicate",
    "top-header",
    "top-process-count",
    "top-row",
    "unexpected-normal-output",
    "worker-exited-before-timeout",
))


class GateFailure(RuntimeError):
    def __init__(self, label):
        self.label = label if type(label) is str and label in GATE_LABELS else "unclassified"
        super().__init__(self.label)


def safe_error(error):
    if type(error) is GateFailure and type(error.label) is str and error.label in GATE_LABELS:
        return error.label
    return "unclassified"


def need(ok, label):
    if not ok:
        raise GateFailure(label)


DOCKER_SOCKET = Path("/run/docker.sock")
DOCKER_HOST = "unix:///run/docker.sock"
DOCKER_BIN = "/usr/bin/docker"
# Fixed local daemon; do not inherit configuration, credential helpers,
# proxies, TLS or context selection from a caller.
DOCKER_ENV = {"PATH":"/usr/bin:/bin", "LC_ALL":"C", "HOME":"/nonexistent",
              "DOCKER_CONFIG":"/nonexistent"}
_DAEMON = None


def socket_identity():
    st = DOCKER_SOCKET.lstat()
    need(stat.S_ISSOCK(st.st_mode) and st.st_uid == 0 and
         not st.st_mode & stat.S_IWOTH, "local-docker-socket")
    return st.st_dev, st.st_ino


def local_daemon():
    need(not any(k.startswith("DOCKER_") for k in os.environ),
         "ambient-docker-configuration")
    need(not Path("/nonexistent").exists() and
         not Path("/nonexistent").is_symlink(), "docker-empty-config")
    before = socket_identity()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        peer.settimeout(2)
        peer.connect(str(DOCKER_SOCKET))
        pid, uid, gid = struct.unpack("3i", peer.getsockopt(
            socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    need(pid > 0 and uid == 0 and socket_identity() == before,
         "local-docker-peer-identity")
    return (*before, pid, uid, gid)


def docker(*args, check=True, timeout=10):
    need(_DAEMON is not None and local_daemon() == _DAEMON,
         "local-docker-binding-changed")
    result = subprocess.run([DOCKER_BIN, "--host", DOCKER_HOST, *args],
                            capture_output=True, text=True, timeout=timeout,
                            env=DOCKER_ENV)
    need(local_daemon() == _DAEMON, "local-docker-binding-changed")
    need(len(result.stdout) + len(result.stderr) <= 2 * 1024 * 1024, "docker-output-budget")
    if check:
        need(result.returncode == 0, "docker-" + args[0] + "-failed")
    return result


def absent(result, ref):
    # A daemon/network error is not proof of absence. Require exact target
    # and Docker's no-such-object/container diagnostic.
    return result.returncode != 0 and any(
        result.stderr.strip().endswith(prefix + ref)
        for prefix in ("No such object: ", "No such container: "))


def create_args(name, label, mode):
    need(mode in ("normal", "blocked"), "synthetic-mode")
    return ["create", "--pull=never", "--name", name, "--label", LABEL+"="+label,
            "--network", "none", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges=true", "--user", "1000:1000",
            "--memory", "128m", "--memory-swap", "128m", "--cpus", ".5",
            "--pids-limit", "16", "--ipc", "none",
            "--tmpfs", "/scratch:rw,nosuid,nodev,noexec,size=8m,mode=0700,uid=1000,gid=1000",
            "--log-driver", "local", "--log-opt", "max-size=1m", "--log-opt", "max-file=1",
            "--log-opt", "compress=false", "--entrypoint", "/bin/sh",
            IMAGE_ID, "-c", PROBE, "mb1-synthetic", mode]


def own(ref, label, name):
    row = json.loads(docker("inspect", ref).stdout)
    need(type(row) is list and len(row) == 1, "container-inspect-shape")
    obj = row[0]
    need(re.fullmatch(r"[0-9a-f]{64}", obj["Id"]) and obj["Image"] == IMAGE_ID and
         obj["Name"] == "/" + name and obj["Config"]["Labels"].get(LABEL) == label,
         "container-owner-unknown")
    if re.fullmatch(r"[0-9a-f]{64}", ref):
        need(obj["Id"] == ref, "container-id-changed")
    return obj


def check_config(obj):
    c = obj["HostConfig"]
    need(c["NetworkMode"] == "none" and c["ReadonlyRootfs"] is True and c["Privileged"] is False and
         not c["Binds"] and not c["Devices"] and not c["PortBindings"] and not c["VolumesFrom"] and
         c["PidMode"] == "" and c["IpcMode"] == "none", "container-isolation-config")
    need(c["Memory"] == c["MemorySwap"] == 134217728 and c["PidsLimit"] == 16 and
         c["NanoCpus"] == 500000000 and c["CapDrop"] == ["ALL"] and
         c["SecurityOpt"] == ["no-new-privileges=true"] and obj["Config"]["User"] == "1000:1000",
         "container-resource-config")
    need(not [m for m in obj["Mounts"] if m["Type"] != "tmpfs"], "external-mount")
    need(c["Tmpfs"] == {"/scratch": "rw,nosuid,nodev,noexec,size=8m,mode=0700,uid=1000,gid=1000"},
         "task-tmpfs-config")


def prepare_image():
    need(platform.system() == "Linux" and platform.machine() == "x86_64", "linux-x64-required")
    version = docker("version", "--format", "{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}").stdout.strip()
    match = re.fullmatch(r"(linux/amd64) ([0-9]+\.[0-9]+\.[0-9]+)([-+][A-Za-z0-9.]+)?",version)
    need(match is not None and len(version)<=80, "docker-x64-version-required")
    daemon, server_version, suffix = match.groups()
    # Only this independently reviewable small synthetic image; no target
    # package acquisition, no tag fallback and no daemon configuration.
    query = docker("image", "inspect", IMAGE, check=False)
    if query.returncode:
        docker("pull", "--platform", "linux/amd64", IMAGE, timeout=45)
        query = docker("image", "inspect", IMAGE)
    rows = json.loads(query.stdout)
    need(len(rows) == 1 and rows[0]["Id"] == IMAGE_ID and rows[0]["Os"] == "linux" and
         rows[0]["Architecture"] == "amd64", "image-identity")
    digests = rows[0].get("RepoDigests") or []
    need(any(d in (IMAGE, IMAGE.removeprefix("docker.io/library/"), IMAGE.removeprefix("docker.io/"))
             for d in digests), "image-manifest-binding")
    return {"daemon":daemon, "server_version":server_version, "server_version_suffix_present":suffix is not None, "image":IMAGE, "image_id":IMAGE_ID}


def parse_logs(text, mode):
    need(len(text.encode()) <= 8192, "synthetic-log-budget")
    lines = text.splitlines()
    need(lines and lines[0] == MARKER, "isolation-facts-missing")
    if mode == "normal":
        need(lines == [MARKER], "unexpected-normal-output")
    else:
        need(len(lines) == 2 and re.fullmatch(r"MB1_SYNTHETIC_DESCENDANT:[1-9][0-9]*:[1-9][0-9]*", lines[1]),
             "descendant-marker-missing")
    return lines


def parse_top(text):
    need(len(text.encode()) <= 8192, "top-budget")
    rows = text.splitlines()
    need(bool(rows) and rows[0].split() in (["PID","PPID","COMMAND"],
         ["PID","PPID","COMM"]), "top-header")
    result = {}
    for row in rows[1:]:
        fields = row.split()
        need(len(fields) == 3 and re.fullmatch(r"[1-9][0-9]*", fields[0]) and
             re.fullmatch(r"0|[1-9][0-9]*", fields[1]) and
             fields[2] in ("sh", "sleep"), "top-row")
        pid, ppid = map(int, fields[:2])
        need(pid not in result, "top-duplicate")
        result[pid] = (ppid, fields[2])
    need(len(result) == 3, "top-process-count")
    return result


def read_small(path):
    with path.open("rb") as f:
        data = f.read(16385)
    need(len(data) <= 16384, "host-observation-budget")
    return data.decode("ascii")


def birth(pid):
    text = read_small(Path("/proc")/str(pid)/"stat")
    # Field 2 may contain spaces and right parentheses; split at last ') '.
    prefix, sep, suffix = text.rpartition(") ")
    fields = suffix.split()
    need(sep and prefix.startswith(str(pid)+" (") and len(fields) >= 20
         and re.fullmatch(r"[1-9][0-9]*", fields[19]), "proc-stat-shape")
    return int(fields[19])


def path_identity(path):
    st = path.stat()
    return st.st_dev, st.st_ino


def observe_process(pid):
    before = birth(pid)
    proc = Path("/proc")/str(pid)
    status = {}
    for line in read_small(proc/"status").splitlines():
        key, sep, val = line.partition(":")
        if key in ("PPid", "NSpid", "Name"):
            need(sep and key not in status, "proc-status-shape")
            status[key] = val.strip()
    need(set(status) == {"PPid","NSpid","Name"} and
         re.fullmatch(r"0|[1-9][0-9]*",status["PPid"]) and
         re.fullmatch(r"[1-9][0-9]*(?:[ \t]+[1-9][0-9]*)+",status["NSpid"]),
         "proc-status-identity")
    ns = [int(n) for n in status["NSpid"].split()]
    need(ns[0] == pid, "proc-host-pid")
    group = read_small(proc/"cgroup").splitlines()
    need(len(group) == 1 and group[0].startswith("0::/"), "proc-cgroup-v2")
    nsid = path_identity(proc/"ns/pid")
    need(birth(pid) == before, "proc-birth-changed")
    return {"pid":pid,"ppid":int(status["PPid"]),"comm":status["Name"],
            "ns_pid":ns[-1],"namespace":nsid,"birth":before,"group":group[0][3:]}


def group_path(cid, group):
    choices = ("/system.slice/docker-"+cid+".scope", "/docker/"+cid)
    need(re.fullmatch(r"[0-9a-f]{64}",cid) and group in choices,
         "foreign-cgroup")
    return Path("/sys/fs/cgroup")/group.lstrip("/")


def group_identity(path):
    # Exact reviewed path, no symlink relocation.
    need(path.resolve(strict=True) == path, "cgroup-path-relocated")
    st = path.lstat()
    need(stat.S_ISDIR(st.st_mode), "cgroup-not-directory")
    return st.st_dev, st.st_ino


def populated(path):
    rows = [line.split() for line in read_small(path/"cgroup.events").splitlines()]
    hits = [row[1] for row in rows if len(row)==2 and row[0]=="populated"]
    need(len(hits)==1 and hits[0] in ("0","1"), "cgroup-events-shape")
    return hits[0]=="1"


def observe_descendants(cid, host_pid, marker, text):
    top = parse_top(text)
    need(type(host_pid) is int and host_pid in top, "host-container-pid")
    marker_ids = tuple(map(int,marker.split(":")[1:]))
    need(len(marker_ids)==2 and len({1,*marker_ids})==3, "marker-pid-identity")
    procs = [observe_process(pid) for pid in sorted(top)]
    by_ns = {p["ns_pid"]:p for p in procs}
    need(set(by_ns)=={1,*marker_ids} and by_ns[1]["pid"]==host_pid,
         "marker-pid-binding")
    root, shell, child = [by_ns[n] for n in (1,*marker_ids)]
    need(root["comm"]==shell["comm"]=="sh" and child["comm"]=="sleep" and
         shell["ppid"]==root["pid"] and child["ppid"]==shell["pid"] and
         root["ppid"] not in top, "descendant-parent-binding")
    host_ns = path_identity(Path("/proc/self/ns/pid"))
    need(root["namespace"] != host_ns and
         all(p["namespace"]==root["namespace"] and p["group"]==root["group"] and
             top[p["pid"]]==(p["ppid"],p["comm"]) for p in procs),
         "descendant-host-binding")
    path = group_path(cid,root["group"])
    identity = group_identity(path)
    members = read_small(path/"cgroup.procs").splitlines()
    need(all(re.fullmatch(r"[1-9][0-9]*",n) for n in members) and
         len(members)==3 and set(map(int,members))==set(top) and
         populated(path) and group_identity(path)==identity and
         all(birth(p["pid"])==p["birth"] for p in procs), "cgroup-membership")
    return {"processes":procs,"group":str(path),"group_identity":identity,
            "proc_mount":path_identity(Path("/proc")),
            "cgroup_mount":path_identity(Path("/sys/fs/cgroup"))}


def verify_reaped(observation):
    need(path_identity(Path("/proc"))==observation["proc_mount"] and
         path_identity(Path("/sys/fs/cgroup"))==observation["cgroup_mount"],
         "host-observation-mount-changed")
    absent_pids = []
    for proc in observation["processes"]:
        try:
            current = birth(proc["pid"])
        except FileNotFoundError:
            current = None
        need(current != proc["birth"], "observed-process-still-present")
        absent_pids.append(proc["pid"])
    path = Path(observation["group"])
    try:
        identity = group_identity(path)
    except FileNotFoundError:
        need(path_identity(Path("/sys/fs/cgroup"))==observation["cgroup_mount"],
             "host-observation-mount-changed")
        return {"old_births_absent":absent_pids,"cgroup":"absent"}
    need(identity==observation["group_identity"] and not populated(path) and
         group_identity(path)==identity, "cgroup-residue-or-replaced")
    return {"old_births_absent":absent_pids,"cgroup":"same-inode-empty"}


def run_case(mode, rec, deadline):
    name = "boardroom-mb1-" + uuid.uuid4().hex
    label = name
    cid = None
    observed = None
    rec.update(name=name, label=label, mode=mode, status="STARTING")
    try:
        cid = docker(*create_args(name,label,mode)).stdout.strip()
        need(re.fullmatch(r"[0-9a-f]{64}",cid), "container-id")
        obj=own(cid,label,name); rec["container_id"]=cid
        check_config(obj)
        docker("start",cid)
        while time.monotonic() < deadline:
            obj=own(cid,label,name)
            rec["state"]=observed_state(obj["State"])
            logs=docker("logs",cid)
            denial=observe_logs(rec,logs)
            if mode=="normal" and not obj["State"]["Running"]:
                if obj["State"]["ExitCode"]!=0 or logs.stderr:
                    terminal_failure(rec,obj["State"]["ExitCode"],denial,"synthetic-control-failed")
                parse_logs(logs.stdout,mode)
                break
            if mode=="blocked" and not obj["State"]["Running"]:
                terminal_failure(rec,obj["State"]["ExitCode"],denial,"blocked-actor-exited")
            if mode=="blocked" and "MB1_SYNTHETIC_DESCENDANT:" in logs.stdout:
                need(not logs.stderr, "blocked-control-stderr")
                marker=parse_logs(logs.stdout,mode)[1]
                top=docker("top",cid,"-eo","pid,ppid,comm").stdout
                # Only the strict three-role output is eligible for receipt.
                parse_top(top)
                rec["top_before"]=top
                observed=observe_descendants(cid,obj["State"]["Pid"],marker,top)
                rec["descendant_before"]=observed
                # Deliberate bounded timeout after actual descendant marker.
                expire=time.monotonic()+1
                while time.monotonic()<expire:
                    need(time.monotonic()<deadline,"synthetic-deadline")
                    time.sleep(.05)
                live=own(cid,label,name)["State"]
                need(live["Running"], "worker-exited-before-timeout")
                repeated=observe_descendants(cid,live["Pid"],marker,
                    docker("top",cid,"-eo","pid,ppid,comm").stdout)
                need(repeated==observed, "descendants-changed-before-kill")
                docker("kill","--signal","KILL",cid)
                need(docker("wait",cid).stdout.strip()=="137", "timeout-exit")
                rec["descendant_reaped"]=verify_reaped(observed)
                final_logs=docker("logs",cid)
                observe_logs(rec,final_logs)
                need(not final_logs.stderr and parse_logs(final_logs.stdout,mode)[1]==marker,
                     "blocked-terminal-logs")
                stopped=docker("top",cid,check=False)
                need(stopped.returncode != 0 and "container "+cid+" is not running" in stopped.stderr, "descendant-residue")
                break
            time.sleep(.1)
        else:
            raise GateFailure("synthetic-readiness-deadline")
        state=own(cid,label,name)["State"]
        need(not state["Running"] and state["Pid"]==0 and state["ExitCode"]==(0 if mode=="normal" else 137),
             "container-terminal-state")
        rec["state"]=observed_state(state)
        rec["status"]="PROBE_PASS"
    except BaseException:
        rec["status"]="FAIL_CLOSED"
        raise
    finally:
        # If create timed out, recover only exact random name+label+image.
        # Unknown/replaced ownership is never signalled or removed.
        ref=cid if cid and re.fullmatch(r"[0-9a-f]{64}",cid) else name
        query=docker("inspect",ref,check=False)
        if query.returncode==0:
            obj=own(ref,label,name); actual=obj["Id"]
            if obj["State"]["Running"]:
                docker("kill","--signal","KILL",actual)
                docker("wait",actual)
            final_state=own(actual,label,name)["State"]
            rec["cleanup_state"]=observed_state(final_state)
            need(not final_state["Running"], "cleanup-running")
            if observed is not None:
                rec["cleanup_reaped"]=verify_reaped(observed)
            docker("rm",actual)
            need(absent(docker("inspect",actual,check=False),actual), "cleanup-residue-or-unknown")
            rec["removed"]=True
        elif cid:
            raise GateFailure("cleanup-ownership-unknown")
        else:
            need(absent(query,ref),"cleanup-ownership-unknown")
            rec["removed"]=False
    rec["status"]="SYNTHETIC_PASS"


def main(output):
    global _DAEMON
    # Exclusive receipt in runner TEMP. No shell arguments from event body.
    out=Path(output)
    need(out.is_absolute() and out.name=="mb1-isolation-receipt.json", "receipt-path")
    run_id=os.environ.get("GITHUB_RUN_ID","")
    need(re.fullmatch(r"[1-9][0-9]*",run_id) and os.environ.get("GITHUB_JOB")=="mb1-isolation",
         "hosted-job-identity")
    with out.open("x", encoding="utf8") as f:
        result={"kind":"mb1-synthetic-isolation-v1","run_id":run_id,"subject":os.environ.get("GITHUB_SHA"),
                "status":"FAIL_CLOSED","cases":[],"D2_B":"NOT_RELEASED","D3":"NOT_RUN"}
        try:
            _DAEMON=local_daemon()
            result["local_daemon"]={"socket":str(DOCKER_SOCKET),
                                    "identity":_DAEMON}
            result["provider"]=prepare_image()
            deadline=time.monotonic()+45
            for mode in ("normal","blocked"):
                rec={};result["cases"].append(rec)
                run_case(mode,rec,deadline)
                need(rec["removed"] and rec["status"]=="SYNTHETIC_PASS","case-not-complete")
            result["status"]="SYNTHETIC_ISOLATION_PASS"
        except BaseException as error:
            # Explicit gates use fixed labels; arbitrary provider/OS exception
            # messages are not evidence and may contain untrusted values.
            result["error"]=safe_error(error)
            raise
        finally:
            json.dump(result,f,sort_keys=True);f.write("\n");f.flush();os.fsync(f.fileno())


def cli(argv):
    try:
        need(len(argv)==2,"fixed-receipt-only")
        main(argv[1])
    except BaseException as error:
        # Never let an untrusted provider/OS error reach a raw traceback.
        print("MB1_SYNTHETIC_FAIL:" + safe_error(error), file=sys.stderr)
        return 1
    return 0


if __name__=="__main__":
    sys.exit(cli(sys.argv))
