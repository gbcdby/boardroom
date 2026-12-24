"""Candidate preset runner contracts; never initialize a hosted UID in these tests."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import shutil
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
        self.assertEqual(ci.CANDIDATE_TESTS[REGRESSION], {
            'tests/maintenance-backup-lifecycle-postgres.test.ts': 18,
            'tests/maintenance-control-sql-postgres.test.ts': 28,
            'tests/maintenance-controller-history-postgres.test.ts': 9,
            'tests/maintenance-mutex-heartbeat-postgres.test.ts': 7,
            'tests/maintenance-source-facts-postgres.test.ts': 23,
            'tests/maintenance-mutex-lifecycle-postgres.test.ts': 22,
            'tests/maintenance-source-audit-postgres.test.ts': 11,
            'tests/maintenance-source-lock-lifecycle-postgres.test.ts': 19,
        })
        self.assertEqual(sum(ci.CANDIDATE_TESTS[REGRESSION].values()), 137)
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
                       'pg_url': url, 'candidate_admission': {'controller_sha': 'c' * 40},
                       'candidate_native_sha256': 'd' * 64}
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
            self.assertEqual(env['NODE_OPTIONS'], '--no-experimental-sqlite')
            self.assertEqual(env['BOARDROOM_CANDIDATE_PRESET'], entry)
            self.assertEqual(env['BOARDROOM_CANDIDATE_NATIVE_SHA256'], 'd' * 64)
            for invalid in (None, '', 'e'*63, 'not-a-hash'):
                with self.assertRaises(ci.IsolationError):
                    ci.child_environment(request | {'candidate_native_sha256': invalid}, Path('/owned/stage'))
            with self.assertRaises(ci.IsolationError):
                ci.child_environment(request | {'pg_url': None if url else ci.PG_URL}, Path('/owned/stage'))

    def test_guard_actual_synthetic_canaries_and_child_receipts(self):
        # These names are trapped before any module resolution or native load.
        # The only positive test imports node:assert; no DB/engine files exist.
        node = shutil.which('node')
        self.assertIsNotNone(node)
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory).resolve()
            guard = workspace / 'scripts/ci/candidate-pg-no-sqlite.cjs'
            guard.parent.mkdir(parents=True)
            shutil.copyfile(Path(__file__).with_name(guard.name), guard)
            # Two inert header-compatible bodies; synthetic positive only
            # invokes a sentinel instead of real native dlopen.
            valid = bytearray(80)
            valid[:7] = b'\x7fELF\x02\x01\x01'
            valid[16:20] = b'\x03\x00\x3e\x00'
            valid[79] = 1
            wrong = bytes(valid[:-1]) + b'\x02'
            valid = bytes(valid)
            sentinel = workspace / 'sentinel.cjs'
            sentinel.write_text("process.dlopen=()=>{process.stdout.write('synthetic-not-loaded\\n')};\n")
            import hashlib
            expected_native = hashlib.sha256(valid).hexdigest()
            request = {'entry': REGRESSION, 'candidate_native_sha256': expected_native,
                       'protected_sha256': {'scripts/ci/' + guard.name: ci.digest(guard)}}
            for entry in (REGRESSION, C3):
                request['entry'] = entry
                output = workspace / '.agent-output/linux-ci-isolation' / entry / 'candidate-guard'
                output.mkdir(parents=True)
                def run(logname, argv, expected, sentinel_only=False, expected_hash=expected_native):
                    log = output / logname
                    log.write_bytes(b'')
                    log.chmod(0o600)
                    env = {'PATH': os.environ['PATH'], 'BOARDROOM_CANDIDATE_PRESET': entry,
                           'BOARDROOM_CANDIDATE_GUARD_LOG': str(log),
                           'BOARDROOM_CANDIDATE_NATIVE_SHA256': expected_hash,
                           'NODE_OPTIONS': '--no-experimental-sqlite ' + ('--require=' + str(sentinel) + ' ' if sentinel_only else '') + '--require=' + str(guard)}
                    result = subprocess.run([node, *argv], env=env, cwd=workspace,
                                            capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, expected, result.stderr)
                    if sentinel_only:
                        self.assertEqual(result.stdout, 'synthetic-not-loaded\n' if expected == 0 else '')
                    return log
                # A same-name but invalid file, symlink, and arbitrary relative
                # .node must be denied before dlopen/normal resolution. No
                # actual native file or SQLite module is present.
                addon = workspace / 'build/maintenance-platform/maintenance-source-files-linux-x64.node'
                addon.parent.mkdir(parents=True, exist_ok=True)
                if addon.exists(): addon.unlink()
                addon.write_bytes(b'x' * 64)
                addon.chmod(0o700)
                run('canary-native.log', ['-e', f'process.dlopen({{}},{json.dumps(str(addon))})'], 97)
                addon.unlink()
                fake = addon.with_name('other.node')
                fake.write_bytes(b'x' * 64)
                fake.chmod(0o700)
                addon.symlink_to(fake)
                run('canary-native.log', ['-e', f'process.dlopen({{}},{json.dumps(str(addon))})'], 97)
                addon.unlink()
                fake.unlink()
                run('canary-native.log', ['-e', "require('./unknown.node')"], 97)
                addon.write_bytes(valid)
                addon.chmod(0o700)
                self.assertEqual(ci.candidate_native_digest(workspace, os.getuid(), expected_native), expected_native)
                invoke = ['-e', f'process.dlopen({{}},{json.dumps(str(addon))})']
                run('canary-native.log', invoke, 0, sentinel_only=True)
                addon.write_bytes(wrong)
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_native_digest(workspace, os.getuid(), expected_native)
                run('canary-native.log', invoke, 97, sentinel_only=True)
                addon.write_bytes(valid)
                run('canary-native.log', invoke, 97, sentinel_only=True, expected_hash='')

                for label, expression in (('cjs', "require('node:sqlite')"),
                                          ('esm', "import('better-sqlite3')"),
                                          ('native', "process.dlopen({},'/nonexistent/fixture.node')")):
                    run('canary-' + label + '.log', ['-e', expression], 97)
                fixture = workspace / 'ordinary.test.cjs'
                fixture.write_text("require('node:test')('pure test',()=>require('node:assert').ok(true));\n")
                for test in ci.CANDIDATE_TESTS[entry]:
                    log = run(Path(test).name + '.log', ['--test', str(fixture)], 0)
                verified = ci.candidate_guard_receipts(workspace, request, os.getuid())
                self.assertEqual(set(verified['tests']), set(ci.CANDIDATE_TESTS[entry]))
                self.assertEqual(verified['native_sha256'], expected_native)
                for value in verified['tests'].values():
                    self.assertEqual(value['attempts'], 0)
                    self.assertGreaterEqual(value['children'], 1)
                original = log.read_bytes()
                for invalid in (b'', b'startup:1\n', b'child:1\nstartup:1\n',
                                b'startup:1\nchild:2\nstartup:2\n',
                                b'startup:1\nstartup:1\nchild:1\n', original + b'attempt:1\n',
                                b'startup:1\nstartup:2\nchild:2\nchild:2\n'):
                    log.write_bytes(invalid)
                    with self.subTest(invalid=invalid), self.assertRaises(ci.IsolationError):
                        ci.candidate_guard_receipts(workspace, request, os.getuid())
                log.write_bytes(original)
                log.chmod(0o644)
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_guard_receipts(workspace, request, os.getuid())
                log.chmod(0o600)
                log.unlink()
                with self.assertRaises(OSError):
                    ci.candidate_guard_receipts(workspace, request, os.getuid())
                log.write_bytes(original)
                log.chmod(0o600)
                guard.write_bytes(guard.read_bytes() + b'\n')
                with self.assertRaises(ci.IsolationError):
                    ci.candidate_guard_receipts(workspace, request, os.getuid())
                shutil.copyfile(Path(__file__).with_name(guard.name), guard)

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
            for name in ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py', 'scripts/ci/pg_dependency_guard.py', 'scripts/ci/candidate-pg-no-sqlite.cjs', fixture):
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
