"""Fixed Decision data qualification controls: pure fixtures, no actual DB or engine."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from test_memory_pg_data import ci, tap

ENTRY = ci.DECISION_ENTRY
LANE = ci.DATA_LANES[ENTRY]
ROOTS = {'storage': ('tests/decisions-database-storage-postgres.test.ts',1),
         'purge': ('tests/decisions-purge-postgres.test.ts',1),
         'repository': ('tests/decisions-repository-postgres.test.ts',1)}


class DecisionContracts(unittest.TestCase):
    def request(self):
        return {'entry': ENTRY, 'node_dir': '/node/bin', 'head': 'a'*40, 'tree': 'b'*40,
                'run_id': '100', 'attempt': '1', 'pg_url': ci.DECISION_URL,
                'decision_service_id': '1234', 'decision_postmaster_started': 'fixed time'}

    def test_fixed_roster_bootstrap_and_scrubbed_scope(self):
        self.assertEqual(ci.DATA_JOBS, {'memory-reader-data':'postgres-memory-reader-data','memory-data':'postgres-memory-data','transaction-data':'postgres-transaction-data','decision-data':'postgres-decision-data'})
        self.assertEqual(LANE['groups'],ROOTS)
        self.assertEqual(sum(ci.DECISION_TESTS.values()),3)
        self.assertEqual(list(ci.MEMORY_TESTS.values()),[16,6,14,2])
        self.assertNotIn(ENTRY,ci.LEGACY_ENTRIES+ci.CANDIDATE_ENTRIES+ci.PRIVATE_PG_ENTRIES)
        self.assertEqual(ci.data_protected(ENTRY),ci.DECISION_PROTECTED)
        self.assertEqual(ci.data_protected(ci.MEMORY_ENTRY),ci.MEMORY_PROTECTED)
        ci.require_active_entry(ENTRY)
        command=ci.command_for(ENTRY)
        self.assertEqual(command.count('node '+ci.MEMORY_PREP+' '),6)
        self.assertEqual(command.count('canary_rc=$?'),4)
        for file,count in ROOTS.values():
            self.assertEqual(command.count('--test-reporter=tap '+file+' '),1)
            self.assertIn(file,ci.DECISION_PROTECTED)
        for token in ('memory-repository-postgres.test.ts','npm ','pg_dump','pg_restore','build/maintenance-platform'):
            self.assertNotIn(token,command)
        with patch.dict(os.environ,{'PGHOST':'bad','AGENT_STUDIO_PG_CONNECTION_STRING':'bad','NODE_OPTIONS':'--require=unsafe',
                                    'BOARDROOM_DECISION_SERVICE_IDENTIFIER':'wrong'},clear=True):
            env=ci.child_environment(self.request(),Path('/tmp/synthetic'))
        self.assertEqual(env['GITHUB_JOB'],'postgres-decision-data')
        self.assertEqual(env['NODE_OPTIONS'],'--no-experimental-sqlite')
        self.assertEqual(env['AGENT_STUDIO_PG_TEST_URL'],ci.DECISION_URL)
        self.assertEqual(env['BOARDROOM_DECISION_SERVICE_IDENTIFIER'],'1234')
        self.assertFalse(any(k.startswith('PG') or k.startswith('BOARDROOM_MEMORY_') for k in env))
        self.assertNotIn('AGENT_STUDIO_PG_CONNECTION_STRING',env)
        for bad in ({'pg_url':ci.MEMORY_URL},{'pg_url':None},{'decision_service_id':True},
                    {'decision_postmaster_started':'\n'},{'partition':'1/16'}):
            with self.assertRaises(ci.IsolationError):ci.child_environment(self.request()|bad,Path('/tmp/synthetic'))
        with tempfile.TemporaryDirectory() as d:
            root=Path(d).resolve();exe=root/'node';exe.write_text('inert')
            req=self.request()|{'node':str(exe),'node_dir':str(root),'node_sha256':ci.digest(exe)}
            with patch.object(ci,'bootstrap_targets',return_value={}), \
                 patch.object(ci,'path_diagnostics',return_value={'paths':{},'observer_uid':os.getuid()}), \
                 patch.object(ci.shutil,'which',return_value=str(exe)), \
                 patch.object(ci.subprocess,'run',return_value=subprocess.CompletedProcess([],0,'synthetic','')) as calls:
                self.assertEqual(ci.verify_child_bootstrap(req,root)['status'],'PASS')
            self.assertEqual(calls.call_count,2)
            self.assertIn("require('pg').Client",calls.call_args_list[1].args[0][-1])
            self.assertNotIn('sqlite',calls.call_args_list[1].args[0][-1])

    def receipts(self,workspace):
        for name in ci.DECISION_PROTECTED:
            target=workspace/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_text('inert '+name)
        request=self.request()|{'protected_sha256':{name:ci.digest(workspace/name) for name in ci.DECISION_PROTECTED}}
        output=workspace/'.agent-output/linux-ci-isolation'/ENTRY
        for name in ('guard','tap','service'):(output/name).mkdir(parents=True)
        def write(name,body):
            path=output/name;path.write_text(body);path.chmod(0o600);return path
        for label in ('cjs','esm','native','child'):write('guard/canary-'+label+'.log','startup:1\nattempt:1\n')
        for label,(file,count) in ROOTS.items():
            name=Path(file).name;write('tap/'+name+'.tap',tap(count));write('guard/'+name+'.log','startup:2\nstartup:3\nchild:3\n')
            for where in ('before','after'):
                phase=label+'-'+where
                write('service/'+phase+'.json',json.dumps({'phase':phase,'status':'PASS','systemIdentifier':'1234',
                    'postmasterStartedAt':'fixed time','database':'boardroom_decision_pg','user':'boardroom','version':'160016',
                    'autovacuum':'off','fsync':'on','prepared_max':'8','readonly':'on','otherClients':0,'prepared':0,
                    'databases':['boardroom_decision_pg','postgres','template0','template1'],'schemas':['public'],
                    'roles':['boardroom'],'publicObjects':0}))
        return request,output,write

    def test_exact_counts_cross_lane_and_readbacks_denials(self):
        with tempfile.TemporaryDirectory() as d:
            workspace=Path(d).resolve();request,output,write=self.receipts(workspace)
            value=ci.data_receipts(ENTRY,workspace,request,os.getuid())
            self.assertEqual(value['scope'],ENTRY);self.assertEqual(set(value['tests']),set(ci.DECISION_TESTS))
            self.assertEqual(sum(v['tap']['tests'] for v in value['tests'].values()),3)
            self.assertEqual(len(value['canaries']),4);self.assertEqual(len(value['service_readback']),6)
            for name,count in ROOTS.values():
                path='tap/'+Path(name).name+'.tap'
                for bad in (tap(count-1),tap(count+1),tap(count).replace('# skipped 0','# skipped 1'),tap(count).replace('# suites 0','# suites 1')):
                    saved=(output/path).read_text();write(path,bad)
                    with self.assertRaises(ci.IsolationError):ci.data_receipts(ENTRY,workspace,request,os.getuid())
                    write(path,saved)
            for path,bad in (
                ('guard/decisions-repository-postgres.test.ts.log','startup:2\nstartup:3\nchild:3\nattempt:3\n'),
                ('guard/decisions-database-storage-postgres.test.ts.log','startup:2\nstartup:3\n'),
                ('guard/canary-child.log','startup:1\nattempt:2\n'),
                ('service/purge-before.json',(output/'service/purge-before.json').read_text().replace('1234','4321')),
                ('service/repository-after.json',(output/'service/repository-after.json').read_text().replace('boardroom_decision_pg','boardroom_memory_pg')),
                ('service/storage-after.json',(output/'service/storage-after.json').read_text().replace('"otherClients": 0','"otherClients": 1')),
                ('service/purge-after.json',(output/'service/purge-after.json').read_text().replace('"schemas": ["public"]','"schemas": ["public", "leak"]')),
                ('service/repository-after.json',(output/'service/repository-after.json').read_text().replace('"prepared": 0','"prepared": 1'))):
                saved=(output/path).read_text();write(path,bad)
                with self.assertRaises(ci.IsolationError):ci.data_receipts(ENTRY,workspace,request,os.getuid())
                write(path,saved)
            for path in ('tap/decisions-database-storage-postgres.test.ts.tap','service/repository-after.json','guard/decisions-database-storage-postgres.test.ts.log'):
                saved=(output/path).read_text();(output/path).unlink()
                with self.assertRaises(FileNotFoundError):ci.data_receipts(ENTRY,workspace,request,os.getuid())
                write(path,saved)
            with self.assertRaises(ci.IsolationError):ci.data_receipts(ci.MEMORY_ENTRY,workspace,request,os.getuid())
            write('guard/memory-http-postgres.test.ts.log','startup:1\n')
            with self.assertRaises(ci.IsolationError):ci.data_receipts(ENTRY,workspace,request,os.getuid())

    def test_actual_guard_denials_without_engine_and_fixed_job_roster(self):
        node=shutil.which('node');self.assertIsNotNone(node)
        with tempfile.TemporaryDirectory() as d:
            workspace=Path(d).resolve();guard=workspace/ci.MEMORY_GUARD;guard.parent.mkdir(parents=True)
            shutil.copyfile(Path(ci.__file__).with_name('memory-pg-no-engine.cjs'),guard)
            output=workspace/'.agent-output/linux-ci-isolation'/ENTRY/'guard';output.mkdir(parents=True)
            def run(label,args,expected,job='postgres-decision-data'):
                path=output/(label+'.log');path.write_text('');path.chmod(0o600)
                result=subprocess.run([node,*args],cwd=workspace,env={'PATH':os.path.dirname(node)+':/usr/bin:/bin',
                    'GITHUB_JOB':job,'NODE_OPTIONS':'--no-experimental-sqlite --require='+str(guard),
                    'BOARDROOM_DECISION_GUARD_LOG':str(path)},capture_output=True,text=True,timeout=15)
                self.assertEqual(result.returncode,expected,result.stderr);return path.read_text().splitlines()
            for label,expr in (('cjs',"require('better-sqlite3')"),('esm',"import('node:sqlite')"),
                               ('native',"process.dlopen({},'/nonexistent/fixture.node')"),('child',"require('node:child_process').spawn('/nonexistent/fixture')")):
                rows=run('canary-'+label,['-e',expr],97);self.assertEqual(len(rows),2);self.assertEqual(rows[1],rows[0].replace('startup:','attempt:'))
            fixture=workspace/'synthetic.test.mjs';fixture.write_text('import test from "node:test";test("pure",()=>{});')
            for name in ci.DECISION_TESTS:
                rows=run(Path(name).name,['--test',str(fixture)],0);self.assertEqual(len(rows),3);self.assertEqual(rows[2],rows[1].replace('startup:','child:'))
            self.assertEqual(run('memory-http-postgres.test.ts',['--test',str(fixture)],97),[])
            self.assertEqual(run('decisions-database-storage-postgres.test.ts',['--test',str(fixture)],97,'postgres-memory-data'),[])
            self.assertEqual(run('decisions-database-storage-postgres.test.ts',['--test',str(fixture)],97,'postgres-transaction-data'),[])
            self.assertEqual(run('decisions-database-storage-postgres.test.ts',['--test',str(fixture)],97,'wrong'),[])
            fixture.write_text('import {spawn} from "node:child_process";import test from "node:test";test("negative",()=>spawn("/nonexistent/fixture"));')
            rows=run('decisions-database-storage-postgres.test.ts',['--test',str(fixture)],1);self.assertEqual(len(rows),4);self.assertEqual(rows[3],rows[2].replace('child:','attempt:'))

    def test_actual_fixture_preflight_with_inert_docker_protocol(self):
        # The actual JS preflight runs against a task-owned executable stub;
        # no socket/daemon/container/PG exists or is contacted by this test.
        node=shutil.which('node');self.assertIsNotNone(node)
        script=Path(ci.__file__).with_name('verify-pg-fixture.mjs').resolve()
        image='postgres@sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663'
        with tempfile.TemporaryDirectory() as d:
            root=Path(d).resolve();binpath=root/'bin';binpath.mkdir();docker=binpath/'docker'
            stub = r"""#!/usr/bin/python3
import json,os,sys
args=sys.argv[1:];cid='a'*64;iid='sha256:'+'b'*64;image=os.environ['SYNTHETIC_IMAGE'];mode=os.environ['SYNTHETIC_MODE']
assert cid in args or iid in args
with open(os.environ['SYNTHETIC_LOG'],'a') as f:f.write(json.dumps(args)+'\n')
if args[0]=='inspect': print(json.dumps({'id':cid,'imageId':iid,'requestedImage':image,'running':True}))
elif args[:2]==['image','inspect']: print(json.dumps({'id':iid,'repoDigests':[image]}))
elif args[0]=='port': print('0.0.0.0:55432' if mode=='bad-port' else '127.0.0.1:55432')
elif args[0]=='exec' and args[-1]=='--version': print('psql (PostgreSQL) 16.16')
elif args[0]=='exec':
 assert args[args.index('--dbname')+1]=='boardroom_decision_pg'
 print(json.dumps({'serverVersionNum':160016,'serverVersion':'16.16','serverBuild':'16.16 synthetic',
 'database':'boardroom_memory_pg' if mode=='bad-db' else 'boardroom_decision_pg','user':'boardroom','systemIdentifier':'1234',
 'postmasterStartedAt':'fixed time','dataDirectory':'/pg','configFile':'/pg/postgresql.conf','autovacuum':'off',
 'autovacuumSource':'configuration file','autovacuumSourceFile':'/pg/postgresql.conf','autovacuumSourceLine':1,
 'autovacuumPendingRestart':False,'autovacuumWorkers':0,'maxPreparedTransactions':8,'maxPreparedTransactionsSource':'configuration file',
 'maxPreparedTransactionsSourceFile':'/pg/postgresql.conf','maxPreparedTransactionsSourceLine':2,
 'maxPreparedTransactionsPendingRestart':False,'fsync':'on','inRecovery':False,'readOnly':'on'}))
else: raise AssertionError(args)
"""
            docker.write_text(stub);docker.chmod(0o700)
            for mode,status,count in (('valid','PASS',5),('bad-port','FAIL',3),('bad-db','FAIL',5)):
                work=root/mode;work.mkdir();log=work/'calls.jsonl'
                result=subprocess.run([node,'--no-experimental-sqlite',str(script),'--decision-data'],cwd=work,
                    env={'PATH':str(binpath)+':/usr/bin:/bin','GITHUB_ACTIONS':'true','BOARDROOM_CI_POSTGRES_CONTAINER_ID':'a'*64,
                         'SYNTHETIC_IMAGE':image,'SYNTHETIC_MODE':mode,'SYNTHETIC_LOG':str(log)},capture_output=True,text=True,timeout=15)
                self.assertEqual(result.returncode,0 if status=='PASS' else 1,result.stderr)
                receipt=json.loads((work/'.agent-output/maintenance-native-diagnostics/pg-fixture/receipt.json').read_text())
                self.assertEqual(receipt['role'],'read-only-owned-decision-service-preflight');self.assertEqual(receipt['status'],status)
                self.assertEqual(len(log.read_text().splitlines()),count)
                if status=='PASS':
                    self.assertEqual(receipt['ports'],['127.0.0.1:55432']);self.assertEqual(receipt['readback']['database'],'boardroom_decision_pg')

    def test_final_gate_consumes_exact_lane_and_cleanup(self):
        with tempfile.TemporaryDirectory() as d:
            workspace=Path(d).resolve();request,output,_=self.receipts(workspace)
            dependency={'status':'ENGINE_FREE_DEPENDENCIES','synthetic':True};complete={'returncode':0,'timed_out':False,'signal':None,'reaped':True}
            report={'entry':ENTRY,'candidate':'a'*40,'tree':'b'*40,'setup_complete':True,'cleanup_complete':True,
                    'exit_code':0,'command_exit':0,'errors':[],'product_entry_status':'exec_attempted','cleanup_only':False,
                    'source_snapshot':{'all_blob_ids_and_modes_match':True},'execution':complete,'cleanup':{'account_removed':True,
                    'group_removed':True,'remaining_processes':[],'removed_paths':['work','home','tmp','npm-cache']},
                    'pg_dependency_audit':dependency,'protected_sha256':request['protected_sha256'],
                    'decision_data':ci.data_receipts(ENTRY,workspace,request,os.getuid()),'identity':{'uid':45000,'gid':45000}}
            private=workspace/'.agent-output/maintenance-native-diagnostics/pg-fixture/receipt.json';private.parent.mkdir(parents=True)
            actual={'entry':ENTRY,'candidate':'a'*40,'tree':'b'*40,'architecture':'x86_64','uid':[45000]*4,'gid':[45000]*4,
                    'groups':[],'no_new_privs':1,'capabilities':{key:'0'*16 for key in ci.CAP_FIELDS},
                    'pid_namespace':os.readlink('/proc/self/ns/pid'),'complete_proc':True,'supervisor_visible':True}
            records={output/'lifecycle.json':report,output/'launcher-transport.json':complete,output/'child-identity.json':actual,
                output.parent/'final-cleanup.json':{'run_id':'100','attempt':'1','checked_entries':[ENTRY],'errors':[],'status':'PASS'},
                private:{'status':'PASS','stage':'complete','role':'read-only-owned-decision-service-preflight','ports':['127.0.0.1:55432'],
                    'readback':{'systemIdentifier':'1234','postmasterStartedAt':'fixed time','database':'boardroom_decision_pg','user':'boardroom','serverVersionNum':160016}}}
            for path,value in records.items():path.write_text(json.dumps(value))
            with patch.object(ci,'hosted_context',return_value=(workspace,workspace,'100','1')),\
                 patch.object(ci,'tool',side_effect=lambda argv,source:'a'*40 if argv[-1]=='HEAD' else 'b'*40 if argv[-1]=='HEAD^{tree}' else ''),\
                 patch.object(ci,'pg_dependency_receipt',return_value=dependency),patch.dict(os.environ,{'GITHUB_SHA':'a'*40},clear=True):
                with patch('builtins.print') as marker:self.assertEqual(ci.verify_data_result(ENTRY),0)
                marker.assert_called_once()
                for path,bad in ((output/'lifecycle.json',report|{'entry':'memory-data'}),
                    (output/'lifecycle.json',report|{'cleanup_complete':False}),(output/'lifecycle.json',report|{'product_entry_status':'NOT_RUN'}),
                    (output/'lifecycle.json',report|{'pg_dependency_audit':{}}),(output/'launcher-transport.json',complete|{'reaped':False}),
                    (output.parent/'final-cleanup.json',records[output.parent/'final-cleanup.json']|{'checked_entries':['memory-data']}),
                    (private,records[private]|{'role':'read-only-owned-memory-service-preflight'}),
                    (private,records[private]|{'ports':['0.0.0.0:55432']}),
                    (private,records[private]|{'readback':records[private]['readback']|{'database':'boardroom_memory_pg'}}),
                    (output/'child-identity.json',actual|{'groups':[45000]}),
                    (output/'child-identity.json',actual|{'no_new_privs':0}),
                    (output/'child-identity.json',actual|{'capabilities':actual['capabilities']|{'CapEff':'1'}}),
                    (output/'child-identity.json',actual|{'entry':'memory-data'})):
                    path.write_text(json.dumps(bad))
                    with self.assertRaises(ci.IsolationError):ci.verify_data_result(ENTRY)
                    path.write_text(json.dumps(records[path]))


if __name__=='__main__':unittest.main()
