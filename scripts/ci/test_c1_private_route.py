"""Synthetic C1 route checks only; no database, account or process namespace changes."""
import importlib.util
import json
import os
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('ci', Path(__file__).with_name('linux_isolation.py'))
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)


def tap(entry, change=0):
    # Build synthetic nested TAP with real top-level titles and exact counts.
    titles = tuple(title.replace('#', r'\#') for title in ci.C1_TITLES[entry])
    count = ci.C1_TESTS[entry][1] + change
    nested = count - len(titles)
    body = ['TAP version 13']
    for index, title in enumerate(titles, 1):
        body.append('# Subtest: ' + title)
        if index == 1 and nested:
            for n in range(1,nested+1):
                body += [f'    # Subtest: fixture {n}', f'    ok {n} - fixture {n}', '      ---', '      duration_ms: 1', '      ...']
            body.append(f'    1..{nested}')
        body += [f'ok {index} - {title}', '  ---', '  duration_ms: 1', '  ...']
    body += [f'1..{len(titles)}', f'# tests {count}', '# suites 0', f'# pass {count}',
             '# fail 0','# cancelled 0','# skipped 0','# todo 0','# duration_ms 20']
    return '\n'.join(body)+'\n'


class C1Contracts(unittest.TestCase):
    def request(self, entry):
        return {'entry':entry, 'node_dir':'/node/bin', 'head':'a'*40, 'run_id':'100',
                'attempt':'1', 'pg_url':ci.C1_PG_URL, 'c1_service_id':'1234', 'c1_postmaster_started':'fixed time'}

    def test_fixed_commands_and_strict_environment(self):
        for entry, (path, count) in ci.C1_TESTS.items():
            cmd = ci.command_for(entry)
            self.assertIn(path, cmd)
            self.assertNotIn('full-suite', cmd)
            self.assertNotIn('sqlite.test.ts', cmd)
            self.assertIn('c1-no-sqlite.cjs', cmd)
            self.assertIn('c1-guard-canary.cjs', cmd)
            self.assertIn('verify-c1-private-service.mjs after', cmd)
            env = ci.child_environment(self.request(entry), Path('/tmp/task'))
            self.assertEqual(env['BOARDROOM_TEST_PG_C1_PRIVATE'], '1')
            self.assertEqual(env['AGENT_STUDIO_PG_TEST_URL'], ci.C1_PG_URL)
            self.assertNotIn('AGENT_STUDIO_PG_CONNECTION_STRING', env)
            self.assertFalse(any(key.startswith('PG') for key in env))
            for change in ({'pg_url':ci.PG_URL}, {'pg_url':None}, {'c1_service_id':'bad'}, {'c1_postmaster_started':''}):
                with self.assertRaises(ci.IsolationError):
                    ci.child_environment(self.request(entry) | change, Path('/tmp/task'))

    def test_preflight_rejections_leave_no_stage_request_or_privileged_action(self):
        entry = 'c1-private-prefix'
        real_readlink = os.readlink
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            source = root / 'source'
            receipt = source / '.agent-output/maintenance-native-diagnostics/pg-fixture/receipt.json'
            receipt.parent.mkdir(parents=True)
            stage = root / 'stage'
            node = root / 'node'
            node.write_text('synthetic executable')
            good = {'status':'PASS','role':'read-only-owned-c1-service-preflight','stage':'complete',
                    'ports':['127.0.0.1:55432'],
                    'readback':{'database':'boardroom_c1','user':'boardroom','systemIdentifier':'1234',
                                'postmasterStartedAt':'fixed time'}}
            boot = '12345678-1234-1234-1234-123456789abc'
            for name, payload, identity, dsn in (
                ('missing', None, boot, ci.C1_PG_URL),
                ('malformed', '{', boot, ci.C1_PG_URL),
                ('wrong shape', '[]', boot, ci.C1_PG_URL),
                ('missing readback', json.dumps(good | {'readback':{}}), boot, ci.C1_PG_URL),
                ('missing ports', json.dumps({k:v for k,v in good.items() if k != 'ports'}), boot, ci.C1_PG_URL),
                ('wildcard ports', json.dumps(good | {'ports':['0.0.0.0:55432','[::]:55432']}), boot, ci.C1_PG_URL),
                ('extra wildcard port', json.dumps(good | {'ports':['127.0.0.1:55432','[::]:55432']}), boot, ci.C1_PG_URL),
                ('wrong port', json.dumps(good | {'ports':['127.0.0.1:5432']}), boot, ci.C1_PG_URL),
                ('invalid identity', json.dumps(good | {'readback':good['readback'] | {'systemIdentifier':1234}}), boot, ci.C1_PG_URL),
                ('invalid boot', json.dumps(good), '-'*36, ci.C1_PG_URL),
                ('wrong dsn', json.dumps(good), boot, ci.PG_URL),
            ):
                with self.subTest(name=name):
                    receipt.unlink(missing_ok=True)
                    if payload is not None:
                        receipt.write_text(payload)
                    with patch.object(ci, 'hosted_context', return_value=(source,root,'100','1')), \
                         patch.object(ci, 'validate_stage_parent'), patch.object(ci, 'stage_directory', return_value=stage), \
                         patch.object(ci.shutil, 'which', return_value=str(node)), \
                         patch.object(ci, 'tool', side_effect=['a'*40,'b'*40,'']) as tools, \
                         patch.object(ci.os, 'readlink', side_effect=lambda path,*a,**kw: 'pid:[123]' if str(path)=='/proc/self/ns/pid' else real_readlink(path,*a,**kw)), \
                         patch.object(Path, 'read_text', return_value=identity), \
                         patch.dict(ci.os.environ, {'GITHUB_SHA':'a'*40,'AGENT_STUDIO_PG_TEST_URL':dsn}, clear=True), \
                         patch.object(ci, 'write_json') as write, patch.object(ci, 'run_command') as run:
                        with self.assertRaises(ci.IsolationError):
                            ci.frontend(entry)
                        self.assertEqual(tools.call_count, 3)
                        write.assert_not_called()
                        run.assert_not_called()
                    self.assertFalse(stage.exists())

    def test_private_fixture_port_assertion_rejects_non_loopback_publication(self):
        # Exercise the exact Node readback validator as a pure function: no Docker,
        # PostgreSQL process, package installation or filesystem receipt.
        source = '''
import assert from "node:assert/strict";
import { assertPrivateFixturePorts as check } from "./scripts/ci/verify-pg-fixture.mjs";
assert.doesNotThrow(() => check(["127.0.0.1:55432"]));
for (const ports of [undefined, null, [], "127.0.0.1:55432", ["0.0.0.0:55432"],
  ["[::]:55432"], ["0.0.0.0:55432", "[::]:55432"],
  ["127.0.0.1:55432", "[::]:55432"], ["127.0.0.1:55432", "127.0.0.1:55432"],
  ["127.0.0.1:5432"], ["127.0.0.2:55432"]]) {
  assert.throws(() => check(ports), { code: "fixture_port_mismatch" });
}
'''
        result = subprocess.run(['node', '--input-type=module', '-e', source],
                                cwd=Path(__file__).resolve().parents[2],
                                text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_actual_node_reporter_escapes_c1_title(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'title.test.mjs'
            title = ci.C1_TITLES['c1-private-commit'][0]
            path.write_text('import test from "node:test"; test(' + json.dumps(title) +
                            ', async t => { for(let i=0;i<4;i++) await t.test("nested "+i,()=>{}); });')
            result = subprocess.run(['node', '--test', '--test-reporter=tap', str(path)],
                                    text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(ci.candidate_tap_summary(result.stdout, 5)['tests'], 5)
            self.assertIn('# Subtest: ' + title.replace('#', r'\#'), result.stdout)

    def test_receipts_fail_closed_on_wrong_counts_titles_guard_or_service(self):
        entry='c1-private-prefix'
        with tempfile.TemporaryDirectory() as d:
            workspace=Path(d).resolve()
            output=workspace/'.agent-output/linux-ci-isolation'/entry/'c1'
            output.mkdir(parents=True)
            request=self.request(entry)
            base={'status':'PASS','systemIdentifier':'1234','postmasterStartedAt':'fixed time',
                  'database':'boardroom_c1','user':'boardroom','otherClients':0,'prepared':0,
                  'databases':['boardroom_c1','postgres','template0','template1']}
            for phase in ('before','after'):
                (output/(phase+'.json')).write_text(json.dumps(base | {'phase':phase}))
            (output/'test.tap').write_text(tap(entry))
            (output/'canary.log').write_text('startup:1\nattempt:1\n')
            (output/'guard.log').write_text('startup:2\nstartup:3\nchild:3\n')
            result=ci.c1_receipts(workspace,request,os.getuid())
            self.assertEqual(result['scope'],'PARTIAL_PG')
            self.assertEqual(result['tap']['tests'],9)
            for name, bad in (
                ('test.tap',tap(entry,1)),
                ('test.tap',tap(entry).replace(ci.C1_TITLES[entry][0],'wrong title')),
                ('guard.log','startup:2\nchild:3\n'),
                ('guard.log','startup:2\nchild:2\nattempt:2\n'),
                ('canary.log','startup:1\nattempt:2\n'),
                ('after.json',json.dumps(base | {'phase':'after','otherClients':1})),
                ('after.json',json.dumps(base | {'phase':'after','systemIdentifier':'4567'})),
                ('after.json',json.dumps(base | {'phase':'after','databases':['boardroom_c1','extra','postgres','template0','template1']})),
            ):
                with self.subTest(name=name):
                    f=output/name
                    saved=f.read_bytes()
                    f.write_text(bad)
                    try:
                        with self.assertRaises(ci.IsolationError): ci.c1_receipts(workspace,request,os.getuid())
                    finally: f.write_bytes(saved)


if __name__ == '__main__':
    unittest.main()
