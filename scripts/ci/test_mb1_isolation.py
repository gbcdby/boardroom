"""Pure MB1 gate/runner checks: no Docker invocation or database."""
import json
import contextlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import yaml
import mb1_isolation as m

WORKFLOW=Path(__file__).resolve().parents[2]/".github/workflows/database-ci.yml"
PLAN=yaml.load(WORKFLOW.read_text(),Loader=yaml.BaseLoader)
JOB=PLAN["jobs"]["mb1-isolation"]
INPUTS={"mb1_isolation":"true","postgres_regressions":"false","postgres_web_only":"false",
        "browser_preview":"false","browser_preview_candidate":"","full_matrix":"false","macos_native":"false",
        "candidate_mode":"false","candidate_preset":"maintenance-pg-regressions","postgres_regression_preset":"c1-private","candidate_pr":"",
        "candidate_head":"","candidate_base":"","candidate_tree":""}
ENV={"GITHUB_REPOSITORY":"gbcdby/boardroom","GITHUB_REPOSITORY_ID":"1428690613",
     "GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_REF":"refs/heads/main","GITHUB_ACTOR_ID":"137158171",
     "GITHUB_ACTOR":"gbcdby","GITHUB_TRIGGERING_ACTOR":"gbcdby","GITHUB_RUN_ATTEMPT":"1","GITHUB_RUN_ID":"100","GITHUB_SHA":"a"*40}


class Tests(unittest.TestCase):
    def test_exclusive_workflow(self):
        self.assertEqual(JOB["if"],"${{ github.event_name == 'workflow_dispatch' && inputs.mb1_isolation == true }}")
        self.assertNotIn("services",JOB);self.assertNotIn("strategy",JOB);self.assertNotIn("needs",JOB)
        self.assertEqual(JOB["permissions"],{"contents":"read"})
        self.assertEqual(JOB["cache-mode"],"none")
        self.assertEqual(JOB["runs-on"],"ubuntu-24.04")
        self.assertEqual(PLAN["on"]["workflow_dispatch"]["inputs"]["mb1_isolation"]["default"],"false")
        self.assertEqual(PLAN["on"]["workflow_dispatch"]["inputs"]["candidate_preset"]["options"],
                         ["maintenance-pg-regressions","maintenance-ready-readonly"])
        for name in ("dispatch-scope","candidate-scope","candidate-pg","browser-preview-scope",
                     "browser-preview-producer","browser-preview-consumer","browser-preview-aggregate"):
            self.assertIn("inputs.mb1_isolation != true",PLAN["jobs"][name]["if"])
        self.assertIn("boardroom-mb1-isolation-main",PLAN["concurrency"]["group"])
        self.assertEqual(JOB["steps"][1]["with"]["persist-credentials"],"false")
        self.assertEqual(JOB["steps"][2]["uses"],"./.github/actions/assert-cache-mode")
        self.assertNotIn("npm ",json.dumps(JOB))
        self.assertNotIn("services",JOB)

    def test_exact_gate_rejects_wrong_event_and_conflicts(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"event.json"
            for changes, fields, ok in [({}, {},True),({"GITHUB_REF":"refs/heads/dev"},{},False),
                 ({"GITHUB_EVENT_NAME":"issues"},{},False),({"GITHUB_ACTOR_ID":"1"},{},False),
                 ({"GITHUB_RUN_ATTEMPT":"2"},{},False),({},{"full_matrix":"true"},False),
                 ({},{"candidate_mode":"true"},False),({},{"postgres_regressions":"true"},False),({},{"postgres_regression_preset":"memory-data"},False),({},{"postgres_regression_preset":"transaction-data"},False),({},{"postgres_regression_preset":"decision-data"},False),
                 ({},{"postgres_web_only":"true"},False),({},{"browser_preview":"true"},False),
                 ({},{"macos_native":"true"},False),({},{"candidate_pr":"1"},False),
                 ({},{"mb1_isolation":True},False),({},{"extra":"x"},False)]:
                msg={"repository":{"id":1428690613},"sender":{"id":137158171,"login":"gbcdby"},
                     "inputs":dict(INPUTS,**fields)}
                path.write_text(json.dumps(msg))
                env=dict(os.environ,**ENV,GITHUB_EVENT_PATH=str(path));env.update(changes)
                r=subprocess.run(["bash","-c",JOB["steps"][0]["run"]],env=env,capture_output=True)
                self.assertEqual(r.returncode==0,ok,(changes,fields,r.stderr))

    def test_safe_optional_omission_and_closed_diagnostics(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"event.json"
            env=dict(os.environ,**ENV,GITHUB_EVENT_PATH=str(path))
            mandatory={"mb1_isolation":"true","full_matrix":"false"}
            base={"repository":{"id":1428690613},"sender":{"id":137158171,"login":"gbcdby"}}
            def probe(inputs, category=None, overrides=None, raw=None):
                payload=dict(base,inputs=inputs)
                if overrides:payload.update(overrides)
                path.write_text(json.dumps(payload) if raw is None else raw)
                r=subprocess.run(["bash","-c",JOB["steps"][0]["run"]],env=env,capture_output=True,text=True)
                if category:
                    self.assertEqual(r.returncode,1)
                    self.assertEqual(r.stdout,"")
                    self.assertEqual(r.stderr,"MB1 admission denied: "+category+"\n")
                else:
                    self.assertEqual(r.returncode,0,r.stderr)
                    self.assertEqual(r.stdout,"MB1 admission accepted\n")
                    self.assertEqual(r.stderr,"")
            probe(mandatory)
            probe(INPUTS)
            for key in INPUTS.keys()-mandatory.keys():
                probe({k:v for k,v in INPUTS.items() if k!=key})
                probe(dict(mandatory,**{key:None}),"input-schema")
                probe(dict(mandatory,**{key:"unexpected-secret-canary"}),"input-conflict")
            for inputs in ({},{"mb1_isolation":"true"},{"full_matrix":"false"},dict(mandatory,full_matrix="true"),
                           dict(mandatory,mb1_isolation="false")):
                probe(inputs,"input-conflict")
            for inputs in (None,[],True,1,"string",dict(mandatory,extra="secret"),
                           dict(mandatory,full_matrix=False),dict(mandatory,mb1_isolation=True)):
                probe(inputs,"input-schema")
            probe(mandatory,"event-identity",{"sender":{"id":1,"login":"gbcdby"}})
            probe(mandatory,"event-identity",{"repository":{"id":1}})
            probe(mandatory,"event-payload",raw="not-json-secret")
            probe(mandatory,"event-payload",raw=json.dumps(dict(base,inputs=mandatory))*2)
            probe(mandatory,"event-payload",raw="[]")
            duplicate=json.dumps(dict(base,inputs=mandatory)).replace(
                '"mb1_isolation": "true"','"mb1_isolation": "false", "mb1_isolation": "true"')
            probe(mandatory,"event-payload",raw=duplicate)
            probe(mandatory,"event-payload",raw=json.dumps(dict(base,inputs=mandatory,extra=float("nan"))))
            probe(mandatory,"event-payload",raw=" " * 1048577)
            probe(mandatory,"event-identity",{"sender":{"id":137158171.0,"login":"gbcdby"}})

    def test_existing_scope_remains_compatible_and_conflict_refused(self):
        gate=PLAN["jobs"]["dispatch-scope"]["steps"][0]["run"]
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"event.json"
            base={"repository":{"id":1428690613},"sender":{"id":137158171,"login":"gbcdby"}}
            for event,web,c1,mb1,ok in [
                ("workflow_dispatch","true","false","false",True),
                ("workflow_dispatch","false","true","false",True),
                ("workflow_dispatch","true","false","true",False),
                ("workflow_dispatch","false","true","true",False),
                ("issues","false","false",None,False)]:
                payload=dict(base)
                if event=="issues":
                    payload.update(action="closed",issue={"id":7078908726,"number":390,
                        "state":"closed","state_reason":"completed"})
                else:
                    payload["inputs"]=dict(INPUTS,mb1_isolation=mb1,postgres_web_only=web,postgres_regressions=c1)
                path.write_text(json.dumps(payload))
                output=Path(d)/"output"
                output.write_text("")
                env=dict(os.environ,**ENV,GITHUB_EVENT_PATH=str(path),GITHUB_OUTPUT=str(output),PG_WEB_ONLY=web,PG_REGRESSIONS=c1)
                env["GITHUB_EVENT_NAME"]=event
                r=subprocess.run(["bash","-c",gate],env=env,capture_output=True)
                self.assertEqual(r.returncode==0,ok,(event,web,c1,mb1,r.stderr))
                if event=="issues": self.assertIn(b"RETIRED/NOT_RUN: #390",r.stdout)

    def test_runner_fixed_arguments_and_log_gate(self):
        args=m.create_args("owned","owned","blocked")
        self.assertIn("--pull=never",args);self.assertIn("--read-only",args)
        self.assertIn("1000:1000",args);self.assertIn(m.IMAGE_ID,args)
        self.assertNotIn("--privileged",args);self.assertNotIn("--volume",args);self.assertNotIn("--mount",args)
        self.assertEqual(m.parse_logs(m.MARKER+"\n","normal"),[m.MARKER])
        self.assertEqual(len(m.parse_logs(m.MARKER+"\nMB1_SYNTHETIC_DESCENDANT:13:14\n","blocked")),2)
        for text,mode in [("", "normal"),(m.MARKER+"\nextra","normal"),(m.MARKER,"blocked")]:
            with self.assertRaises(RuntimeError):m.parse_logs(text,mode)
        self.assertEqual(subprocess.run(["sh","-n"],input=m.PROBE,text=True).returncode,0)

    def test_remote_env_rejected_before_socket_or_cli(self):
        for key in ("DOCKER_HOST","DOCKER_CONTEXT","DOCKER_TLS_VERIFY","DOCKER_CONFIG"):
            with patch.dict(m.os.environ,{key:"remote"},clear=True),patch.object(m,"socket_identity") as call:
                with self.assertRaisesRegex(RuntimeError,"ambient-docker"):m.local_daemon()
                call.assert_not_called()
        with patch.object(m,"_DAEMON",(1,2,3,0,0)),patch.object(m,"local_daemon",return_value=(1,2,3,0,0)),patch.object(m.subprocess,"run",return_value=subprocess.CompletedProcess([],0,"","")) as call:
            m.docker("inspect","a"*64)
            self.assertEqual(call.call_args.args[0],["/usr/bin/docker","--host","unix:///run/docker.sock","inspect","a"*64])
            self.assertEqual(call.call_args.kwargs["env"],m.DOCKER_ENV)
        with patch.object(m,"_DAEMON",(1,2,3,0,0)),patch.object(m,"local_daemon",return_value=(9,2,3,0,0)),patch.object(m.subprocess,"run") as call:
            with self.assertRaisesRegex(RuntimeError,"binding-changed"):m.docker("kill","ignored")
            call.assert_not_called()

    def test_strict_top_rows(self):
        top="PID PPID COMMAND\n100 50 sh\n101 100 sh\n102 101 sleep\n"
        self.assertEqual(m.parse_top(top)[102],(101,"sleep"))
        for bad in ("sh sleep",top+"103 101 sleep\n",top.replace("102 101","101 101"),
                    top.replace("102 101 sleep","102 101 sleeper"),top.replace("PPID","OTHER")):
            with self.assertRaises(RuntimeError):m.parse_top(bad)

    def test_descendants_bound_to_actual_host_identity(self):
        cid="a"*64; group="/system.slice/docker-"+cid+".scope"
        top="PID PPID COMMAND\n100 50 sh\n101 100 sh\n102 101 sleep\n"
        procs={pid:{"pid":pid,"ppid":ppid,"comm":comm,"ns_pid":ns,
                    "namespace":(4,5),"birth":pid*10,"group":group}
               for pid,ppid,comm,ns in [(100,50,"sh",1),(101,100,"sh",13),(102,101,"sleep",14)]}
        def observed(rows=procs,marker="MB1_SYNTHETIC_DESCENDANT:13:14",members="100\n101\n102\n",host=100):
            with patch.object(m,"observe_process",side_effect=lambda p:rows[p]),patch.object(m,"path_identity",return_value=(4,8)),patch.object(m,"group_identity",return_value=(7,8)),patch.object(m,"read_small",return_value=members),patch.object(m,"populated",return_value=True),patch.object(m,"birth",side_effect=lambda p:rows[p]["birth"]):
                return m.observe_descendants(cid,host,marker,top)
        self.assertEqual(observed()["group"],"/sys/fs/cgroup"+group)
        for key,val in [("ppid",50),("namespace",(4,8)),("group","/other"),("ns_pid",15),("comm","sh")]:
            with self.assertRaises(RuntimeError):observed(procs|{102:dict(procs[102],**{key:val})})
        for marker in ("MB1_SYNTHETIC_DESCENDANT:14:13","MB1_SYNTHETIC_DESCENDANT:13:13"):
            with self.assertRaises(RuntimeError):observed(marker=marker)
        with self.assertRaises(RuntimeError):observed(members="100\n101\n999\n")
        with self.assertRaises(RuntimeError):observed(host=999)

    def test_same_birth_absence_before_removal(self):
        obs={"processes":[{"pid":100,"birth":1000},{"pid":101,"birth":1010}],
             "group":"/sys/fs/cgroup/system.slice/docker-"+"a"*64+".scope","group_identity":(1,2),"proc_mount":(8,9),
             "cgroup_mount":(8,9)}
        with patch.object(m,"path_identity",return_value=(8,9)),patch.object(m,"birth",side_effect=[FileNotFoundError(),2020]),patch.object(m,"group_identity",side_effect=FileNotFoundError()):
            self.assertEqual(m.verify_reaped(obs)["cgroup"],"absent")
        with patch.object(m,"path_identity",return_value=(8,9)),patch.object(m,"birth",side_effect=[FileNotFoundError(),2020]),patch.object(m,"group_identity",return_value=(1,2)),patch.object(m,"populated",return_value=False):
            self.assertEqual(m.verify_reaped(obs)["cgroup"],"same-inode-empty")
        for birth,group,populated in [([1000,2020],(1,2),False),([1,2],(1,3),False),([1,2],(1,2),True)]:
            with patch.object(m,"path_identity",return_value=(8,9)),patch.object(m,"birth",side_effect=birth),patch.object(m,"group_identity",return_value=group),patch.object(m,"populated",return_value=populated):
                with self.assertRaises(RuntimeError):m.verify_reaped(obs)
        with patch.object(m,"path_identity",return_value=(8,9)),patch.object(m,"birth",side_effect=PermissionError()):
            with self.assertRaises(PermissionError):m.verify_reaped(obs)

    def test_blocked_stderr_prevents_success(self):
        cid="a"*64
        live={"Id":cid,"State":{"Running":True,"Pid":100,"ExitCode":0,"OOMKilled":False,"Error":""}}
        dead={"Id":cid,"State":{"Running":False,"Pid":0,"ExitCode":1,"OOMKilled":False,"Error":""}}
        def done(stdout="",stderr="",rc=0):return subprocess.CompletedProcess([],rc,stdout,stderr)
        with patch.object(m,"own",side_effect=[live,live,dead,dead]),patch.object(m,"check_config"),patch.object(m,"docker",side_effect=[done(cid),done(),done(m.MARKER+"\nMB1_SYNTHETIC_DESCENDANT:13:14\n","unexpected"),done(),done(),done("", "Error: No such object: "+cid,1)]) as call:
            rec={}
            with self.assertRaisesRegex(RuntimeError,"blocked-control-stderr"):m.run_case("blocked",rec,m.time.monotonic()+3)
            self.assertNotEqual(rec["status"],"SYNTHETIC_PASS")
            self.assertFalse(any(c.args[0]=="top" for c in call.call_args_list))

    def test_kill_only_exact_id_and_reap_before_remove(self):
        cid="a"*64
        live={"Id":cid,"State":{"Running":True,"Pid":100,"ExitCode":0,"OOMKilled":False,"Error":""}}
        dead={"Id":cid,"State":{"Running":False,"Pid":0,"ExitCode":137,"OOMKilled":False,"Error":""}}
        logs=m.MARKER+"\nMB1_SYNTHETIC_DESCENDANT:13:14\n"
        calls=[]
        def cli(*args,**kwargs):
            calls.append(args)
            if args[0]=="create":out=cid
            elif args[0]=="logs":out=logs
            elif args[0]=="top" and kwargs.get("check") is False:
                return subprocess.CompletedProcess([],1,"","container "+cid+" is not running")
            elif args[0]=="top":out="PID PPID COMMAND\n100 50 sh\n101 100 sh\n102 101 sleep\n"
            elif args[0]=="wait":out="137"
            elif args[0]=="inspect" and ("rm",cid) in calls:
                return subprocess.CompletedProcess([],1,"","Error: No such object: "+cid)
            else:out=""
            return subprocess.CompletedProcess([],0,out,"")
        def reaped(_):
            calls.append(("verified-reaped",))
            return {"cgroup":"same-inode-empty"}
        for fail in (False,True):
            calls.clear()
            with patch.object(m,"docker",side_effect=cli),patch.object(m,"check_config"),patch.object(m,"own",side_effect=[live,live,live,dead,dead,dead]),patch.object(m,"observe_descendants",return_value={"same":True}),patch.object(m,"verify_reaped",side_effect=RuntimeError("still-present") if fail else reaped),patch.object(m.time,"sleep"):
                rec={}
                if fail:
                    with self.assertRaisesRegex(RuntimeError,"still-present"):m.run_case("blocked",rec,m.time.monotonic()+3)
                    self.assertNotIn(("rm",cid),calls)
                else:
                    m.run_case("blocked",rec,m.time.monotonic()+3)
                    self.assertEqual(rec["status"],"SYNTHETIC_PASS")
                    self.assertLess(calls.index(("verified-reaped",)),calls.index(("rm",cid)))
                self.assertEqual([c for c in calls if c[0]=="kill"],[("kill","--signal","KILL",cid)])

    def test_closed_probe_failure_protocol_and_no_raw_values(self):
        # Execute only the fixed pure shell helper with synthetic functions,
        # never the actual proc/sysfs/container probe.
        helper="\n".join(line for line in m.PROBE.splitlines() if line.startswith(("deny()","expect()")))
        for script,rc,stderr in [
            ("expect uid expected printf expected",0,""),
            ("expect uid expected printf secret-canary",91,"MB1_SYNTHETIC_DENIED:uid\n"),
            ("bad() { printf expected; printf secret-canary >&2; return 1; }; expect gid expected bad",91,"MB1_SYNTHETIC_DENIED:gid\n"),
            ("deny groups-nonempty",91,"MB1_SYNTHETIC_DENIED:groups-nonempty\n"),
        ]:
            proc=subprocess.run(["sh","-c",helper+"\n"+script],capture_output=True,text=True)
            self.assertEqual((proc.returncode,proc.stdout,proc.stderr),(rc,"",stderr))
        for text,exit_code,expected in [
            ("MB1_SYNTHETIC_DENIED:groups-nonempty\n",91,"groups-nonempty"),
            ("MB1_SYNTHETIC_DENIED:groups-nonempty\n",1,None),
            ("MB1_SYNTHETIC_DENIED:secret-canary\n",91,None),
            ("secret-canary\n",91,None),("",91,None),
            ("MB1_SYNTHETIC_DENIED:uid\nMB1_SYNTHETIC_DENIED:gid\n",91,None),
        ]:
            rec={}
            denial=m.observe_logs(rec,subprocess.CompletedProcess([],0,"secret-canary",text))
            with self.assertRaisesRegex(RuntimeError,"synthetic-control-failed"):
                m.terminal_failure(rec,exit_code,denial,"synthetic-control-failed")
            self.assertEqual(rec.get("denial"),expected)
            self.assertNotIn("secret-canary",json.dumps(rec))
        self.assertIn('test -z "$groups" || deny groups-nonempty',m.PROBE)
        self.assertNotIn('group-add',m.create_args("owned","owned","normal"))

    def test_normal_failure_retains_terminal_state_and_cleanup(self):
        cid="a"*64
        dead={"Id":cid,"State":{"Running":False,"Pid":0,"ExitCode":91,"OOMKilled":False,"Error":"secret-canary"}}
        def done(stdout="",stderr="",rc=0):return subprocess.CompletedProcess([],rc,stdout,stderr)
        with patch.object(m,"own",side_effect=[dead,dead,dead,dead]),patch.object(m,"check_config"),patch.object(m,"docker",side_effect=[
            done(cid),done(),done("", "MB1_SYNTHETIC_DENIED:groups-nonempty\n"),done(),done(),done("", "Error: No such object: "+cid,1)]):
            rec={}
            with self.assertRaisesRegex(RuntimeError,"synthetic-control-failed"):
                m.run_case("normal",rec,m.time.monotonic()+3)
            self.assertTrue(rec["removed"])
            self.assertEqual(rec["status"],"FAIL_CLOSED")
            self.assertEqual(rec["denial"],"groups-nonempty")
            self.assertEqual(rec["state"],{"Running":False,"Pid":0,"ExitCode":91,"OOMKilled":False,"error_present":True})
            self.assertEqual(rec["cleanup_state"],rec["state"])
            self.assertNotIn("secret-canary",json.dumps(rec))

    def test_cli_and_receipt_closed_error_labels(self):
        env={"GITHUB_RUN_ID":"100","GITHUB_JOB":"mb1-isolation","GITHUB_SHA":"a"*40}
        for error,expected in (
            (RuntimeError("secret-canary"),"unclassified"),
            (RuntimeError("private secret canary"),"unclassified"),
            (RuntimeError("container-id"),"unclassified"),
            (m.GateFailure("secret-canary"),"unclassified"),
            (m.GateFailure("container-id"),"container-id"),
            (OSError("private secret canary"),"unclassified"),
        ):
            with self.subTest(expected=expected),tempfile.TemporaryDirectory() as d:
                output=Path(d)/"mb1-isolation-receipt.json"
                stderr=io.StringIO()
                with patch.dict(m.os.environ,env,clear=True),patch.object(m,"local_daemon",side_effect=error),contextlib.redirect_stderr(stderr):
                    self.assertEqual(m.cli(["mb1",str(output)]),1)
                result=json.loads(output.read_text())
                self.assertEqual(result["status"],"FAIL_CLOSED")
                self.assertEqual(result["error"],expected)
                self.assertEqual(stderr.getvalue(),"MB1_SYNTHETIC_FAIL:"+expected+"\n")
                self.assertNotIn("secret",json.dumps(result))
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            self.assertEqual(m.cli(["mb1"]),1)
        self.assertEqual(stderr.getvalue(),"MB1_SYNTHETIC_FAIL:fixed-receipt-only\n")

    def test_image_fail_closed(self):
        def done(stdout,code=0):return subprocess.CompletedProcess([],code,stdout,"")
        row={"Id":m.IMAGE_ID,"Os":"linux","Architecture":"amd64","RepoDigests":[m.IMAGE]}
        with patch.object(m.platform,"system",return_value="Linux"),patch.object(m.platform,"machine",return_value="x86_64"):
            with patch.object(m,"docker",side_effect=[done("linux/amd64 28.0.4"),done(json.dumps([row]))]) as fake:
                provider=m.prepare_image()
                self.assertEqual(provider["image_id"],m.IMAGE_ID)
                self.assertEqual(provider["server_version"],"28.0.4")
                self.assertFalse(provider["server_version_suffix_present"])
                self.assertEqual(fake.call_count,2)
            with patch.object(m,"docker",side_effect=[done("linux/amd64 28.0.4-secretcanary"),done(json.dumps([row]))]):
                provider=m.prepare_image()
                self.assertEqual(provider["server_version"],"28.0.4")
                self.assertTrue(provider["server_version_suffix_present"])
                self.assertNotIn("secretcanary",json.dumps(provider))
            for version in ("linux/amd64", "linux/arm64 28.0.4", "linux/amd64 secret-canary"):
                with patch.object(m,"docker",return_value=done(version)):
                    with self.assertRaisesRegex(RuntimeError,"x64-version"):m.prepare_image()
            for bad in [dict(row,Id="sha256:"+"0"*64),dict(row,Architecture="arm64"),dict(row,RepoDigests=[])]:
                with patch.object(m,"docker",side_effect=[done("linux/amd64 28.0.4"),done(json.dumps([bad]))]):
                    with self.assertRaises(RuntimeError):m.prepare_image()
        with patch.object(m.platform,"machine",return_value="aarch64"),patch.object(m,"docker") as fake:
            with self.assertRaisesRegex(RuntimeError,"x64"):m.prepare_image()
            fake.assert_not_called()

    def test_absence_is_not_daemon_failure(self):
        ref="a"*64
        def done(rc,error):return subprocess.CompletedProcess([],rc,"",error)
        self.assertTrue(m.absent(done(1,"Error: No such object: "+ref),ref))
        self.assertFalse(m.absent(done(1,"Cannot connect to Docker daemon"),ref))
        self.assertFalse(m.absent(done(1,"Error: No such object: other"),ref))
        self.assertFalse(m.absent(done(0,"Error: No such object: "+ref),ref))

    def test_foreign_container_never_adopted(self):
        bad={"Id":"a"*64,"Image":m.IMAGE_ID,"Name":"/owned","Config":{"Labels":{m.LABEL:"other"}}}
        with patch.object(m,"docker",return_value=subprocess.CompletedProcess([],0,json.dumps([bad]),"")) as fake:
            with self.assertRaisesRegex(RuntimeError,"owner-unknown"):m.own("a"*64,"owned","owned")
            self.assertEqual(fake.call_args.args[0],"inspect")


if __name__=="__main__":unittest.main()
