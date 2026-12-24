"""Detached Linux amd64 PG16.16 F1 test-provider candidate.

Not a product profile or CLI. Only caller-owned temporary allocations. The
same OS uid, kernel/host administrator and verified tool provisioning are TCB.
No automatic restart, cancellation, adoption or deletion.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import secrets
import stat
import subprocess
import uuid
import fresh_pg_allocator as f

PROFILE = "native-linux-amd64-pg16.16-test-r1"
PINS = {
    "initdb": "67e4e758ad4104eb8b2959db96ef910e75ba209d5e2767b5ddac758b3d800e9a",
    "pg_ctl": "639e785cc07c8535b9ba3471812e53b6a67809fe68d9747b0b0cc00035c37936",
    "postgres": "c4b73b872b60d9b3aaf0316e6a59c7ef46f9132953de8eb90cd3cc1d4c4acb43",
    "psql": "9c92028313a74c811ae394b728a7ebeccab1e680ce43440d7c15c49c685f82ea",
    "pg_controldata": "bcd97577ae3ccc45c0d2a5a5f824f00befc938fbcaa5b2ceaad75fbc849da006",
}
SHARE_DIGEST = "e6dd700aee06ac52483f2efa255cb6371598a4a964dcd822fde738c06e18f334"
PACKAGE_PINS = {"postgresql-16.deb":"0919e9b48eec8c0fad263ffc9443a2d5ae85a304df1bf06acbede67ad2260067",
                "postgresql-client-16.deb":"67f09aad40784836121a9d5ddf21d3153bd62104b209176db01924015b2510b9"}
DB = f.DB
ROLE = "br_test_owner"


def sha(path):
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fact(path, directory=True):
    st = path.stat(follow_symlinks=False)
    f.secure_stat(st, directory)
    return {"dev": st.st_dev, "ino": st.st_ino, "uid": st.st_uid,
            "gid": st.st_gid, "mode": stat.S_IMODE(st.st_mode)}


def syncdir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def mkdir(parent, name):
    fd = os.open(parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        f.secure_stat(os.fstat(fd), True)
        os.mkdir(name, 0o700, dir_fd=fd)
        os.fsync(fd)
    finally:
        os.close(fd)
    item = parent / name
    syncdir(item)
    return item


def exclusive(parent, name, raw):
    fd = os.open(parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        f.secure_stat(os.fstat(fd), True)
        child = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                        0o600, dir_fd=fd)
        with os.fdopen(child, "wb") as output:
            output.write(raw)
            output.flush()
            f.sync_file(output.fileno())
        os.fsync(fd)
    finally:
        os.close(fd)
    return parent / name


def read_secure(path, limit=64*1024):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        f.secure_stat(os.fstat(stream.fileno()))
        raw = stream.read(limit + 1)
        f.need(len(raw) <= limit, "file_budget")
        return raw


def process_fact(pid):
    p = Path("/proc") / str(pid)
    fields = (p / "stat").read_text().rsplit(")", 1)[1].split()
    f.need(fields[0] != "Z" and p.stat().st_uid == os.getuid(), "process_identity")
    return {"pid": pid, "startTicks": fields[19], "exe": os.readlink(p / "exe")}


class NativeTestProvider:
    def __init__(self, base, tools, share, port):
        self.base, self.tools, self.share = map(Path, (base, tools, share))
        self.port = port
        self.bundle = self.tools.parents[5]
        f.need(type(port) is int and 32768 <= port <= 60999, "private_port_required")
        self.preflight()

    def preflight(self):
        f.need(platform.system() == "Linux" and platform.machine() == "x86_64"
               and os.getuid() != 0 and os.getuid() == os.geteuid(), "unsupported_native_test")
        for path in (self.base, self.tools, self.share):
            f.need(path.is_absolute() and path.resolve() == path, "canonical_path_required")
        f.need(self.base.parent == Path("/tmp") and self.base.name.startswith("br-fresh-native-owned-"),
               "owned_test_base_required")
        f.need(self.tools == self.bundle / "extract/usr/lib/postgresql/16/bin" and
               self.share == self.bundle / "extract/usr/share/postgresql/16", "tool_bundle_layout")
        fact(self.bundle)
        for name, hash_value in PACKAGE_PINS.items():
            f.need(sha(self.bundle / name) == hash_value, "package_pin_changed")
        rows = []
        for path in sorted(self.share.rglob("*")):
            f.need(not path.is_symlink(), "share_symlink")
            if path.is_dir():
                rows.append([str(path.relative_to(self.share)), "dir"])
            elif path.is_file():
                rows.append([str(path.relative_to(self.share)), "file", sha(path)])
            else:
                raise f.Blocked("share_unknown_entry")
        f.need(f.digest(rows) == SHARE_DIGEST, "share_pin_changed")
        for name, hash_value in PINS.items():
            path = self.tools / name
            f.need(path.resolve() == path and path.is_file() and sha(path) == hash_value,
                   "tool_pin_changed")
        return {"profile": PROFILE, "uid": os.getuid(), "gid": os.getgid(),
                "base": fact(self.base), "port": self.port, "tools": PINS,
                "toolPath": str(self.tools), "sharePath": str(self.share), "shareDigest": SHARE_DIGEST,
                "packagePins": PACKAGE_PINS,
                "bootId": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                "pidNamespace": os.readlink("/proc/self/ns/pid"), "testOnly": True}

    def _run(self, name, args, allocation=None, stdin=None, timeout=40, auth=False):
        env = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C", "HOME": str(self.base),
               "PGCONNECT_TIMEOUT": "3"}
        if auth:
            env["PGPASSFILE"] = str(allocation / "pgpass")
        try:
            p = subprocess.run([str(self.tools / name), *args], input=stdin,
                               capture_output=True, env=env, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired):
            raise f.Blocked("native_operation_unknown") from None
        f.need(p.returncode == 0, "native_operation_failed")
        return p.stdout

    def path(self, state):
        nonce = state["allocationNonce"]
        f.need(re.fullmatch(r"[0-9a-f]{32}", nonce) is not None, "allocation_nonce")
        return self.base / ("allocation-" + nonce)

    def marker(self, state):
        return f.canonical({"contract": "native-test-allocation/r1", "installationId": state["installationId"],
                            "requestDigest": state["requestDigest"], "allocationGeneration": 1,
                            "allocationNonce": state["allocationNonce"]})

    def _psql(self, allocation, sql, db=DB):
        return self._run("psql", ["-X", "-w", "-A", "-t", "-v", "ON_ERROR_STOP=1",
                           "-h", "127.0.0.1", "-p", str(self.port), "-U", ROLE, "-d", db],
                          allocation, stdin=sql.encode(), auth=True)

    def _postmaster(self, allocation):
        data = allocation / "data"
        lines = (data / "postmaster.pid").read_text().splitlines()
        f.need(len(lines) >= 7 and lines[0].isdigit() and lines[1] == str(data)
               and lines[3] == str(self.port) and lines[4] == "" and lines[5] == "127.0.0.1",
               "postmaster_binding")
        pf = process_fact(int(lines[0]))
        f.need(pf["exe"] == str(self.tools / "postgres"), "postmaster_exe")
        return pf

    @staticmethod
    def _assert_start_reply(state, observed):
        expected = state.get("createReplies", {}).get("start")
        f.need(isinstance(expected, dict) and set(expected) == {"pid", "startTicks", "exe"} and
               type(expected["pid"]) is int and expected["pid"] > 0 and
               isinstance(expected["startTicks"], str) and expected["startTicks"].isdigit() and
               isinstance(expected["exe"], str) and expected == observed, "native_start_identity_changed")
        return expected

    def _require_started_process(self, state):
        return self._assert_start_reply(state, self._postmaster(self.path(state)))

    def pgfact(self, allocation, *, pristine=True, expected_start=None):
        data = allocation / "data"
        pf = self._postmaster(allocation)
        if expected_start is not None:
            f.need(pf == expected_start, "native_start_identity_changed")
        raw = self._run("pg_controldata", [str(data)]).decode()
        m = re.search(r"^Database system identifier:\s*(\d+)\s*$", raw, re.M)
        f.need(m is not None, "control_identity")
        sql = """SELECT json_build_object(
        'systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),
        'database',current_database(),'databaseOid',(SELECT oid FROM pg_database WHERE datname=current_database()),
        'databaseOwner',(SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()),
        'currentUser',current_user,'sessionUser',session_user,'serverVersionNum',current_setting('server_version_num')::int,
        'dataDirectory',current_setting('data_directory'),'listenAddresses',current_setting('listen_addresses'),
        'socket',current_setting('unix_socket_directories'),'fsync',current_setting('fsync'),
        'address',host(inet_server_addr()),'port',inet_server_port(),
        'loginRoles',(SELECT json_agg(rolname ORDER BY rolname) FROM pg_roles WHERE rolcanlogin),
        'relations',(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'),
        'hba',(SELECT json_agg(json_build_object('type',type,'method',auth_method,'address',address,'netmask',netmask,'database',database,'user',user_name,'error',error) ORDER BY line_number) FROM pg_hba_file_rules));"""
        result = json.loads(self._psql(allocation, sql))
        f.need(result["systemIdentifier"] == m[1] and result["database"] == DB
               and result["databaseOwner"] == result["currentUser"] == result["sessionUser"] == ROLE
               and re.fullmatch(r"[1-9][0-9]*", str(result["databaseOid"])) is not None,
               "native_pg_identity")
        f.need(result["serverVersionNum"] == 160016 and result["dataDirectory"] == str(data)
               and result["listenAddresses"] == result["address"] == "127.0.0.1"
               and result["socket"] == "" and result["port"] == self.port and result["fsync"] == "on",
               "native_pg_endpoint")
        f.need(result["loginRoles"] == [ROLE], "native_login_roster_changed")
        if pristine:
            f.need(result["relations"] == 0, "native_pg_not_fresh")
        f.need(result["hba"] == [{"type":"host","method":"scram-sha-256","address":"127.0.0.1",
               "netmask":"255.255.255.255","database":["all"],"user":["all"],"error":None}],
               "native_pg_hba")
        f.need(process_fact(pf["pid"]) == pf, "postmaster_changed")
        return {"native": result, "process": pf, "namespacePlanned": "boardroom_fresh"}

    def allocation_fact(self, state, *, pristine=True):
        allocation = self.path(state)
        facts = {}
        for name in ("data", "root"):
            path = allocation / name
            marker = path / ".br-f1-allocation"
            f.need(read_secure(marker) == self.marker(state), "allocation_marker_changed")
            facts[name] = {"directory": fact(path), "marker": fact(marker, False),
                           "markerDigest": hashlib.sha256(self.marker(state)).hexdigest()}
        f.need(facts["root"]["directory"] != facts["data"]["directory"], "same_data_root")
        initial = state["steps"]["exclusive-allocation"]
        f.need(fact(allocation) == initial["allocation"] and
               all(facts[name]["directory"] == initial[name] for name in ("data","root")),
               "allocated_directory_identity_changed")
        credential_path = allocation / "pgpass"
        credential = {"file": fact(credential_path, False),
                      "sha256": hashlib.sha256(read_secure(credential_path)).hexdigest()}
        expected_start = self._require_started_process(state)
        pg = self.pgfact(allocation, pristine=pristine, expected_start=expected_start)
        f.need(pg["process"] == self._require_started_process(state) == expected_start,
               "native_start_identity_changed")
        return {"allocation": fact(allocation), "filesystem": facts, "credential": credential, "pg": pg}

    def allocate(self, journal):
        state = journal.state
        journal.before("exclusive-allocation")
        allocation = mkdir(self.base, self.path(state).name)
        journal.observe_create_reply("exclusive-allocation", fact(allocation))
        data = mkdir(allocation, "data")
        root = mkdir(allocation, "root")
        journal.after("exclusive-allocation", {"allocation": fact(allocation), "data": fact(data), "root": fact(root)})
        journal.before("initdb")
        secret = secrets.token_hex(32)
        pw = exclusive(allocation, "init-secret", (secret + "\n").encode())
        exclusive(allocation, "pgpass", f"127.0.0.1:{self.port}:*:{ROLE}:{secret}\n".encode())
        self._run("initdb", ["-D", str(data), "-L", str(self.share), "-U", ROLE,
                            "--pwfile", str(pw), "--auth=scram-sha-256", "--no-locale",
                            "--encoding=UTF8", "--no-instructions"])
        pw.unlink()
        syncdir(allocation)
        # Rewrite only the newly initialized owned hba, before start.
        hba = data / "pg_hba.conf"
        f.need(hba.is_file() and not hba.is_symlink(), "hba_not_owned")
        with open(hba, "w", encoding="ascii") as output:
            output.write("host all all 127.0.0.1/32 scram-sha-256\n")
            output.flush()
            f.sync_file(output.fileno())
        syncdir(data)
        for parent in (data, root):
            exclusive(parent, ".br-f1-allocation", self.marker(state))
        journal.after("initdb", {"data": fact(data), "root": fact(root)})
        journal.before("start")
        opts = f"-h 127.0.0.1 -p {self.port} -c unix_socket_directories='' -c fsync=on -c password_encryption=scram-sha-256"
        self._run("pg_ctl", ["-D", str(data), "-l", str(allocation / "server.log"),
                             "-o", opts, "-w", "-t", "10", "start"])
        journal.observe_create_reply("start", process_fact(int((data / "postmaster.pid").read_text().splitlines()[0])))
        journal.after("start", self.preflight())
        journal.before("create-db")
        # Do not send any SQL to a process other than the durable start reply.
        # An unexpected restart or replacement remains blocked, never adopted.
        self._require_started_process(state)
        self._psql(allocation, "CREATE DATABASE boardroom_fresh;", "postgres")
        result = self.allocation_fact(state)
        journal.after("create-db", result)
        return result

    def _receipt(self, state):
        receipt = state["reservation"]
        f.need(set(receipt) == {"contract","installationId","requestId","requestDigest","allocationGeneration",
                                 "allocationProofDigest","provider","facts"} and
               receipt["contract"] == "FreshAllocationReservation/r1" and
               receipt["installationId"] == state["installationId"] and
               receipt["requestId"] == state["intent"]["requestId"] and
               receipt["requestDigest"] == state["requestDigest"] == f.digest(state["intent"]) and
               receipt["allocationGeneration"] == state["allocationGeneration"] == 1 and
               receipt["provider"] == state["provider"] == self.preflight() and
               receipt["allocationProofDigest"] == f.digest({"provider": state["provider"],
                  "steps": state["steps"], "nonce": state["allocationNonce"], "facts": receipt["facts"]}),
               "native_allocation_changed")
        return receipt

    def verify(self, state):
        receipt = self._receipt(state)
        f.need(receipt["facts"] == self.allocation_fact(state), "native_allocation_changed")

    def _held(self, ledger, state):
        f.need(type(ledger) is f.Ledger and ledger.root == self.base / "ledger" and
               ledger.fd is not None and ledger.lockfd is not None, "native_f2_ledger_required")
        ledger.check()
        f.need(ledger.read(state["intent"]["requestId"]) == state and state["state"] == "complete"
               and state["pending"] is None, "native_f2_state_changed")
        return self._receipt(state)

    def verify_live_for_f2(self, ledger, state):
        """Detached current identity observation; not a v18/authority proof."""
        receipt = self._held(ledger, state)
        transport = state.get("f2Transport")
        f.need(isinstance(transport, dict) and transport.get("contract") == "FreshPgTransport/r1"
               and transport.get("state") == "transport-verified"
               and transport.get("reservationDigest") == f.digest(receipt), "native_f2_transport_required")
        actual = self.allocation_fact(state, pristine=False)
        original = receipt["facts"]
        # Relation roster differs after schema migration; exact F2-owned roster
        # is not asserted here. All other native and physical facts remain bound.
        projection = json.loads(f.canonical(actual))
        projection["pg"]["native"]["relations"] = original["pg"]["native"]["relations"]
        f.need(projection == original, "native_f2_identity_changed")
        f.need(ledger.read(state["intent"]["requestId"]) == state, "native_f2_state_changed")
        return actual

    def private_psql_invocation(self, ledger, state):
        """Fixed owner transport argv/env; SQL stays in the F2 source adapter."""
        receipt = self._held(ledger, state)
        transport = state.get("f2Transport")
        if transport == {"contract":"FreshPgTransport/r1", "state":"transport-started",
                         "reservationDigest":f.digest(receipt)}:
            self.verify(state)
        else:
            self.verify_live_for_f2(ledger, state)
        f.need(ledger.read(state["intent"]["requestId"]) == state, "native_f2_state_changed")
        allocation = self.path(state)
        return ([str(self.tools / "psql"), "-X", "-w", "-A", "-t", "-v", "ON_ERROR_STOP=1",
                 "-h", "127.0.0.1", "-p", str(self.port), "-U", ROLE, "-d", DB],
                {"PATH":"/usr/bin:/bin","LANG":"C","LC_ALL":"C","HOME":str(self.base),
                 "PGCONNECT_TIMEOUT":"3","PGPASSFILE":str(allocation / "pgpass")})


def reserve_test(ledger_root, request, provider):
    """No public entrypoint; same scoped ledger protocol, distinct profile."""
    request = f.request_id(request)
    f.need(Path(ledger_root) == provider.base / "ledger", "ledger_not_bound")
    intent = {"requestId": request, "profile": PROFILE, "operation": "allocate_test_only"}
    with f.Ledger(ledger_root) as ledger:
        prior = ledger.read(request)
        if prior is not None:
            f.need(prior["state"] == "complete", "reservation_incomplete")
            f.need("f2Transport" not in prior and "f2" not in prior, "reservation_consumed_by_f2")
            try:
                f.need(prior["intent"] == intent and prior["provider"] == provider.preflight(), "binding_changed")
                r = prior["reservation"]
                f.need(r["contract"] == "FreshAllocationReservation/r1" and r["installationId"] == prior["installationId"]
                       and r["requestId"] == request and r["requestDigest"] == prior["requestDigest"]
                       and r["allocationGeneration"] == prior["allocationGeneration"] == 1
                       and r["provider"] == prior["provider"], "receipt_binding")
                provider.verify(prior)
                return r
            except (f.Blocked, OSError, ValueError, KeyError, TypeError, AttributeError):
                prior["state"], prior["reason"] = "blocked", "native_verification_unproved"
                ledger.write(request, prior)
                raise f.Blocked("native_verification_unproved") from None
        state = {"contract": "boardroom-f1-ledger/r1", "intent": intent, "requestDigest": f.digest(intent),
                 "installationId": uuid.uuid4().hex, "allocationNonce": uuid.uuid4().hex,
                 "allocationGeneration": 1, "provider": provider.preflight(), "state": "allocating",
                 "pending": None, "steps": {}}
        journal = f.Journal(ledger, request, state)
        journal.persist()
        try:
            facts = provider.allocate(journal)
            state["reservation"] = {"contract": "FreshAllocationReservation/r1", "installationId": state["installationId"],
                "requestId": request, "requestDigest": state["requestDigest"], "allocationGeneration": 1,
                "allocationProofDigest": f.digest({"provider": state["provider"], "steps": state["steps"],
                                                   "nonce": state["allocationNonce"], "facts": facts}),
                "provider": state["provider"], "facts": facts}
            provider.verify(state)
            state["state"] = "complete"
            journal.persist()
            return state["reservation"]
        except (f.Blocked, OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            state["state"], state["reason"] = "blocked", (str(error) if isinstance(error, f.Blocked) else "native_allocation_outcome_unproved")
            journal.persist()
            raise f.Blocked(state["reason"]) from None
