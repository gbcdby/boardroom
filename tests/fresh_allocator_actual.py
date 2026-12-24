"""Explicit owned F1 actual acceptance; never imported by normal unittest discovery."""
import argparse
import json
from pathlib import Path
import re
import secrets
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import fresh_pg_allocator as f


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def emit(name, value):
    print(json.dumps({"check": name, "evidence":value}, sort_keys=True), flush=True)


def cleanup(provider, state):
    """Test-only exact known never-admitted ownership; no general cancel/delete."""
    if state is None:
        return
    # A missing create reply may mean an unobserved object/mount. Retain
    # everything, including the ledger; a test must not undo unknown ownership.
    pending = state.get("pending")
    if pending and pending.endswith(("-volume","-create")):
        check(pending in state.get("createReplies",{}), "unknown creation: ledger/resources retained")
    for kind in ("pg", "helper"):
        known = state.get("steps", {}).get(kind+"-create")
        reply = state.get("createReplies", {}).get(kind+"-create")
        if not known and not reply:
            continue
        cid = (known or reply)["id"]
        check(re.fullmatch("[0-9a-f]{64}",cid), "bad cleanup ID")
        v = provider._json(["container","inspect",cid,"--format","{{json .}}"])
        check(v["Id"]==cid and v["Name"]=="/"+f.resource_name(state,kind) and
              v["Config"]["Labels"]==f.labels_for(state,kind) and
              v["Image"]==(f.PG_IMAGE_ID if kind=="pg" else f.NODE_IMAGE_ID) and
              v["HostConfig"]["NetworkMode"]=="none" and not v["HostConfig"]["PortBindings"],
              "test container ownership unproved: retained")
        allowed={"data"} if kind=="pg" else {"data","root"}
        check({m["Name"] for m in v["Mounts"]}=={f.resource_name(state,k) for k in allowed}
              and all(m["Type"]=="volume" for m in v["Mounts"]), "test mount mismatch: retained")
        if kind=="pg" and v["State"]["Running"]:
            r=provider._run(["exec","--user","70:70",cid,"pg_ctl","-D",f.PGDATA,"-w","-m","fast","-t","20","stop"],
                            allow_error=True)
            emit("test-only native stop", {"containerId":cid,"returncode":r.returncode})
        provider._run(["rm","-f",cid])
        # exact ID absence (not a name sweep).
        provider.absent("container",cid)
        emit("test-only container absent", cid)
    for kind in ("root","data"):
        known=state.get("steps",{}).get(kind+"-volume")
        reply=state.get("createReplies",{}).get(kind+"-volume")
        if not known and not reply:
            continue
        actual=provider.volume_fact(state,kind)
        check(known is None or actual==known,"test volume identity changed: retained")
        check(reply is None or actual["name"]==reply["name"],"test volume reply mismatch: retained")
        provider._run(["volume","rm",actual["name"]])
        provider.absent("volume",actual["name"])
        emit("test-only volume absent", actual)


class OrdinaryControl:
    """Independent task-owned existing ordinary PG synthetic control; no F1 marker/ledger."""
    def __init__(self,p):
        self.p=p
        self.name="boardroom-f1-ordinary-control-"+secrets.token_hex(12)
        self.label="com.boardroom.fresh.test-only-ordinary"
        self.id=None
        self.volume=None
        self.control_mount=None
    def start(self):
        p=self.p
        p.absent("container",self.name)
        # Explicit single container, anonymous image volume is tracked from exact returned container.
        cid=p._run(["create","--pull","never","--name",self.name,"--label",self.label+"=1",
             "--network","none","--restart","no","--entrypoint","/bin/sh",
             f.PG_IMAGE,"-c","exec tail -f /dev/null"]).stdout.decode().strip()
        check(re.fullmatch("[0-9a-f]{64}",cid),"control ID")
        self.id=cid
        v=p._json(["container","inspect",cid,"--format","{{json .}}"])
        check(v["Id"]==cid and v["Image"]==f.PG_IMAGE_ID and v["Name"]=="/"+self.name
              and v["Config"]["Labels"].get(self.label)=="1" and v["HostConfig"]["NetworkMode"]=="none"
              and not v["HostConfig"]["PortBindings"] and len(v["Mounts"])==1
              and v["Mounts"][0]["Type"]=="volume" and v["Mounts"][0]["Destination"]==f.DATA,
              "ordinary fixture ownership invalid")
        self.volume=v["Mounts"][0]["Name"]
        self.control_mount=p._json(["volume","inspect",self.volume,"--format","{{json .}}"])
        p._run(["start",cid])
        # Dedicated anonymous image volume only; no reuse of existing cluster or source.
        p._run(["exec","--user","0:0",cid,"/bin/sh","-c",
                "test ! -e /var/lib/postgresql/data/cluster && chown 70:70 /var/lib/postgresql/data && chmod 700 /var/lib/postgresql/data"])
        p._run(["exec","-i","--user","70:70",cid,"/bin/sh","-s"],f.PG_BOOT.encode(),timeout=120)
        self.query("CREATE TABLE ordinary_sentinel (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO ordinary_sentinel VALUES (1,'unmodified-control');")
        emit("ordinary existing control",{"container":cid,"volume":self.volume})
    def query(self,sql):
        return self.p._run(["exec","--user","70:70",self.id,"psql","-X","-w","-A","-t","-q",
                           "-v","ON_ERROR_STOP=1","-h",f.SOCKET,"-U","postgres","-d",f.DB,"-c",sql]).stdout.decode().strip()
    def snapshot(self):
        return json.loads(self.query("SELECT json_build_object('sys',(pg_control_system()).system_identifier::text,'db',(SELECT oid::text FROM pg_database WHERE datname=current_database()),'sentinel',(SELECT json_agg(ordinary_sentinel) FROM ordinary_sentinel),'v18Exists',EXISTS(SELECT 1 FROM pg_class WHERE relname='storage_maintenance'))"))
    def close(self):
        if not self.id:
            return
        p=self.p
        v=p._json(["container","inspect",self.id,"--format","{{json .}}"])
        check(v["Id"]==self.id and v["Name"]=="/"+self.name and v["Config"]["Labels"].get(self.label)=="1"
              and len(v["Mounts"])==1 and v["Mounts"][0]["Name"]==self.volume,"ordinary fixture unproved retain")
        check(p._json(["volume","inspect",self.volume,"--format","{{json .}}"])==self.control_mount,
              "ordinary volume changed retain")
        p._run(["exec","--user","70:70",self.id,"pg_ctl","-D",f.PGDATA,"-w","-m","fast","-t","20","stop"],
               allow_error=True)
        p._run(["rm","-f","-v",self.id])
        p.absent("container",self.id)
        p.absent("volume",self.volume)
        emit("ordinary test-only cleanup",{"containerAbsent":self.id,"volumeAbsent":self.volume})


def collision_control(p):
    """Create a test-owned exact matching label volume, then prove no adoption."""
    state={"installationId":secrets.token_hex(16),"allocationNonce":secrets.token_hex(16),
           "requestDigest":secrets.token_hex(32),"allocationGeneration":1}
    kind="data"; name=f.resource_name(state,kind)
    p.absent("volume",name)
    args=["volume","create","--driver","local"]
    for key,value in f.labels_for(state,kind).items():
        args += ["--label",key+"="+value]
    check(p._run(args+[name]).stdout.decode().strip()==name,"collision control create")
    fact=p.volume_fact(state,kind)
    class NoAdopt:
        def __init__(self):self.state=state
        def observe_create_reply(self,*_):raise AssertionError("existing volume was adopted")
    try:
        try:p.create_volume(NoAdopt(),kind)
        except f.Blocked as e:check(str(e)=="resource_name_already_exists","wrong collision rejection")
        else:raise AssertionError("existing matching-label volume accepted")
        check(p.volume_fact(state,kind)==fact,"collision control modified")
        emit("existing matching-label volume refusal",fact)
    finally:
        check(p.volume_fact(state,kind)==fact,"collision control identity unproved retain")
        p._run(["volume","rm",name]);p.absent("volume",name)
        emit("collision test resource absent",name)


class LostCreate(f.DockerProvider):
    """Independent test witness sees genuine Docker create reply; F1 sees unknown."""
    def __init__(self):
        super().__init__()
        self.witness=None
    def _run(self,args,*a,**kw):
        r=super()._run(args,*a,**kw)
        if args[:2]==["volume","create"] and self.witness is None:
            name=args[-1]
            check(r.returncode==0 and r.stdout.decode().strip()==name,"fault setup genuine reply")
            raw=self._json(["volume","inspect",name,"--format","{{json .}}"])
            self.witness=(name,raw)
            raise f.Blocked("docker_operation_outcome_unknown")
        return r


def lost_reply_control(path):
    provider=LostCreate()
    try:
        try:f.reserve(path,"actual-lost-reply",provider)
        except f.Blocked as e:check(str(e)=="docker_operation_outcome_unknown","wrong lost response rejection")
        else:raise AssertionError("unknown create admitted")
        state=f.read_record(path,"actual-lost-reply")
        check(state["state"]=="blocked" and state["pending"]=="data-volume"
              and not state.get("createReplies") and "reservation" not in state,"unknown state not held")
        emit("actual lost create response durable unknown", state)
        try:f.reserve(path,"actual-lost-reply",f.DockerProvider())
        except f.Blocked as e:check(str(e)=="reservation_incomplete","wrong held retry rejection")
        else:raise AssertionError("unknown request reallocated")
        check(f.read_record(path,"actual-lost-reply")==state,"unknown ledger modified")
        emit("held unknown retry no mutation","PASS")
    finally:
        # Not product cleanup. The independent test witness captured the actual
        # successful create response *before* suppressing it; prove exact match.
        if provider.witness:
            name,raw=provider.witness
            state=f.read_record(path,"actual-lost-reply")
            check(name==f.resource_name(state,"data") and raw["Labels"]==f.labels_for(state,"data")
                  and provider._json(["volume","inspect",name,"--format","{{json .}}"])==raw,
                  "independent never-admitted test volume unproved: retained")
            provider._run(["volume","rm",name]);provider.absent("volume",name)
            emit("independent lost-reply test resource absent", name)
        # Product durable state must not be healed by test cleanup. Retain file.


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--run-owned",action="store_true",required=True)
    parser.parse_args()
    p=f.DockerProvider()
    emit("provider actual preflight", p.preflight())
    control=OrdinaryControl(p)
    ledger=Path(tempfile.mkdtemp(prefix="br-f1-actual-ledger-")).resolve()
    emit("task-owned ledger path retained for receipt",str(ledger))
    try:
        control.start()
        before=control.snapshot()
        emit("ordinary before",before)
        gate=Barrier(2)
        def allocate(_):
            provider=f.DockerProvider()
            gate.wait()
            return f.reserve(ledger,"actual-f1",provider)
        with ThreadPoolExecutor(max_workers=2) as ex:
            first,second=list(ex.map(allocate,range(2)))
        check(first==second,"concurrent same request returned different receipt")
        emit("actual reservation",first)
        check("databaseInstanceId" not in first["facts"],"pre-schema marker identity fabricated")
        again=f.reserve(ledger,"actual-f1",f.DockerProvider())
        check(again==first,"exact duplicate receipt differed")
        emit("concurrent/exact duplicate no new allocation",again["allocationProofDigest"])
        collision_control(p)
        lost_reply_control(ledger)
        after=control.snapshot()
        check(after==before,"ordinary existing control changed")
        emit("ordinary unchanged",after)
        check(first["facts"]["postgres"]["systemIdentifier"]!=before["sys"],"same cluster")
        emit("distinct PG instances",{"fresh":first["facts"]["postgres"]["systemIdentifier"],
                                      "ordinary":before["sys"]})
        # Deliberate tamper in exact separately owned test root only, not product repair.
        helper=first["facts"]["containers"]["helper"]["id"]
        prior=first["facts"]["physicalVolumes"]["root"]
        p._run(["exec","--user","0:0",helper,"node","-e",
                "const fs=require('fs');const p='/br-root/.br-f1-allocation'; const f=fs.openSync(p,'a');fs.writeSync(f,'test-only-mismatch');fs.fsyncSync(f);fs.closeSync(f);"])
        try:f.reserve(ledger,"actual-f1",f.DockerProvider())
        except f.Blocked as e:emit("actual altered root marker rejects receipt",str(e))
        else:raise AssertionError("altered root marker admitted")
        quarantined=f.read_record(ledger,"actual-f1")
        check(quarantined["state"]=="blocked" and quarantined["reservation"]==first,
              "physical mismatch not durably quarantined")
        try:f.reserve(ledger,"actual-f1",f.DockerProvider())
        except f.Blocked as e:check(str(e)=="reservation_incomplete","wrong quarantine retry")
        else:raise AssertionError("quarantined reservation reopened")
        emit("physical mismatch durable quarantine retained","PASS")
        physical=p._json(["exec","--user","0:0",helper,"node","-e",
             "const fs=require('fs');const d=fs.statSync('/br-root',{bigint:true});process.stdout.write(JSON.stringify({dev:String(d.dev),ino:String(d.ino)}));"])
        check(physical=={k:prior["directory"][k] for k in ("dev","ino")},"actual test root identity changed")
        emit("owned test-only tamper root physical identity preserved",physical)
    finally:
        st=f.read_record(ledger,"actual-f1")
        if st:emit("durable ledger",st)
        try:
            cleanup(p,st)
        finally:
            control.close()
    emit("F1 actual positive + negatives", "PASS")

if __name__=="__main__":
    main()
