"""#510: explicit, local-owner-only F1 reservation. No activation or deletion API."""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import re
import secrets
import stat
import subprocess
import sys
import time
import uuid

PROFILE = "docker-desktop-linux-arm64-pg16.16-f1-r1"
PG_IMAGE = "postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d"
PG_IMAGE_ID = "sha256:31b7df755869f3d5b0a8a87e0f29ea85cac62a522f008681d304e311160d181f"
NODE_IMAGE = "node@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624"
NODE_IMAGE_ID = "sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9"
DATA = "/var/lib/postgresql/data"
ROOT = "/br-root"
SOCKET = "/tmp/br-f1-socket"
DB = "boardroom_fresh"
PGDATA = DATA + "/cluster"
TAG = "com.boardroom.fresh"
MAX_LEDGER = 512 * 1024


class Blocked(RuntimeError):
    """Stable, non-secret rejection; never display subprocess output or DSN."""


def need(condition, code):
    if not condition:
        raise Blocked(code)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def request_id(value):
    need(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value),
         "request_id_invalid")
    return value


def record_name(value):
    return hashlib.sha256(request_id(value).encode()).hexdigest() + ".json"


def sync_file(fd):
    os.fsync(fd)
    if sys.platform == "darwin":
        need(hasattr(fcntl, "F_FULLFSYNC"), "fullfsync_unavailable")
        fcntl.fcntl(fd, fcntl.F_FULLFSYNC)


def secure_stat(st, directory=False):
    need(st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == (0o700 if directory else 0o600)
         and (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode) and st.st_nlink == 1),
         "ledger_ownership_invalid")


class Ledger:
    """Protected directory; kernel-held exclusive lock and durable replace."""
    def __init__(self, root):
        self.root = Path(root)
        self.fd = self.lockfd = None
        self._acquisition_token = None

    def __enter__(self):
        # Re-entering a held object would replace descriptors and break the
        # continuous lock proof without releasing the original lock.
        need(self.fd is None and self.lockfd is None and self._acquisition_token is None,
             "ledger_already_held")
        try:
            need(self.root.is_absolute() and self.root.resolve() == self.root, "ledger_path_invalid")
            self.fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            secure_stat(os.fstat(self.fd), True)
            try:
                self.lockfd = os.open(".lock", os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW,
                                      0o600, dir_fd=self.fd)
            except FileExistsError:
                self.lockfd = os.open(".lock", os.O_RDWR | os.O_NOFOLLOW, dir_fd=self.fd)
            secure_stat(os.fstat(self.lockfd))
            until = time.monotonic() + 30
            while True:
                try:
                    fcntl.flock(self.lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    need(time.monotonic() < until, "ledger_busy")
                    time.sleep(.05)
            sync_file(self.lockfd)
            os.fsync(self.fd)
            self.check()
            # Opaque per-acquisition in-process identity; never persisted.
            self._acquisition_token = object()
            return self
        except BaseException as e:
            self.__exit__()
            if isinstance(e, OSError):
                raise Blocked("ledger_durability_unproved") from None
            raise

    @property
    def acquisition_token(self):
        need(self._acquisition_token is not None and self.fd is not None and self.lockfd is not None,
             "ledger_not_held")
        self.check()
        return self._acquisition_token

    def assert_acquisition(self, token):
        need(self.acquisition_token is token, "ledger_acquisition_changed")

    def check(self):
        st = os.stat(self.root, follow_symlinks=False)
        lock = os.stat(".lock", dir_fd=self.fd, follow_symlinks=False)
        secure_stat(st, True)
        secure_stat(lock)
        need((st.st_dev, st.st_ino) == (os.fstat(self.fd).st_dev, os.fstat(self.fd).st_ino)
             and (lock.st_dev, lock.st_ino) == (os.fstat(self.lockfd).st_dev, os.fstat(self.lockfd).st_ino),
             "ledger_identity_changed")

    def __exit__(self, *_):
        # Invalidate every in-process proof before either descriptor release,
        # even for exceptional exits or close errors.
        self._acquisition_token = None
        lockfd, fd = self.lockfd, self.fd
        self.lockfd = self.fd = None
        try:
            if lockfd is not None:
                os.close(lockfd)
        finally:
            if fd is not None:
                os.close(fd)

    def read(self, req):
        self.check()
        try:
            fd = os.open(record_name(req), os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self.fd)
        except FileNotFoundError:
            return None
        except OSError:
            raise Blocked("ledger_integrity") from None
        try:
            secure_stat(os.fstat(fd))
            with os.fdopen(fd, "rb") as stream:
                fd = None
                raw = stream.read(MAX_LEDGER + 1)
            need(len(raw) <= MAX_LEDGER, "ledger_integrity")
            envelope = json.loads(raw)
            need(set(envelope) == {"body", "sha256"} and raw == canonical(envelope)
                 and digest(envelope["body"]) == envelope["sha256"], "ledger_integrity")
            state = envelope["body"]
            need(isinstance(state, dict) and state.get("intent", {}).get("requestId") == req
                 and digest(state["intent"]) == state.get("requestDigest")
                 and state.get("state") in ("allocating", "blocked", "complete"), "ledger_integrity")
            return state
        except (ValueError, TypeError, KeyError, AttributeError, OSError):
            raise Blocked("ledger_integrity") from None
        finally:
            if fd is not None:
                os.close(fd)

    def write(self, req, state):
        self.check()
        name = record_name(req)
        raw = canonical({"body": state, "sha256": digest(state)})
        need(len(raw) <= MAX_LEDGER, "ledger_budget_exceeded")
        temporary = ".pending-" + secrets.token_hex(16)
        try:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=self.fd)
            try:
                with os.fdopen(fd, "wb") as output:
                    output.write(raw)
                    output.flush()
                    sync_file(output.fileno())
                fd = None
                self.check()
                os.replace(temporary, name, src_dir_fd=self.fd, dst_dir_fd=self.fd)
                os.fsync(self.fd)
                need(self.read(req) == state, "ledger_readback_mismatch")
            finally:
                if fd is not None:
                    with contextlib.suppress(OSError):
                        os.close(fd)
        except OSError:
            raise Blocked("ledger_durability_unproved") from None


class Journal:
    def __init__(self, ledger, req, state):
        self.ledger, self.req, self.state = ledger, req, state

    def persist(self):
        self.ledger.write(self.req, self.state)

    def before(self, operation):
        need(self.state["pending"] is None and operation not in self.state["steps"], "operation_not_fresh")
        self.state["pending"] = operation
        self.persist()

    def observe_create_reply(self, operation, identity):
        need(self.state["pending"] == operation, "operation_identity_mismatch")
        self.state.setdefault("createReplies", {})[operation] = identity
        self.persist()

    def after(self, operation, observed):
        need(self.state["pending"] == operation, "operation_identity_mismatch")
        self.state["steps"][operation] = observed
        self.state["pending"] = None
        self.persist()


def read_record(root, req):
    with Ledger(root) as ledger:
        return ledger.read(req)


def reserve(root, req, provider):
    """Internal testable entry; public CLI cannot supply a path or provider."""
    req = request_id(req)
    intent = {"requestId": req, "profile": PROFILE, "operation": "allocate_new_dedicated_cluster"}
    with Ledger(root) as ledger:
        prior = ledger.read(req)
        if prior is not None:
            need(prior["state"] == "complete", "reservation_incomplete")
            try:
                need(prior["requestDigest"] == digest(intent) and prior["intent"] == intent,
                     "request_intent_conflict")
                receipt = prior.get("reservation")
                need(isinstance(receipt, dict) and
                     set(receipt) == {"contract","installationId","requestId","requestDigest","allocationGeneration",
                                      "allocationProofDigest","provider","facts"} and
                     receipt["contract"] == "FreshAllocationReservation/r1" and
                     receipt["installationId"] == prior["installationId"] and receipt["requestId"] == req and
                     receipt["requestDigest"] == prior["requestDigest"] and
                     receipt["allocationGeneration"] == prior["allocationGeneration"] == 1 and
                     receipt["provider"] == prior["provider"], "reservation_receipt_changed")
                need(prior["provider"] == provider.preflight(), "provider_identity_changed")
                provider.verify(prior)
            except (Blocked, OSError, ValueError, TypeError, KeyError, AttributeError) as error:
                # Once a complete prior receipt is loaded, all controlled
                # failures of its admission/readback are a durable quarantine,
                # including provider drift or malformed bindings. No reopen.
                prior["state"] = "blocked"
                prior["reason"] = str(error) if isinstance(error, Blocked) else "reservation_verification_unproved"
                ledger.write(req, prior)
                raise Blocked(prior["reason"]) from None
            return receipt
        token = uuid.uuid4().hex
        state = {
            "contract": "boardroom-f1-ledger/r1", "intent": intent,
            "requestDigest": digest(intent), "installationId": uuid.uuid4().hex,
            "allocationGeneration": 1, "allocationNonce": token, "provider": provider.preflight(),
            "state": "allocating", "pending": None, "steps": {},
        }
        journal = Journal(ledger, req, state)
        journal.persist()  # durable before any Docker resource operation
        try:
            fact = provider.allocate(journal)
            state["reservation"] = {
                "contract": "FreshAllocationReservation/r1", "installationId": state["installationId"],
                "requestId": req, "requestDigest": state["requestDigest"], "allocationGeneration": 1,
                "allocationProofDigest": digest({"provider": state["provider"], "steps": state["steps"],
                                                 "nonce": state["allocationNonce"], "facts": fact}),
                "provider": state["provider"], "facts": fact,
            }
            provider.verify(state)
            state["state"] = "complete"
            journal.persist()
            return state["reservation"]
        except Blocked as error:
            state["state"] = "blocked"
            state["reason"] = str(error)
            journal.persist()
            raise
        except (OSError, ValueError, TypeError, KeyError):
            state["state"] = "blocked"
            state["reason"] = "allocation_outcome_unproved"
            journal.persist()
            raise Blocked("allocation_outcome_unproved") from None


def parse_args(args=None):
    parser = argparse.ArgumentParser(description="Explicit local fresh PostgreSQL allocation only (no activate/delete).")
    sub = parser.add_subparsers(dest="command", required=True)
    cmd = sub.add_parser("reserve", help="reserve a new private dedicated cluster and root")
    cmd.add_argument("--request-id", required=True)
    cmd.add_argument("--profile", choices=[PROFILE], required=True)
    return parser.parse_args(args)


def owner_ledger():
    need(os.getuid() != 0 and os.getuid() == os.geteuid(), "local_owner_required")
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    need(home.is_absolute() and home.resolve() == home, "local_owner_home_invalid")
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        need(os.fstat(fd).st_uid == os.getuid(), "local_owner_home_invalid")
        name = ".boardroom-fresh-allocator-r1"
        try:
            os.mkdir(name, 0o700, dir_fd=fd)
            os.fsync(fd)
        except FileExistsError:
            pass
        return home / name
    finally:
        os.close(fd)

# The marker below proves the two unactivated allocation volumes, not a final
# S4 root receipt, v18 DB instance identity, configuration owner or activation.
FS_PROOF = r"""
const fs = require('node:fs'), crypto = require('node:crypto');
const mode = process.argv[1], input = JSON.parse(fs.readFileSync(0,'utf8'));
if (!['prepare','verify'].includes(mode) || process.getuid() !== 0 ||
    process.env.NODE_OPTIONS !== '--no-experimental-sqlite' ||
    process.moduleLoadList.some(name => /sqlite/i.test(name))) throw Error('bad helper mode');
const result = {runtime:{nodeVersion:process.version,builtinDisabled:true,oldEngineModuleObserved:false}};
for (const [key, path, uid] of [['data','/br-data',70],['root','/br-root',1000]]) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  const marker = path + '/.br-f1-allocation';
  const bytes = Buffer.from(input[key], 'utf8');
  try {
    if (mode === 'prepare') {
      if (fs.readdirSync(path).length !== 0) throw Error('allocated volume not new');
      const m = fs.openSync(marker, 'wx', 0o600);
      try { fs.writeFileSync(m, bytes); fs.fchownSync(m,uid,uid); fs.fsyncSync(m); } finally { fs.closeSync(m); }
      fs.fchownSync(fd,uid,uid); fs.fchmodSync(fd,0o700); fs.fsyncSync(fd);
    }
    const dir=fs.fstatSync(fd,{bigint:true}), actual=fs.lstatSync(path,{bigint:true});
    if (!dir.isDirectory() || actual.dev!==dir.dev || actual.ino!==dir.ino ||
        dir.uid!==BigInt(uid) || dir.gid!==BigInt(uid) || (dir.mode&0o777n)!==0o700n) throw Error('directory identity invalid');
    const m=fs.openSync(marker,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const st=fs.fstatSync(m,{bigint:true}), read=fs.readFileSync(m);
      if (!st.isFile() || st.nlink!==1n || st.uid!==BigInt(uid) || st.gid!==BigInt(uid) ||
          (st.mode&0o777n)!==0o600n || !read.equals(bytes)) throw Error('allocation marker invalid');
      result[key]={directory:{dev:String(dir.dev),ino:String(dir.ino),uid:String(dir.uid),gid:String(dir.gid),mode:'0700'},
        marker:{dev:String(st.dev),ino:String(st.ino),uid:String(st.uid),gid:String(st.gid),mode:'0600',nlink:'1',
          sha256:crypto.createHash('sha256').update(read).digest('hex')},
        filesystemType:String(fs.statfsSync(path,{bigint:true}).type)};
    } finally {fs.closeSync(m);}
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
process.stdout.write(JSON.stringify(result));
"""

PG_BOOT = r"""
set -eu
umask 077
test "$(id -u)" = 70 && test "$(id -un)" = postgres
test "$(postgres --version)" = "postgres (PostgreSQL) 16.16"
test ! -e /var/lib/postgresql/data/cluster
mkdir -m 700 /tmp/br-f1-socket
pw="$(mktemp /tmp/br-f1-pw.XXXXXX)"
trap 'rm -f "$pw"' EXIT HUP INT TERM
head -c 32 /dev/urandom | base64 > "$pw"
initdb -D /var/lib/postgresql/data/cluster -U postgres --auth-local=peer --auth-host=scram-sha-256 --pwfile="$pw" --no-locale --encoding=UTF8 >/dev/null
rm -f "$pw"
pg_ctl -D /var/lib/postgresql/data/cluster -w -t 30 -l /var/lib/postgresql/data/cluster/f1-postgres.log   -o "-c listen_addresses='' -c unix_socket_directories=/tmp/br-f1-socket -c unix_socket_permissions=0700 -c fsync=on -c synchronous_commit=on -c full_page_writes=on" start >/dev/null
psql -X -w -v ON_ERROR_STOP=1 -h /tmp/br-f1-socket -U postgres -d postgres -q -c 'CREATE DATABASE boardroom_fresh' >/dev/null
"""

PG_FACTS = """
SELECT json_build_object(
  'systemIdentifier', (pg_control_system()).system_identifier::text,
  'database', current_database(),
  'databaseOid', (SELECT oid::text FROM pg_database WHERE datname=current_database()),
  'databaseOwner', (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()),
  'currentUser', current_user, 'sessionUser', session_user,
  'dataDirectory', current_setting('data_directory'),
  'serverVersionNum', current_setting('server_version_num'),
  'listenAddresses', current_setting('listen_addresses'),
  'socketDirectories', current_setting('unix_socket_directories'),
  'socketPermissions', current_setting('unix_socket_permissions'),
  'serverAddress', inet_server_addr(),
  'fsync', current_setting('fsync'),
  'synchronousCommit', current_setting('synchronous_commit'),
  'fullPageWrites', current_setting('full_page_writes'),
  'hba', (SELECT json_agg(json_build_object('type',type,'database',database,'users',user_name,'address',address,'auth',auth_method,'error',error) ORDER BY line_number) FROM pg_hba_file_rules),
  'loginRoles', (SELECT json_agg(rolname ORDER BY rolname) FROM pg_roles WHERE rolcanlogin),
  'appSchemaExists', EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='boardroom_fresh'),
  'v18MarkerExists', EXISTS(SELECT 1 FROM pg_class WHERE relname='storage_maintenance'),
  'userRelations', (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%' AND c.relkind IN ('r','p','v','m','f','S'))
)
"""

def resource_name(state, kind):
    token = state.get("allocationNonce")
    need(isinstance(token, str) and re.fullmatch(r"[0-9a-f]{32}", token)
         and kind in ("data", "root", "helper", "pg"), "allocation_identity_invalid")
    return "boardroom-f1-" + token + "-" + kind


def labels_for(state, kind):
    need(re.fullmatch(r"[0-9a-f]{32}", state["installationId"]) and
         re.fullmatch(r"[0-9a-f]{64}", state["requestDigest"]) and state["allocationGeneration"] == 1,
         "allocation_identity_invalid")
    return {TAG + ".install": state["installationId"], TAG + ".request": state["requestDigest"],
            TAG + ".generation": "1", TAG + ".nonce": digest(state["allocationNonce"]),
            TAG + ".kind": kind}


class DockerProvider:
    """Pinned trusted *local* Docker owner, no arbitrary target, image, DSN or socket."""
    def __init__(self):
        self.binary = "/usr/local/bin/docker"
        self.home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        self.socket = self.home / ".docker/run/docker.sock"
        self.daemon = None
        self.socket_identity = None
        self.env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(self.home),
                    "LC_ALL": "C"}
        need(sys.platform == "darwin" and platform.machine() == "arm64" and
             os.getuid() != 0 and os.getuid() == os.geteuid(), "provider_unsupported")
        need(not any(k.startswith("DOCKER_") for k in os.environ), "ambient_docker_override")
        need(os.access(self.binary, os.X_OK), "provider_unavailable")
        self.check_socket()
        data = self._json(["info", "--format", "{{json .}}"])
        need(data.get("OperatingSystem") == "Docker Desktop" and data.get("OSType") == "linux"
             and data.get("Architecture") in ("aarch64", "arm64") and data.get("ID") and data.get("ServerVersion") == "27.3.1",
             "provider_unsupported")
        self.daemon = data["ID"]

    def check_socket(self):
        try:
            st = os.stat(self.socket, follow_symlinks=False)
        except OSError:
            raise Blocked("local_docker_socket_unavailable") from None
        need(stat.S_ISSOCK(st.st_mode) and st.st_uid == os.getuid(), "local_docker_socket_untrusted")
        identity = (st.st_dev, st.st_ino)
        if self.socket_identity is None:
            self.socket_identity = identity
        need(self.socket_identity == identity, "local_docker_socket_changed")

    def _run(self, args, data=None, timeout=90, allow_error=False):
        self.check_socket()
        try:
            r = subprocess.run([self.binary, "--host", "unix://" + str(self.socket), *args],
                               input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               env=self.env, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired):
            raise Blocked("docker_operation_outcome_unknown") from None
        need(len(r.stdout) < 2 * 1024 * 1024 and len(r.stderr) < 2 * 1024 * 1024,
             "docker_output_budget_exceeded")
        if not allow_error:
            need(r.returncode == 0, "docker_operation_failed")
        return r

    def _json(self, args, data=None, timeout=90):
        try:
            return json.loads(self._run(args, data, timeout).stdout)
        except (ValueError, UnicodeError):
            raise Blocked("docker_output_invalid") from None

    def preflight(self):
        data = self._json(["info", "--format", "{{json .}}"])
        need(data.get("ID") == self.daemon and data.get("OperatingSystem") == "Docker Desktop"
             and data.get("OSType") == "linux" and data.get("Architecture") in ("aarch64","arm64") and data.get("ServerVersion") == "27.3.1",
             "provider_identity_changed")
        for image, image_id in [(PG_IMAGE, PG_IMAGE_ID), (NODE_IMAGE, NODE_IMAGE_ID)]:
            v = self._json(["image", "inspect", image, "--format", "{{json .}}"])
            need(v.get("Id") == image_id and image in v.get("RepoDigests", [])
                 and v.get("Os") == "linux" and v.get("Architecture") == "arm64", "pinned_image_unavailable")
        return {"profile": PROFILE, "daemonIdentityDigest": digest(self.daemon),
                "socketLocatorDigest": digest(str(self.socket)), "pgImage": PG_IMAGE_ID,
                "helperImage": NODE_IMAGE_ID, "os": "linux", "arch": "arm64", "dockerVersion": "27.3.1",
                "providerTrust": "local-owner-docker-admin-host-TCB",
                "hostKernel": platform.release(), "guestKernel": data.get("KernelVersion"),
                "storageDriver": data.get("Driver"), "securityOptions": data.get("SecurityOptions")}

    def absent(self, kind, name):
        r = self._run([kind, "inspect", name], allow_error=True)
        if r.returncode == 0:
            raise Blocked("resource_name_already_exists")
        expected = ("no such volume" if kind == "volume" else "no such object", "no such container")
        err = r.stderr.decode("utf-8", "replace").lower()
        need(r.returncode == 1 and name in err and any(word in err for word in expected),
             "resource_absence_unproved")

    def volume_fact(self, state, kind):
        name = resource_name(state, kind)
        v = self._json(["volume","inspect",name,"--format","{{json .}}"])
        need(v.get("Name") == name and v.get("Driver") == "local" and v.get("Scope") == "local"
             and v.get("Labels") == labels_for(state, kind) and v.get("CreatedAt") and v.get("Mountpoint")
             and not v.get("Options"), "volume_identity_invalid")
        return {"name": name, "createdAt": v["CreatedAt"], "driver": "local",
                "mountpointDigest": digest(v["Mountpoint"]), "labelsDigest": digest(v["Labels"])}

    def container_fact(self, state, kind, container):
        need(isinstance(container,str) and re.fullmatch(r"[0-9a-f]{64}",container), "container_id_invalid")
        v = self._json(["container","inspect",container,"--format","{{json .}}"])
        h, c = v["HostConfig"], v["Config"]
        expected = [("data", "/br-data"), ("root", ROOT)] if kind == "helper" else [("data",DATA)]
        mounts = v.get("Mounts", [])
        need(v["Id"] == container and v.get("Name") == "/" + resource_name(state,kind)
             and v.get("Image") == (NODE_IMAGE_ID if kind=="helper" else PG_IMAGE_ID)
             and c.get("Labels") == labels_for(state,kind) and
             h.get("NetworkMode") == "none" and not h.get("PortBindings") and not h.get("PublishAllPorts")
             and not h.get("Privileged") and not h.get("Binds") and h.get("ReadonlyRootfs")
             and h.get("Tmpfs") == {"/tmp":"rw,nosuid,nodev,noexec,mode=1777,size=64m"}
             and h.get("PidMode") != "host" and h.get("RestartPolicy",{}).get("Name") == "no"
             and h.get("CapDrop") == ["ALL"] and "no-new-privileges" in (h.get("SecurityOpt") or [])
             and c.get("User") == ("0:0" if kind=="helper" else "70:70")
             and (kind != "helper" or
                  [item for item in c.get("Env",[]) if item.startswith("NODE_OPTIONS=")] == ["NODE_OPTIONS=--no-experimental-sqlite"])
             and c.get("Entrypoint") == (["node"] if kind=="helper" else ["/bin/sh"])
             and c.get("Cmd") == (["-e","setInterval(()=>{},2147483647)"] if kind=="helper"
                                  else ["-c","exec tail -f /dev/null"])
             and not h.get("Devices") and not h.get("DeviceRequests") and not h.get("VolumesFrom")
             and not h.get("Links") and not h.get("ExtraHosts")
             and set(h.get("CapAdd") or []) == ({"CHOWN","DAC_OVERRIDE","FOWNER"}
                                                        if kind=="helper" else set())
             and len(mounts)==len(expected), "container_isolation_invalid")
        for k, dst in expected:
            need(any(m.get("Type") == "volume" and m.get("Name")==resource_name(state,k)
                     and m.get("Destination")==dst and m.get("RW") is True for m in mounts),
                 "container_mount_identity_invalid")
        net = v.get("NetworkSettings", {})
        need(not net.get("Ports") or all(x is None for x in net["Ports"].values()),
             "container_port_published")
        networks = set((net.get("Networks") or {}).keys())
        need(networks == {"none"} if v["State"]["Running"] else networks in (set(), {"none"}),
             "container_network_changed")
        return {"id": container, "imageId": v["Image"], "createdAt": v["Created"],
                "network": "none", "publishedPorts": 0,
                "mounts": {k: resource_name(state,k) for k,_ in expected}, "user": c["User"],
                "isolation": {"readOnlyRootfs": h["ReadonlyRootfs"], "tmpfs": h["Tmpfs"],
                              "capDrop": h["CapDrop"], "capAdd": h.get("CapAdd") or [],
                              "securityOpt": h["SecurityOpt"], "entrypoint": c["Entrypoint"],
                              "cmd": c["Cmd"], "privileged": h["Privileged"]}}

    def action(self, journal, operation, callback):
        journal.before(operation)
        need(journal.state["provider"] == self.preflight(), "provider_identity_changed")
        value = callback()
        journal.after(operation, value)
        return value

    def create_volume(self, journal, kind):
        state = journal.state
        name = resource_name(state,kind)
        self.absent("volume",name)
        args = ["volume","create","--driver","local"]
        for key, val in labels_for(state,kind).items():
            args += ["--label",key+"="+val]
        result = self._run(args + [name]).stdout.decode().strip()
        need(result==name, "volume_create_reply_invalid")
        journal.observe_create_reply(kind+"-volume", {"name": result})
        fact = self.volume_fact(state,kind)
        return fact

    def create_container(self,journal,kind):
        state = journal.state
        name = resource_name(state,kind)
        self.absent("container",name)
        args = ["create","--pull","never","--name",name,"--network","none","--restart","no",
                "--read-only","--security-opt","no-new-privileges","--cap-drop","ALL",
                "--tmpfs","/tmp:rw,nosuid,nodev,noexec,mode=1777,size=64m"]
        for key,val in labels_for(state,kind).items():
            args += ["--label",key+"="+val]
        if kind=="helper":
            args += ["--user","0:0","--env","NODE_OPTIONS=--no-experimental-sqlite","--cap-add","CHOWN","--cap-add","DAC_OVERRIDE","--cap-add","FOWNER",
                     "--mount",f"type=volume,src={resource_name(state,'data')},dst=/br-data,volume-nocopy",
                     "--mount",f"type=volume,src={resource_name(state,'root')},dst={ROOT},volume-nocopy",
                     "--entrypoint","node",NODE_IMAGE,"-e","setInterval(()=>{},2147483647)"]
        else:
            args += ["--user","70:70",
                     "--mount",f"type=volume,src={resource_name(state,'data')},dst={DATA},volume-nocopy",
                     "--entrypoint","/bin/sh",PG_IMAGE,"-c","exec tail -f /dev/null"]
        cid = self._run(args).stdout.decode().strip()
        need(re.fullmatch(r"[0-9a-f]{64}",cid), "container_create_reply_invalid")
        journal.observe_create_reply(kind+"-create", {"id": cid})
        return self.container_fact(state,kind,cid)

    def start_container(self,state,kind):
        cid = state["steps"][kind+"-create"]["id"]
        need(self.container_fact(state,kind,cid)==state["steps"][kind+"-create"],"container_changed")
        need(self._run(["start",cid]).stdout.decode().strip()==cid,"container_start_reply_invalid")
        return {"id":cid}

    def fs_fact(self,state,mode):
        helper=state["steps"]["helper-create"]["id"]
        input={k:canonical({"contract":"boardroom-f1-private-allocation-marker/r1",
                             "labels":labels_for(state,k)}).decode() for k in ("data","root")}
        result = self._json(["exec","-i","--user","0:0",helper,"node","-e",FS_PROOF,mode],
                            canonical(input))
        need((result["data"]["directory"]["dev"],result["data"]["directory"]["ino"]) !=
             (result["root"]["directory"]["dev"],result["root"]["directory"]["ino"]),
             "allocation_mount_alias")
        return result

    def bootstrap(self,state):
        pg=state["steps"]["pg-create"]["id"]
        self._run(["exec","-i","--user","70:70",pg,"/bin/sh","-s"],PG_BOOT.encode(),timeout=120)
        return self.pg_fact(state)

    def pg_fact(self,state):
        pg=state["steps"]["pg-create"]["id"]
        actual=self._json(["exec","--user","70:70",pg,"psql","-X","-w","-A","-t","-q",
                           "-v","ON_ERROR_STOP=1","-h",SOCKET,"-U","postgres","-d",DB,"-c",PG_FACTS])
        need(actual.get("systemIdentifier","").isdigit() and actual.get("databaseOid","").isdigit()
             and actual.get("database")==DB and actual.get("databaseOwner")=="postgres"
             and actual.get("currentUser")==actual.get("sessionUser")=="postgres"
             and actual.get("dataDirectory")==PGDATA and actual.get("serverVersionNum")=="160016"
             and actual.get("listenAddresses")=="" and actual.get("socketDirectories")==SOCKET
             and actual.get("socketPermissions")=="0700" and actual.get("serverAddress") is None
             and actual.get("fsync")==actual.get("synchronousCommit")==actual.get("fullPageWrites")=="on"
             and actual.get("loginRoles")==["postgres"] and actual.get("appSchemaExists") is False
             and actual.get("v18MarkerExists") is False and actual.get("userRelations")==0,
             "postgres_native_identity_or_barrier_invalid")
        hba=actual.get("hba")
        need(isinstance(hba,list) and hba and all(r.get("error") is None and
             (r.get("auth")=="peer" if r.get("type")=="local" else
              r.get("type")=="host" and r.get("auth")=="scram-sha-256") for r in hba)
             and any(r.get("type")=="local" for r in hba),"postgres_hba_invalid")
        # pg_controldata is independent native on-disk identity read, not SQL echo.
        control=self._run(["exec","--user","70:70",pg,"pg_controldata",PGDATA]).stdout.decode()
        m=re.search(r"^Database system identifier:\s*([0-9]+)$",control,re.MULTILINE)
        need(m is not None and m.group(1)==actual["systemIdentifier"],"postgres_control_identity_mismatch")
        uid=self._run(["exec","--user","70:70",pg,"id","-u"]).stdout.decode().strip()
        sock=self._run(["exec","--user","70:70",pg,"stat","-c","%u:%g:%a",SOCKET]).stdout.decode().strip()
        need(uid=="70" and sock=="70:70:700","postgres_socket_owner_invalid")
        actual["nativeUid"]=70
        actual["socketOwnerMode"]=sock
        return actual

    def barrier_fact(self,state):
        pg=state["steps"]["pg-create"]["id"]
        helper=state["steps"]["helper-create"]["id"]
        denied=self._run(["exec","--user","65534:65534",pg,"psql","-X","-w","-h",SOCKET,
                          "-U","postgres","-d",DB,"-c","SELECT 1"],allow_error=True)
        need(denied.returncode!=0 and b"permission denied" in denied.stderr.lower(),
             "postgres_foreign_uid_not_denied")
        # Separate helper container does not mount the pathname socket.
        foreign=self._run(["exec","--user","1000:1000",helper,"node","-e",
             f"const fs=require('fs');if(fs.existsSync('{SOCKET}/.s.PGSQL.5432'))process.exit(1);"],allow_error=True)
        need(foreign.returncode==0,"postgres_foreign_socket_visible")
        return {"foreignUidDenied":True,"foreignContainerSocketAbsent":True,"publishedHostPorts":0}

    def allocate(self,j):
        s=j.state
        for kind in ("data","root"):
            self.action(j,kind+"-volume",lambda kind=kind:self.create_volume(j,kind))
        for kind in ("helper","pg"):
            self.action(j,kind+"-create",lambda kind=kind:self.create_container(j,kind))
        self.action(j,"helper-start",lambda:self.start_container(s,"helper"))
        self.action(j,"volume-prepare",lambda:self.fs_fact(s,"prepare"))
        self.action(j,"pg-start",lambda:self.start_container(s,"pg"))
        self.action(j,"pg-bootstrap",lambda:self.bootstrap(s))
        self.action(j,"barrier-proof",lambda:self.barrier_fact(s))
        return self.facts(s)

    def facts(self,s):
        return {"volumes":{k:s["steps"][k+"-volume"] for k in ("data","root")},
                "containers":{k:s["steps"][k+"-create"] for k in ("helper","pg")},
                "physicalVolumes":s["steps"]["volume-prepare"],"postgres":s["steps"]["pg-bootstrap"],
                "barrier":s["steps"]["barrier-proof"],"namespace":{"name":"boardroom_fresh","state":"planned"},
                "activation":"not-admitted"}

    def verify(self,s):
        need(s["provider"]==self.preflight(),"provider_identity_changed")
        for kind in ("data","root"):
            need(self.volume_fact(s,kind)==s["steps"][kind+"-volume"],"volume_identity_changed")
        for kind in ("helper","pg"):
            original=s["steps"][kind+"-create"]
            need(self.container_fact(s,kind,original["id"])==original,"container_identity_changed")
        need(self.fs_fact(s,"verify")==s["steps"]["volume-prepare"],"physical_volume_identity_changed")
        need(self.pg_fact(s)==s["steps"]["pg-bootstrap"],"postgres_identity_changed")
        need(self.barrier_fact(s)==s["steps"]["barrier-proof"],"postgres_barrier_changed")
        receipt=s["reservation"]
        need(receipt["facts"]==self.facts(s)
             and receipt["allocationProofDigest"]==digest({"provider":s["provider"],"steps":s["steps"],
                  "nonce":s["allocationNonce"],"facts":receipt["facts"]}),"reservation_receipt_changed")


def main():
    args = parse_args()
    try:
        request_id(args.request_id)
        # Preflight is read-only, before creating a new dedicated owner ledger.
        provider = DockerProvider()
        provider.preflight()
        reservation = reserve(owner_ledger(), args.request_id, provider)
        print(canonical(reservation).decode())
    except Blocked as e:
        print("BLOCKED_NEW_INSTALL: " + str(e), file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError, KeyError):
        print("BLOCKED_NEW_INSTALL: unexpected_unproved_state", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
