"""Pure fixed owner Issue-control gate regression; no DB, runner allocation or engine."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import yaml
import linux_isolation as ci

WF = yaml.load((Path(__file__).resolve().parents[2] / '.github/workflows/database-ci.yml').read_text(), Loader=yaml.BaseLoader)
GATE = WF['jobs']['dispatch-scope']['steps'][0]['run']
OWNER = {'GITHUB_REPOSITORY':'gbcdby/boardroom','GITHUB_REPOSITORY_ID':'1428690613','GITHUB_REF':'refs/heads/main',
         'GITHUB_ACTOR_ID':'137158171','GITHUB_ACTOR':'gbcdby','GITHUB_TRIGGERING_ACTOR':'gbcdby',
         'GITHUB_SHA':'a'*40,'GITHUB_RUN_ID':'100','GITHUB_RUN_ATTEMPT':'1','GITHUB_EVENT_NAME':'issues'}
MODES = {(519,7248061001):'c1-private',(520,7248061300):'memory-data',(521,7248062404):'postgres-web-only',(529,7250578916):'transaction-data',(532,7251325114):'decision-data',(538,7255678466):'memory-reader-data'}


def payload(number, issue_id):
    return {'repository':{'id':1428690613},'sender':{'id':137158171,'login':'gbcdby'},'action':'closed',
            'issue':{'number':number,'id':issue_id,'state':'closed','state_reason':'completed',
                     'title':'untrusted','body':'$(exit 99)','labels':[{'name':'candidate_mode'}]}}


class Control(unittest.TestCase):
    def gate(self, value, changes=None, raw=None):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'event.json'; output=Path(d)/'output'; output.touch()
            path.write_text(json.dumps(value) if raw is None else raw)
            env=OWNER | {'PATH':'/usr/bin:/bin','GITHUB_EVENT_PATH':str(path),'GITHUB_OUTPUT':str(output)} | (changes or {})
            result=subprocess.run(['/bin/bash','-c',GATE],env=env,capture_output=True,text=True,timeout=5)
            return result,output.read_text()

    def test_issue_only_exact_fixed_modes(self):
        for pair, mode in MODES.items():
            with self.subTest(mode=mode):
                result,output=self.gate(payload(*pair))
                self.assertEqual(result.returncode,0,result.stderr)
                self.assertEqual(output,'mode='+mode+'\n')
                self.assertIn('control_issue=%d/%d' % pair,result.stdout)
        result,output=self.gate(payload(390,7078908726))
        self.assertNotEqual(result.returncode,0);self.assertIn('RETIRED/NOT_RUN: #390',result.stdout);self.assertEqual(output,'')

    def test_issue_malformed_and_wrong_identity_fail_closed(self):
        for pair in MODES:
            valid=payload(*pair)
            for issue in ({'number':404,'id':7094364392},{'number':pair[0]+1},{'id':pair[1]+1},
                          {'number':str(pair[0])},{'id':float(pair[1])},{'state':'open'},{'state_reason':'not_planned'}):
                result,output=self.gate(valid|{'issue':valid['issue']|issue});self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')
            for field in ({'action':'reopened'},{'sender':{'id':1,'login':'gbcdby'}},{'sender':{'id':137158171,'login':'other'}},
                          {'repository':{'id':1}},{'inputs':{'candidate_mode':'true'}}):
                result,output=self.gate(valid|field);self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')
            for change in ({'GITHUB_RUN_ATTEMPT':'2'},{'GITHUB_ACTOR_ID':'1'},{'GITHUB_ACTOR':'other'},
                           {'GITHUB_TRIGGERING_ACTOR':'other'},{'GITHUB_REF':'refs/heads/other'},
                           {'GITHUB_REPOSITORY_ID':'1'},{'GITHUB_EVENT_NAME':'issue_comment'}):
                result,output=self.gate(valid,change); self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')
            for raw in ('{}','not-json',' '*1048577,json.dumps(valid).replace('"action": "closed"','"action": "reopened", "action": "closed"'),
                        json.dumps(valid).replace('"id": '+str(pair[1]),'"id": 1, "id": '+str(pair[1])), json.dumps(valid|{'invalid':float('nan')})):
                result,output=self.gate(valid,raw=raw);self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')

    def test_real_manual_truth_table_and_output_stay_exact(self):
        base={'full_matrix':'false','macos_native':'false','mb1_isolation':'false',
              'postgres_web_only':'false','postgres_regressions':'false','browser_preview':'false','candidate_mode':'false'}
        fields=list(base)[3:]
        rawbase={'repository':{'id':1428690613},'sender':{'id':137158171,'login':'gbcdby'}}
        def manual(inputs, overrides=None):
            env={'GITHUB_EVENT_NAME':'workflow_dispatch','PG_WEB_ONLY':inputs.get('postgres_web_only','false'),
                 'PG_REGRESSIONS':inputs.get('postgres_regressions','false'),'BROWSER_PREVIEW':inputs.get('browser_preview','false'),
                 'CANDIDATE_MODE':inputs.get('candidate_mode','false'),'PG_REGRESSION_PRESET':inputs.get('postgres_regression_preset','c1-private')} | (overrides or {})
            return self.gate(rawbase|{'inputs':inputs},env)
        expected={1:'postgres-web-only',2:'c1-private',4:'browser-preview',8:'candidate-pg'}
        for bits in range(16):
            inputs=base|{key:('true' if bits&(1<<i) else 'false') for i,key in enumerate(fields)}
            if bits&4:inputs['browser_preview_candidate']='approved-candidate'
            if bits&8:inputs.update(candidate_pr='12',candidate_head='b'*40,candidate_base='a'*40,candidate_tree='c'*40)
            result,output=manual(inputs)
            self.assertEqual(result.returncode==0,bits in expected,(bits,result.stderr))
            self.assertEqual(output,'mode='+expected[bits]+'\n' if bits in expected else '')
            for flag in ('full_matrix','macos_native'):
                result,output=manual(inputs|{flag:'true'});self.assertNotEqual(result.returncode,0);self.assertEqual(output,'');self.assertIn('RETIRED/NOT_RUN',result.stdout)
        for preset in ('memory-data','transaction-data','decision-data'):
            for bits in range(16):
                inputs=base|{key:('true' if bits&(1<<i) else 'false') for i,key in enumerate(fields)}|{'postgres_regression_preset':preset}
                if bits&4:inputs['browser_preview_candidate']='approved-candidate'
                if bits&8:inputs.update(candidate_pr='12',candidate_head='b'*40,candidate_base='a'*40,candidate_tree='c'*40)
                result,output=manual(inputs)
                self.assertEqual(result.returncode==0,bits==2,(preset,bits,result.stderr))
                self.assertEqual(output,'mode='+preset+'\n' if bits==2 else '')
                for flag in ('full_matrix','macos_native','mb1_isolation'):
                    result,output=manual(inputs|{flag:'true'});self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')
            result,output=manual(base|{'postgres_regressions':'true','postgres_regression_preset':preset},{'GITHUB_RUN_ATTEMPT':'2'})
            self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')
        for bits in range(16):
            inputs=base|{key:('true' if bits&(1<<i) else 'false') for i,key in enumerate(fields)}|{'postgres_regression_preset':'memory-reader-data'}
            if bits&4:inputs['browser_preview_candidate']='approved-candidate'
            if bits&8:inputs.update(candidate_pr='12',candidate_head='b'*40,candidate_base='a'*40,candidate_tree='c'*40)
            result,output=manual(inputs)
            self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')
        memory=base|{'postgres_regressions':'true','postgres_regression_preset':'memory-data'}
        self.assertEqual(manual(memory)[1],'mode=memory-data\n')
        self.assertNotEqual(manual(memory,{'GITHUB_RUN_ATTEMPT':'2'})[0].returncode,0)
        for extra in ({'postgres_regression_preset':'wrong'},{'postgres_regression_preset':''},{'postgres_web_only':'true'},{'mb1_isolation':'true'},{'candidate_mode':'true'}):
            result,output=manual(memory|extra);self.assertNotEqual(result.returncode,0);self.assertEqual(output,'')

    def test_fixed_outputs_and_manual_only_preserved(self):
        gate=WF['jobs']['dispatch-scope']
        self.assertEqual(gate['outputs'],{'mode':'${{ steps.admission.outputs.mode }}'})
        self.assertEqual(gate['steps'][0]['id'],'admission')
        def pair_expr(number,issue_id):
            return f"(github.event.issue.number == {number} && format('{{0}}', github.event.issue.id) == '{issue_id}')"
        # Exact allocation prefilter, independently built from approved IDs.
        identity_checks=" && ".join(["github.repository_id == '1428690613'", "github.event_name == 'issues'", "github.ref == 'refs/heads/main'", "github.event.action == 'closed'", "github.event.issue.state == 'closed'", "github.event.issue.state_reason == 'completed'", "github.event.sender.id == 137158171", "github.event.sender.login == 'gbcdby'", "github.actor_id == '137158171'", "github.actor == 'gbcdby'", "github.triggering_actor == 'gbcdby'"])
        controls=" || ".join(pair_expr(*pair) for pair in MODES)
        expected="${{ (github.event_name == 'workflow_dispatch' && inputs.mb1_isolation != true) || ("+identity_checks+" && ("+pair_expr(390,7078908726)+" || (github.run_attempt == '1' && ("+controls+")))) }}"
        self.assertEqual(' '.join(gate['if'].split()),expected)
        modejobs={'postgres-memory-reader-data':'memory-reader-data','postgres-regressions':'c1-private','postgres-memory-data':'memory-data','postgres-transaction-data':'transaction-data','postgres-decision-data':'decision-data','browser-dependencies':'postgres-web-only','managed-web-browser':'postgres-web-only'}
        for job,mode in modejobs.items():
            self.assertIn(f"needs.dispatch-scope.outputs.mode == '{mode}'",WF['jobs'][job]['if']);self.assertIn("needs.dispatch-scope.result == 'success'",WF['jobs'][job]['if'])
        for job in ('candidate-scope','candidate-pg','browser-preview-scope','browser-preview-producer','browser-preview-consumer','browser-preview-aggregate','mb1-isolation'):
            self.assertIn("github.event_name == 'workflow_dispatch'",WF['jobs'][job]['if'])
        for job in ('smoke','database-partitions','database-integration','database-tests','docker-native','macos-native'):
            self.assertEqual(WF['jobs'][job]['if'],'${{ false }}')
        self.assertEqual(WF['jobs']['postgres-regressions']['strategy']['matrix']['entry'],['c1-private-commit','c1-private-cleanup','c1-private-prefix'])
        self.assertEqual(list(ci.MEMORY_TESTS.values()),[16,6,14,2]);self.assertEqual(sum(ci.MEMORY_TESTS.values()),38)
        self.assertIn("format('boardroom-ignored-{0}', github.run_id)",WF['concurrency']['group'])
        # Issue events are run-id isolated, even if a malformed event reaches
        # GitHub expression evaluation before the raw-byte verifier.
        self.assertNotIn("github.event_name == 'issues'",WF['concurrency']['group'])

    def test_hosted_context_revalidates_raw_issue_per_job(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d).resolve(); source=root/'source'; temp=root/'temp'; source.mkdir();temp.mkdir(); event=root/'event.json'
            base=OWNER|{'GITHUB_ACTIONS':'true','GITHUB_WORKSPACE':str(source),'RUNNER_TEMP':str(temp),'GITHUB_EVENT_PATH':str(event)}
            for job,entries,pair in [('postgres-regressions',(*ci.C1_ENTRIES,'cleanup'),(519,7248061001)),('postgres-memory-data',(ci.MEMORY_ENTRY,'cleanup'),(520,7248061300)),('postgres-transaction-data',(ci.TRANSACTION_ENTRY,'cleanup'),(529,7250578916)),('postgres-decision-data',(ci.DECISION_ENTRY,'cleanup'),(532,7251325114)),('postgres-memory-reader-data',(ci.READER_ENTRY,'cleanup'),(538,7255678466))]:
                for entry in entries:
                    with self.subTest(job=job,entry=entry), patch.dict(os.environ,base|{'GITHUB_JOB':job},clear=True),patch.object(ci.os,'getuid',return_value=1001),patch.object(ci.sys,'platform','linux'):
                        event.write_text(json.dumps(payload(*pair)))
                        self.assertEqual(ci.hosted_context(entry),(source,temp,'100','1'))
                        for other in MODES:
                            if other==pair:continue
                            event.write_text(json.dumps(payload(*other)))
                            with self.assertRaises(ci.IsolationError):ci.hosted_context(entry)
                        event.write_text(json.dumps(payload(*pair)).replace('"action": "closed"','"action": "reopened", "action": "closed"'))
                        with self.assertRaises(ci.IsolationError):ci.hosted_context(entry)
                        event.write_text(json.dumps(payload(*pair)))
                        for changes in ({'GITHUB_RUN_ATTEMPT':'2'},{'GITHUB_ACTOR_ID':'1'},{'GITHUB_REF':'refs/heads/other'},{'GITHUB_EVENT_NAME':'issue_comment'}):
                            with patch.dict(os.environ,changes),self.assertRaises(ci.IsolationError):ci.hosted_context(entry)
                        # Existing manual policy and attempt behavior remain distinct.
                        with patch.dict(os.environ,{'GITHUB_EVENT_NAME':'workflow_dispatch'}):
                            if job == 'postgres-memory-reader-data':
                                with self.assertRaises(ci.IsolationError): ci.hosted_context(entry)
                                continue
                            self.assertEqual(ci.hosted_context(entry),(source,temp,'100','1'))
                            with patch.dict(os.environ,{'GITHUB_RUN_ATTEMPT':'2'}):
                                if job in ('postgres-memory-data','postgres-transaction-data','postgres-decision-data'):
                                    with self.assertRaises(ci.IsolationError):ci.hosted_context(entry)
                                else:self.assertEqual(ci.hosted_context(entry),(source,temp,'100','2'))


    def test_decision_exact_job_and_cross_lane_rejection(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d).resolve(); source=root/'source'; temp=root/'temp'; source.mkdir();temp.mkdir();event=root/'event.json'
            base=OWNER|{'GITHUB_ACTIONS':'true','GITHUB_WORKSPACE':str(source),'RUNNER_TEMP':str(temp),
                        'GITHUB_EVENT_PATH':str(event),'GITHUB_JOB':'postgres-decision-data'}
            for entry in (ci.DECISION_ENTRY,'cleanup'):
                with patch.dict(os.environ,base,clear=True),patch.object(ci.os,'getuid',return_value=1001),patch.object(ci.sys,'platform','linux'):
                    for pair in MODES:
                        event.write_text(json.dumps(payload(*pair)))
                        if pair==(532,7251325114):
                            self.assertEqual(ci.hosted_context(entry),(source,temp,'100','1'))
                        else:
                            with self.assertRaises(ci.IsolationError):ci.hosted_context(entry)
                    with patch.dict(os.environ,{'GITHUB_EVENT_NAME':'workflow_dispatch'}):
                        self.assertEqual(ci.hosted_context(entry),(source,temp,'100','1'))
                        for changes in ({'GITHUB_RUN_ATTEMPT':'2'},{'GITHUB_ACTOR_ID':'1'},{'GITHUB_REF':'refs/heads/other'}):
                            with patch.dict(os.environ,changes),self.assertRaises(ci.IsolationError):ci.hosted_context(entry)
                        with self.assertRaises(ci.IsolationError):ci.hosted_context(ci.TRANSACTION_ENTRY)
        job=WF['jobs']['postgres-decision-data']
        self.assertEqual(job['if'], "${{ needs.dispatch-scope.result == 'success' && needs.dispatch-scope.outputs.mode == 'decision-data' && github.run_attempt == '1' }}")
        self.assertIn("github.run_attempt == '1'",job['if'])
        self.assertEqual(job['services']['postgres']['env']['POSTGRES_INITDB_ARGS'],
                         '--set=autovacuum=off --set=max_prepared_transactions=8')
        self.assertEqual(job['services']['postgres']['env']['POSTGRES_DB'],'boardroom_decision_pg')
        self.assertEqual(job['services']['postgres']['ports'],['127.0.0.1:55432:5432'])

if __name__=='__main__':unittest.main()
