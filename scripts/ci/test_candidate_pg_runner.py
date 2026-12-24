"""Candidate preset runner contracts; never initialize a hosted UID in these tests."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('linux_isolation', Path(__file__).with_name('linux_isolation.py'))
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)

REGRESSION = 'maintenance-pg-regressions'
C3 = 'maintenance-ready-readonly'
RUN_ID, ATTEMPT = '42', '3'


class CandidateRunnerContracts(unittest.TestCase):
    def test_presets_map_only_to_real_candidate_job_and_fixed_commands(self):
        self.assertEqual(ci.ENTRY_HOSTED_JOBS[REGRESSION], 'candidate-pg')
        self.assertEqual(ci.ENTRY_HOSTED_JOBS[C3], 'candidate-pg')
        self.assertEqual(len(ci.CANDIDATE_TESTS[REGRESSION]), 8)
        self.assertEqual(len(ci.CANDIDATE_TESTS[C3]), 1)
        for entry in (REGRESSION, C3):
            command = ci.command_for(entry)
            self.assertEqual(command.count('node --test --test-concurrency=1 --test-reporter=tap '),
                             len(ci.CANDIDATE_TESTS[entry]))
            for path in ci.CANDIDATE_TESTS[entry]:
                self.assertIn(path, command)
            with self.assertRaises(ci.IsolationError):
                ci.command_for(entry, '1/16')

    def test_candidate_pg_environment_and_identity_are_distinct(self):
        for entry, url in ((REGRESSION, ci.PG_URL), (C3, None)):
            request = {'entry': entry, 'node_dir': '/opt/node/bin', 'head': 'a' * 40,
                       'tree': 'b' * 40, 'run_id': RUN_ID, 'attempt': ATTEMPT,
                       'pg_url': url, 'candidate_admission': {'controller_sha': 'c' * 40}}
            env = ci.child_environment(request, Path('/owned/stage'))
            self.assertEqual(env['GITHUB_JOB'], 'candidate-pg')
            self.assertEqual(env['GITHUB_SHA'], request['head'])
            self.assertEqual(env['BOARDROOM_CI_CONTROLLER_SHA'], 'c' * 40)
            self.assertEqual(env['BOARDROOM_CI_SUBJECT_SHA'], request['head'])
            self.assertEqual(env['BOARDROOM_CI_SUBJECT_TREE'], request['tree'])
            self.assertIn('/ci-pg16-tools/usr/lib/postgresql/16/bin', env['PATH'])
            self.assertEqual(env.get('AGENT_STUDIO_PG_TEST_URL'), url)
            self.assertNotIn('GITHUB_TOKEN', env)
            self.assertNotIn('PGHOST', env)
            with self.assertRaises(ci.IsolationError):
                ci.child_environment(request | {'pg_url': None if url else ci.PG_URL}, Path('/owned/stage'))

    def test_diff_modes_and_paths_fail_closed(self):
        valid_path = 'tests/fixtures/maintenance-backup-lifecycle.ts'
        def raw(oldmode='100644', newmode='100644', oldsha='a'*40, newsha='b'*40,
                status='M', path=valid_path):
            return f':{oldmode} {newmode} {oldsha} {newsha} {status}\0{path}\0'
        self.assertEqual(ci.candidate_diff_paths(REGRESSION, raw()), [valid_path])
        self.assertEqual(ci.candidate_diff_paths(REGRESSION, raw(oldmode='000000', oldsha='0'*40, status='A')),
                         [valid_path])
        for invalid in ('', raw(path='package.json'), raw(newmode='120000'), raw(newmode='100755'),
                        raw(status='D'), raw(status='R100'), raw() + raw(),
                        raw(oldmode='000000', oldsha='a'*40,status='A')):
            with self.subTest(invalid=invalid), self.assertRaises(ci.IsolationError):
                ci.candidate_diff_paths(REGRESSION, invalid)
        with self.assertRaises(ci.IsolationError):
            ci.candidate_diff_paths(C3, raw())

    def test_actual_git_scope_and_admission_receipt_preflight(self):
        def git(root, *args):
            return subprocess.run(['git', '-C', str(root), *args], check=True, text=True,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.strip()
        def commit(root):
            git(root, 'add', '.')
            git(root, '-c', 'user.name=CI Contract', '-c', 'user.email=ci@example.invalid',
                'commit', '-qm', 'fixture')
            return git(root, 'rev-parse', 'HEAD')

        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory).resolve()
            controller, candidate, temporary = (workspace / name for name in
                                                ('ci-controller', 'ci-candidate', 'runner-temp'))
            controller.mkdir()
            temporary.mkdir()
            git(controller, 'init', '-q')
            fixture = 'tests/fixtures/maintenance-backup-lifecycle.ts'
            for name in ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py', 'scripts/ci/pg_dependency_guard.py', fixture):
                path = controller / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('test fixture\n')
            base = commit(controller)
            subprocess.run(['git', 'clone', '-q', str(controller), str(candidate)], check=True)
            (candidate / fixture).write_text('changed test fixture\n')
            head = commit(candidate)
            tree = git(candidate, 'rev-parse', 'HEAD^{tree}')
            env = {'GITHUB_WORKSPACE': str(workspace), 'RUNNER_TEMP': str(temporary),
                   'GITHUB_REPOSITORY': 'gbcdby/boardroom', 'GITHUB_REPOSITORY_ID': '1428690613',
                   'GITHUB_ACTOR_ID': '137158171', 'GITHUB_ACTOR': 'gbcdby',
                   'GITHUB_TRIGGERING_ACTOR': 'gbcdby', 'GITHUB_EVENT_NAME': 'workflow_dispatch',
                   'GITHUB_REF': 'refs/heads/main', 'GITHUB_SHA': base,
                   'GITHUB_JOB': 'candidate-pg', 'GITHUB_ACTIONS': 'true',
                   'GITHUB_RUN_ID': RUN_ID, 'GITHUB_RUN_ATTEMPT': ATTEMPT}
            receipt = {'schema_version': 1, 'repository_id': 1428690613, 'repository': 'gbcdby/boardroom',
                       'actor_id': 137158171, 'actor': 'gbcdby', 'run_id': int(RUN_ID), 'run_attempt': int(ATTEMPT),
                       'preset': REGRESSION, 'pr': 512, 'controller_sha': base, 'base_sha': base,
                       'subject_sha': head, 'subject_tree': tree}
            admission = temporary / 'boardroom-candidate-admission.json'
            def write(value):
                admission.write_text(json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n')
            with mock.patch.dict(ci.os.environ, env, clear=True), \
                 mock.patch.object(ci, '__file__', str(controller / 'scripts/ci/linux_isolation.py')):
                write(receipt)
                self.assertEqual(ci.candidate_receipt(REGRESSION, candidate, temporary, RUN_ID, ATTEMPT),
                                 (receipt, [fixture]))
                for change in ({'subject_tree': '0'*40}, {'subject_sha': base}, {'controller_sha': '0'*40},
                               {'preset': C3}, {'pr': True}, {'run_attempt': 1}, {'actor_id': 1},
                               {'repository_id': 7}, {'unexpected': 'field'}):
                    write(receipt | change)
                    with self.subTest(change=change), self.assertRaises(ci.IsolationError):
                        ci.candidate_receipt(REGRESSION, candidate, temporary, RUN_ID, ATTEMPT)
                write(receipt)
                for change in ({'GITHUB_ACTOR': 'other'}, {'GITHUB_TRIGGERING_ACTOR': 'other'},
                               {'GITHUB_REF': 'refs/heads/untrusted'}, {'GITHUB_EVENT_NAME': 'issues'},
                               {'GITHUB_REPOSITORY_ID': '1'}):
                    with mock.patch.dict(ci.os.environ, change), self.subTest(change=change), self.assertRaises(ci.IsolationError):
                        ci.candidate_receipt(REGRESSION, candidate, temporary, RUN_ID, ATTEMPT)
                admission.write_text(json.dumps(receipt, indent=2))
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_receipt(REGRESSION, candidate, temporary, RUN_ID, ATTEMPT)
                write(receipt)
                # Recovery uses the audited launcher but not other damaged
                # tracked controller material or the candidate receipt.
                (controller / 'package.json').write_text('unrelated setup damage\n')
                self.assertEqual(ci.candidate_controller(workspace, cleanup=True), controller)
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_receipt(REGRESSION, candidate, temporary, RUN_ID, ATTEMPT)
                git(controller, 'restore', 'package.json')
                (controller / 'scripts/ci/linux_isolation.py').write_text('damaged launcher\n')
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_controller(workspace, cleanup=True)
                git(controller, 'restore', 'scripts/ci/linux_isolation.py')
                (candidate / fixture).write_text('dirty\n')
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_receipt(REGRESSION, candidate, temporary, RUN_ID, ATTEMPT)
                git(candidate, 'restore', fixture)
                # Even an exact admitted new tree cannot change production/CI paths.
                (candidate / 'package.json').write_text('new product config\n')
                bad_head = commit(candidate)
                write(receipt | {'subject_sha': bad_head, 'subject_tree': git(candidate, 'rev-parse', 'HEAD^{tree}')})
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_receipt(REGRESSION, candidate, temporary, RUN_ID, ATTEMPT)

    def test_candidate_job_mapping_and_cleanup_survive_absent_candidate(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory).resolve()
            controller, temporary = workspace / 'ci-controller', workspace / 'runner-temp'
            controller.mkdir()
            temporary.mkdir()
            env = {'GITHUB_WORKSPACE': str(workspace), 'RUNNER_TEMP': str(temporary),
                   'GITHUB_JOB': 'candidate-pg', 'GITHUB_ACTIONS': 'true',
                   'GITHUB_RUN_ID': RUN_ID, 'GITHUB_RUN_ATTEMPT': ATTEMPT}
            with mock.patch.dict(ci.os.environ, env, clear=True), mock.patch.object(ci.sys, 'platform', 'linux'), \
                 mock.patch.object(ci.os, 'getuid', return_value=1001), \
                 mock.patch.object(ci, 'candidate_controller', return_value=controller):
                self.assertEqual(ci.hosted_context('cleanup'), (controller, temporary, RUN_ID, ATTEMPT))
                for entry in ('full-suite', 'pg-native', 'sqlite'):
                    with self.assertRaises(ci.IsolationError):
                        ci.hosted_context(entry)
                (workspace / 'ci-candidate').mkdir()
                self.assertEqual(ci.hosted_context(REGRESSION), (workspace / 'ci-candidate', temporary, RUN_ID, ATTEMPT))
                with mock.patch.dict(ci.os.environ, {'GITHUB_JOB': 'database-integration'}):
                    for entry in (REGRESSION, C3):
                        with self.assertRaises(ci.IsolationError):
                            ci.hosted_context(entry)

    def test_both_candidates_probe_exact_private_pg_and_do_not_open_sqlite(self):
        node = Path('/usr/bin/node')
        tools = {name: {'available': True, 'path': '/private/bin/' + name}
                 for name in ci.PG_PROGRAMS}
        for entry in (REGRESSION, C3):
            request = {'entry': entry, 'head': 'head', 'tree': 'tree', 'node': str(node),
                       'node_sha256': 'node-digest', 'pg_tools': {}}
            with mock.patch.multiple(ci, bootstrap_targets=mock.DEFAULT, path_diagnostics=mock.DEFAULT,
                                     child_environment=mock.DEFAULT, digest=mock.DEFAULT,
                                     verify_pg_tools=mock.DEFAULT) as patches, \
                 mock.patch.object(ci.shutil, 'which', return_value=str(node)), \
                 mock.patch.object(ci.Path, 'resolve', return_value=node), \
                 mock.patch.object(ci.subprocess, 'run', return_value=SimpleNamespace(
                     returncode=0, stdout='program (PostgreSQL) 16.15', stderr='')) as run:
                patches['path_diagnostics'].return_value = {'paths': tools}
                patches['child_environment'].return_value = {'PATH': '/private/bin'}
                patches['digest'].return_value = 'node-digest'
                patches['verify_pg_tools'].return_value = {'verified': True}
                report = ci.verify_child_bootstrap(request, Path('/private'))
                self.assertEqual(report['status'], 'PASS')
                argv = [call.args[0] for call in run.call_args_list]
                self.assertIn("require('pg').Client", argv[1][2])
                self.assertNotIn('sqlite', argv[1][2])
                self.assertNotIn('binding', argv[1][2])
                self.assertNotIn('new ', argv[1][2])
                self.assertNotIn(':memory:', argv[1][2])
                self.assertEqual(argv[2:], [['/private/bin/' + name, '--version'] for name in ci.PG_PROGRAMS])
                self.assertEqual(patches['verify_pg_tools'].call_count, 1)

    def test_tap_receipt_requires_owned_ordinary_file(self):
        import hashlib
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory).resolve()
            output = workspace / '.agent-output/linux-ci-isolation' / C3 / 'candidate-tap'
            output.mkdir(parents=True)
            path = next(iter(ci.CANDIDATE_TESTS[C3]))
            log = output / (Path(path).name + '.tap')
            payload = ('TAP version 13\n# Subtest: control\nok 1 - control\n'
                       "  ---\n  duration_ms: 1.0\n  type: 'test'\n  ...\n"
                       '1..1\n# tests 1\n# suites 0\n# pass 1\n'
                       '# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0\n').encode()
            log.write_bytes(payload)
            receipt = ci.candidate_tap_receipts(workspace, C3, os.getuid())
            self.assertEqual(receipt[path]['sha256'], hashlib.sha256(payload).hexdigest())
            self.assertEqual(receipt[path]['pass'], 1)
            self.assertEqual(receipt[path]['bytes'], len(payload))
            os.link(log, workspace / 'hardlink')
            with self.assertRaises(ci.IsolationError):
                ci.candidate_tap_receipts(workspace, C3, os.getuid())
            (workspace / 'hardlink').unlink()
            log.unlink()
            (workspace / 'alternate').write_bytes(payload)
            log.symlink_to(workspace / 'alternate')
            with self.assertRaises(OSError):
                ci.candidate_tap_receipts(workspace, C3, os.getuid())

    def test_real_node_reporter_nested_suite_and_skip_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = Path(directory) / 'fixture.test.mjs'
            fixture.write_text("import { describe, test, it } from 'node:test';\n"
                               "describe('suite', () => { it('one', () => {}); "
                               "describe('inner suite', () => { it('two', () => {}); }); });\n"
                               "describe('empty suite', () => {});\n"
                               "test('outer', async t => { await t.test('nested', async t => {"
                               "await t.test('deep', () => {}); }); });\n"
                               "test('plain # TODO title', t => { t.diagnostic('control'); });\n")
            argv = ['node', '--test', '--test-concurrency=1', '--test-reporter=tap', str(fixture)]
            result = subprocess.run(argv, text=True, capture_output=True, check=True, timeout=10)
            summary = ci.candidate_tap_summary(result.stdout, 6)
            self.assertEqual(summary['pass'], 6)
            self.assertEqual(summary['suites'], 3)
            for old, new in (('        ok 1 - deep\n', ''),
                             ('        1..1\n', ''),
                             ('# suites 3\n', '# suites 2\n')):
                broken = result.stdout.replace(old, new, 1)
                self.assertNotEqual(broken, result.stdout)
                with self.subTest(old=old), self.assertRaises(ci.IsolationError):
                    ci.candidate_tap_summary(broken, 6)
            fixture.write_text("import test from 'node:test';\n"
                               "test.skip('not executed', () => {});\n")
            result = subprocess.run(argv, text=True, capture_output=True, check=True, timeout=10)
            with self.assertRaises(ci.IsolationError):
                ci.candidate_tap_summary(result.stdout, 1)

    def test_tap_rejects_missing_failed_skipped_and_inconsistent_results(self):
        def record(number, title, kind='test'):
            return (f'# Subtest: {title}\nok {number} - {title}\n'
                    f"  ---\n  duration_ms: 1.0\n  type: '{kind}'\n  ...\n")
        def tap(tests=2, passed=2, fails=0, cancelled=0, skipped=0, todo=0, suites=0,
                records=None, plan=2):
            body = record(1, 'one') + record(2, 'two') if records is None else records
            return (f'TAP version 13\n{body}1..{plan}\n# tests {tests}\n# suites {suites}\n# pass {passed}\n'
                    f'# fail {fails}\n# cancelled {cancelled}\n# skipped {skipped}\n# todo {todo}\n'
                    '# duration_ms 23.4\n')
        good = tap()
        self.assertEqual(ci.candidate_tap_summary(good, 2)['pass'], 2)
        invalids = ('', tap(records=''), tap(records=record(1, 'one')),
                    tap(records=record(1,'one') + record(1,'duplicate')),
                    tap(records=record(1,'one') + record(3,'gap')),
                    tap(plan=1), tap(plan=3), tap(tests=0, passed=0),
                    tap(tests=3, passed=3), tap(suites=1),
                    good.replace('ok 2 - two', 'not ok 2 - two'),
                    good.replace('ok 2 - two', 'ok 2 - two # SKIP: not run'),
                    good.replace('ok 2 - two', 'ok 2 - two # TODO'),
                    good.replace('# Subtest: two\n', ''),
                    good.replace('ok 2 - two\n', ''),
                    good.replace("  type: 'test'\n  ...\n1..2", "  type: 'test'\n1..2"),
                    good.replace("  type: 'test'", "  type: 'broken'", 1),
                    good.replace('1..2\n', '1..2\n1..2\n'),
                    good.replace('# skipped 0\n',''), good+good,
                    tap(passed=1, skipped=1), tap(passed=1, fails=1),
                    tap(passed=1, cancelled=1), tap(passed=1, todo=1))
        for invalid in invalids:
            with self.subTest(invalid=invalid), self.assertRaises(ci.IsolationError):
                ci.candidate_tap_summary(invalid, 2)

if __name__ == '__main__':
    unittest.main()
