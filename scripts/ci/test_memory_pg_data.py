"""Synthetic fixed Memory data qualification contract. No real DB/legacy engine."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('ci', Path(__file__).with_name('linux_isolation.py'))
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)


def tap(count):
    lines = ['TAP version 13']
    for index in range(1, count + 1):
        lines.extend([f'# Subtest: synthetic {index}', f'ok {index} - synthetic {index}',
                      '  ---', '  duration_ms: 1', '  ...'])
    lines.extend([f'1..{count}', f'# tests {count}', '# suites 0', f'# pass {count}', '# fail 0',
                  '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 20'])
    return '\n'.join(lines) + '\n'


class MemoryContracts(unittest.TestCase):
    def request(self):
        return {'entry': ci.MEMORY_ENTRY, 'node_dir': '/node/bin', 'head': 'a'*40,
                'run_id': '100', 'attempt': '1', 'pg_url': ci.MEMORY_URL,
                'memory_service_id': '1234', 'memory_postmaster_started': 'fixed time'}

    def test_fixed_route_no_native_or_ambient(self):
        self.assertEqual(ci.ENTRY_HOSTED_JOBS[ci.MEMORY_ENTRY], 'postgres-memory-data')
        self.assertNotIn(ci.MEMORY_ENTRY, ci.PRIVATE_PG_ENTRIES)
        self.assertNotIn(ci.MEMORY_ENTRY, ci.LEGACY_ENTRIES)
        self.assertNotIn(ci.MEMORY_ENTRY, ci.CANDIDATE_ENTRIES)
        ci.require_active_entry(ci.MEMORY_ENTRY)
        command = ci.command_for(ci.MEMORY_ENTRY)
        self.assertEqual(ci.MEMORY_GROUPS, {
            'repo': ('tests/memory-repository-postgres.test.ts',16),
            'durable': ('tests/memory-durable-head-commit-postgres.test.ts',6),
            'domain': ('tests/memory-domain-postgres.test.ts',14),
            'http': ('tests/memory-http-postgres.test.ts',2)})
        self.assertEqual(list(ci.MEMORY_TESTS.values()), [16, 6, 14, 2])
        self.assertEqual(sum(ci.MEMORY_TESTS.values()), 38)
        self.assertEqual(command.count('node '+ci.MEMORY_PREP+' '), 8)
        for path in ci.MEMORY_TESTS:
            self.assertEqual(command.count('--test-reporter=tap ' + path + ' '), 1)
        for forbidden in ('npm ', 'pg_dump', 'pg_restore', 'build/maintenance-platform', 'memory-reader', 'memory-runtime'):
            self.assertNotIn(forbidden, command)
        self.assertEqual(command.count('canary_rc=$?'), 4)
        with patch.dict(os.environ, {'PGHOST': 'other', 'AGENT_STUDIO_PG_CONNECTION_STRING': 'other',
                                     'NODE_OPTIONS': '--require=unsafe'}, clear=True):
            env = ci.child_environment(self.request(), Path('/tmp/task'))
        self.assertEqual(env['NODE_OPTIONS'], '--no-experimental-sqlite')
        self.assertEqual(env['AGENT_STUDIO_PG_TEST_URL'], ci.MEMORY_URL)
        self.assertFalse(any(key.startswith('PG') for key in env))
        self.assertNotIn('AGENT_STUDIO_PG_CONNECTION_STRING', env)
        for bad in ({'pg_url': ci.C1_PG_URL}, {'pg_url': None}, {'memory_service_id': 'bad'},
                    {'memory_postmaster_started': ''}, {'partition': '1/16'}):
            with self.assertRaises(ci.IsolationError):
                ci.child_environment(self.request() | bad, Path('/tmp/task'))
        self.assertLess(ci.MEMORY_SECONDS, ci.MEMORY_SUPERVISOR_SECONDS)
        self.assertLess(ci.MEMORY_SUPERVISOR_SECONDS + 35, 9*60)

    def test_owned_bootstrap_uses_pg_not_historical_probe(self):
        # Exercise real bootstrap with subprocess mocked; no product import or DB.
        with tempfile.TemporaryDirectory() as d:
            root = Path(d).resolve()
            executable = root / 'node'
            executable.write_text('inert')
            request = self.request() | {'tree':'b'*40, 'node':str(executable), 'node_dir':str(root),
                                       'node_sha256':ci.digest(executable)}
            completed = subprocess.CompletedProcess([], 0, 'synthetic', '')
            with patch.object(ci, 'bootstrap_targets', return_value={}), \
                 patch.object(ci, 'path_diagnostics', return_value={'paths':{}, 'observer_uid':os.getuid()}), \
                 patch.object(ci.shutil, 'which', return_value=str(executable)), \
                 patch.object(ci.subprocess, 'run', return_value=completed) as calls:
                result = ci.verify_child_bootstrap(request, root)
            self.assertEqual(result['status'], 'PASS')
            self.assertEqual(calls.call_count, 2)
            command = calls.call_args_list[1].args[0]
            self.assertIn("require('pg').Client", command[-1])
            self.assertNotIn('sqlite', command[-1])

    def create_receipts(self, workspace):
        guard_source = workspace / ci.MEMORY_GUARD
        guard_source.parent.mkdir(parents=True)
        guard_source.write_text('inert guard fingerprint')
        request = self.request() | {'protected_sha256':{ci.MEMORY_GUARD:ci.digest(guard_source)}}
        output = workspace / '.agent-output/linux-ci-isolation' / ci.MEMORY_ENTRY
        for name in ('guard','tap','service'):
            (output/name).mkdir(parents=True)
        def write(name, content):
            target = output/name
            target.write_text(content)
            target.chmod(0o600)
            return target
        for label in ('cjs','esm','native','child'):
            write('guard/canary-'+label+'.log','startup:1\nattempt:1\n')
        for label, (file, count) in ci.MEMORY_GROUPS.items():
            name = Path(file).name
            write('tap/'+name+'.tap', tap(count))
            write('guard/'+name+'.log','startup:2\nstartup:3\nchild:3\n')
            for where in ('before','after'):
                phase = label+'-'+where
                write('service/'+phase+'.json', json.dumps({'phase':phase,'status':'PASS',
                    'systemIdentifier':'1234','postmasterStartedAt':'fixed time','database':'boardroom_memory_pg',
                    'user':'boardroom','version':'160016','autovacuum':'off','fsync':'on','prepared_max':'8',
                    'readonly':'on','otherClients':0,'prepared':0,'databases':['boardroom_memory_pg','postgres','template0','template1'],
                    'schemas':['public'],'roles':['boardroom'],'publicObjects':0}))
        return request, output, write

    def test_receipts_exact_counts_guard_and_service_fail_closed(self):
        with tempfile.TemporaryDirectory() as d:
            workspace = Path(d).resolve()
            request, output, write = self.create_receipts(workspace)
            valid = ci.memory_data_receipts(workspace,request,os.getuid())
            self.assertEqual(sum(row['tap']['tests'] for row in valid['tests'].values()),38)
            self.assertEqual(set(valid['tests']),set(ci.MEMORY_TESTS))
            self.assertEqual(len(valid['canaries']),4)
            self.assertEqual(len(valid['service_readback']),8)
            first = Path(next(iter(ci.MEMORY_TESTS))).name
            cases = [('tap/'+first+'.tap',tap(15)),('tap/'+first+'.tap',tap(17)),
                     ('tap/'+first+'.tap',tap(16).replace('# skipped 0','# skipped 1')),
                     ('guard/'+first+'.log','startup:2\nstartup:3\n'),
                     ('guard/'+first+'.log','startup:2\nstartup:3\nchild:3\nattempt:3\n'),
                     ('guard/'+first+'.log','startup:2\nstartup:3\nchild:4\n'),
                     ('guard/canary-child.log','startup:1\nattempt:2\n'),
                     ('service/repo-after.json',(output/'service/repo-after.json').read_text().replace('"otherClients": 0','"otherClients": 1')),
                     ('service/durable-after.json',(output/'service/durable-after.json').read_text().replace('"public"','"extra"')),
                     ('service/durable-before.json',(output/'service/durable-before.json').read_text().replace('"1234"','"4321"')),
                     ('tap/memory-domain-postgres.test.ts.tap',tap(13)),
                     ('tap/memory-domain-postgres.test.ts.tap',tap(15)),
                     ('tap/memory-http-postgres.test.ts.tap',tap(1)),
                     ('tap/memory-http-postgres.test.ts.tap',tap(3)),
                     ('guard/memory-http-postgres.test.ts.log','startup:2\nstartup:3\nchild:3\nattempt:3\n'),
                     ('service/domain-after.json',(output/'service/domain-after.json').read_text().replace('"prepared": 0','"prepared": 1')),
                     ('service/http-after.json',(output/'service/http-after.json').read_text().replace('"publicObjects": 0','"publicObjects": 1'))]
            for path, bad in cases:
                with self.subTest(path=path):
                    saved=(output/path).read_text()
                    write(path,bad)
                    with self.assertRaises(ci.IsolationError):
                        ci.memory_data_receipts(workspace,request,os.getuid())
                    write(path,saved)
            for missing in ('tap/memory-domain-postgres.test.ts.tap', 'guard/memory-http-postgres.test.ts.log',
                            'service/domain-before.json', 'service/http-after.json'):
                saved=(output/missing).read_text()
                (output/missing).unlink()
                with self.assertRaises(FileNotFoundError):
                    ci.memory_data_receipts(workspace,request,os.getuid())
                write(missing,saved)
            write('guard/unexpected.log','startup:5\n')
            with self.assertRaises(ci.IsolationError):
                ci.memory_data_receipts(workspace,request,os.getuid())
            (output/'guard/unexpected.log').unlink()
            (workspace/ci.MEMORY_GUARD).write_text('replacement')
            with self.assertRaises(ci.IsolationError):
                ci.memory_data_receipts(workspace,request,os.getuid())

    def test_final_gate_requires_actual_complete_transport_and_cleanup(self):
        with tempfile.TemporaryDirectory() as d:
            workspace=Path(d).resolve()
            request, output, _=self.create_receipts(workspace)
            for name in ci.MEMORY_PROTECTED:
                path=workspace/name
                if not path.exists():
                    path.parent.mkdir(parents=True,exist_ok=True)
                    path.write_text('inert fingerprint '+name)
            request['protected_sha256']={name:ci.digest(workspace/name) for name in ci.MEMORY_PROTECTED}
            dependency={'status':'ENGINE_FREE_DEPENDENCIES','synthetic':True}
            complete={'returncode':0,'timed_out':False,'signal':None,'reaped':True}
            report={'entry':ci.MEMORY_ENTRY,'candidate':'a'*40,'tree':'b'*40,'setup_complete':True,
                    'cleanup_complete':True,'exit_code':0,'command_exit':0,'errors':[],
                    'product_entry_status':'exec_attempted','cleanup_only':False,
                    'source_snapshot':{'all_blob_ids_and_modes_match':True},
                    'execution':complete,'cleanup':{'account_removed':True,'group_removed':True,
                        'remaining_processes':[],'removed_paths':['work','home','tmp','npm-cache']},
                    'pg_dependency_audit':dependency,'protected_sha256':request['protected_sha256'],
                    'memory_data':ci.memory_data_receipts(workspace,request,os.getuid())}
            private=workspace/'.agent-output/maintenance-native-diagnostics/pg-fixture/receipt.json'
            private.parent.mkdir(parents=True)
            records={
                output/'lifecycle.json':report,
                output/'launcher-transport.json':complete,
                output.parent/'final-cleanup.json':{'run_id':'100','attempt':'1','checked_entries':[ci.MEMORY_ENTRY],
                                                    'errors':[],'status':'PASS'},
                private:{'status':'PASS','stage':'complete','role':'read-only-owned-memory-service-preflight',
                         'ports':['127.0.0.1:55432'],'readback':{'systemIdentifier':'1234','postmasterStartedAt':'fixed time'}}}
            for path,value in records.items(): path.write_text(json.dumps(value))
            with patch.object(ci,'hosted_context',return_value=(workspace,workspace,'100','1')), \
                 patch.object(ci,'tool',side_effect=lambda argv,source:'a'*40 if argv[-1]=='HEAD' else 'b'*40 if argv[-1]=='HEAD^{tree}' else ''), \
                 patch.object(ci,'pg_dependency_receipt',return_value=dependency), \
                 patch.dict(os.environ,{'GITHUB_SHA':'a'*40},clear=True):
                with patch("builtins.print") as synthetic_marker:
                    self.assertEqual(ci.verify_memory_result(),0)
                synthetic_marker.assert_called_once()
                for path,bad in (
                    (output/'lifecycle.json', report | {'cleanup_complete':False}),
                    (output/'lifecycle.json', report | {'execution':complete | {'timed_out':True}}),
                    (output/'lifecycle.json', report | {'product_entry_status':'NOT_RUN'}),
                    (output/'launcher-transport.json', complete | {'reaped':False}),
                    (output.parent/'final-cleanup.json', records[output.parent/'final-cleanup.json'] | {'status':'FAIL'}),
                    (private, records[private] | {'ports':['0.0.0.0:55432']})):
                    path.write_text(json.dumps(bad))
                    with self.assertRaises(ci.IsolationError):
                        ci.verify_memory_result()
                    path.write_text(json.dumps(records[path]))

    def test_real_hook_canaries_and_node_test_child_without_engine(self):
        # All negative canaries target intercepted names/nonexistent files,
        # never an installed engine or a real executable/native object.
        node = shutil.which('node')
        self.assertIsNotNone(node)
        with tempfile.TemporaryDirectory() as d:
            workspace=Path(d).resolve()
            destination=workspace/ci.MEMORY_GUARD
            destination.parent.mkdir(parents=True)
            shutil.copyfile(Path(ci.__file__).parent/'memory-pg-no-engine.cjs', destination)
            output=workspace/'.agent-output/linux-ci-isolation/memory-data/guard'
            output.mkdir(parents=True)
            options='--no-experimental-sqlite --require='+str(destination)
            def run(label, argv, exit_code):
                log=output/(label+'.log')
                log.touch(mode=0o600)
                result=subprocess.run([node,*argv],cwd=workspace,
                    env={'PATH':os.path.dirname(node)+':/usr/bin:/bin','NODE_OPTIONS':options,
                         'BOARDROOM_MEMORY_GUARD_LOG':str(log),'GITHUB_JOB':'postgres-memory-data'},
                    text=True,capture_output=True,timeout=15)
                self.assertEqual(result.returncode,exit_code,result.stderr)
                return log.read_text().splitlines()
            for label,expr in (
                ('cjs',"require('better-sqlite3')"),('esm',"import('node:sqlite')"),
                ('native',"process.dlopen({},'/nonexistent/fixture.node')"),
                ('child',"require('node:child_process').spawn('/nonexistent/fixture')")):
                rows=run('canary-'+label,['-e',expr],97)
                self.assertEqual(len(rows),2)
                self.assertTrue(rows[0].startswith('startup:'))
                self.assertEqual(rows[1],rows[0].replace('startup:','attempt:'))
            fixture=workspace/'synthetic.test.mjs'
            fixture.write_text('import test from "node:test";test("pure",()=>{});')
            for label in ('memory-repository-postgres.test.ts','memory-domain-postgres.test.ts','memory-http-postgres.test.ts'):
                rows=run(label,['--test',str(fixture)],0)
                self.assertEqual(len(rows),3)
                self.assertEqual(rows[2],rows[1].replace('startup:','child:'))
            self.assertEqual(run('memory-reader-postgres.test.ts',['--test',str(fixture)],97),[])
            fixture.write_text('import {spawn} from "node:child_process";import test from "node:test";test("negative",()=>spawn("/nonexistent/fixture"));')
            rows=run('memory-durable-head-commit-postgres.test.ts',['--test',str(fixture)],1)
            self.assertEqual(len(rows),4)
            self.assertEqual(rows[3],rows[2].replace('child:','attempt:'))


if __name__ == '__main__':
    unittest.main()
