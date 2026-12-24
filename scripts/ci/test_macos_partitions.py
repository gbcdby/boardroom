#!/usr/bin/env python3
"""有限验证 macOS 原生分片的发现、失败传播与嵌套 runner 边界。"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
FULL_MATRIX = "needs.dispatch-scope.result == 'success' && (github.event_name == 'issues' || inputs.full_matrix) && inputs.postgres_web_only != true"
BROWSER_MATRIX = "needs.dispatch-scope.result == 'success' && (github.event_name == 'issues' || inputs.full_matrix || inputs.postgres_web_only)"
BROWSER_MATRIX_IF = f"${{{{ {BROWSER_MATRIX} && inputs.postgres_regressions != true }}}}"
FULL_MATRIX_IF = f"${{{{ {FULL_MATRIX} && inputs.postgres_regressions != true }}}}"
FULL_MATRIX_BROWSER_IF = f"${{{{ !cancelled() && ({BROWSER_MATRIX}) && inputs.postgres_regressions != true }}}}"


class MacosPartitionContracts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # 云端 CI 已于 2026-12-12 移除：workflow 文件不存在时，仅跳过针对 workflow 配置的断言，
        # 本地分片/观察/摘要等能力验证照常执行，不因 workflow 删除而丢失。
        workflow_path = ROOT / '.github/workflows/database-ci.yml'
        if workflow_path.exists():
            code = "import fs from 'node:fs';import YAML from 'yaml';console.log(JSON.stringify(YAML.parse(fs.readFileSync('.github/workflows/database-ci.yml','utf8'))))"
            cls.workflow = json.loads(subprocess.check_output(
                ['node', '--input-type=module', '-e', code], cwd=ROOT, text=True))
        else:
            cls.workflow = None
        cls.scripts = json.loads((ROOT / 'package.json').read_text())['scripts']
        # macOS 验收以本地 ci:local 为准：分片矩阵以 package.json 的 test:ci:macos:* 脚本为准。
        cls.local_ci = (ROOT / 'scripts/ci/local-ci.mjs').read_text()
        cls.matrix = [{'partition': f'{index}/8', 'script': f'test:ci:macos:{index}of8'}
                      for index in range(1, 9)]

    def test_cloud_macos_is_explicit_preflight_only(self):
        if self.workflow is not None:
            jobs = self.workflow['jobs']
            self.assertNotIn('macos-partitions', jobs)
            self.assertNotIn('macos-tests', jobs)
            self.assertEqual([key for key, job in jobs.items() if job.get('runs-on') == 'macos-26'], ['macos-native'])
            self.assertEqual(jobs['macos-native']['if'], "${{ github.event_name == 'workflow_dispatch' && inputs.macos_native && inputs.postgres_web_only != true && inputs.postgres_regressions != true }}")
            self.assertTrue(any(step.get('run') == 'npm run ci:local' for step in jobs['macos-native']['steps']))
            self.assertEqual(jobs['browser-dependencies']['if'], BROWSER_MATRIX_IF)
            self.assertEqual(jobs['managed-web-browser']['if'], FULL_MATRIX_BROWSER_IF)
            self.assertEqual(jobs['database-partitions']['if'], FULL_MATRIX_IF)
        # 云端 CI 移除后，macOS 分片矩阵以 package.json 脚本为准，本地 ci:local 使用同一组脚本。
        for index in range(1, 9):
            self.assertEqual(self.scripts[f'test:ci:macos:{index}of8'],
                             f'node --test --test-shard={index}/8 "tests/**/*.test.ts"')
        self.assertEqual(self.scripts['test'], 'node --test "tests/**/*.test.ts"')
        # 本地入口仍以这组分片执行 macOS 全量，并保留观察/reporter 证据采集。
        self.assertIn('const total = 8;', self.local_ci)
        self.assertIn('test-execution-reporter.mjs', self.local_ci)
        self.assertIn('test-process-observer.mjs', self.local_ci)
        self.assertNotIn('AGENT_STUDIO_PG_TEST_URL', self.local_ci)

    def test_host_preflight_only_registers_host_checks_and_never_claims_postgres(self):
        positive = self.local_ci.split('else if (darwinHostPreflight) {', 1)[1].split('  } else {', 1)[0]
        self.assertIn('tests/maintenance-darwin.acceptance.ts', positive)
        self.assertIn('tests/maintenance-platform.test.ts', positive)
        self.assertIn('tests/maintenance-objects.test.ts', positive)
        self.assertIn('"--test-timeout=60000"', positive)
        self.assertNotIn('--test-name-pattern', positive)
        self.assertNotIn('maintenance-darwin-legacy-sqlite.acceptance.ts', positive)
        self.assertNotIn('maintenance-sqlite.test.ts', positive)
        self.assertNotIn('maintenance-plan.test.ts', positive)
        self.assertIn('pgAcceptance: "NOT_RUN"', self.local_ci)
        neutral = (ROOT / 'tests/maintenance-darwin.acceptance.ts').read_text()
        legacy = (ROOT / 'tests/maintenance-darwin-legacy-sqlite.acceptance.ts').read_text()
        self.assertNotIn('better-sqlite3', neutral)
        self.assertNotIn('new Database(', neutral)
        self.assertIn('actual SQLite connection', legacy)
        self.assertIn('new Database(', legacy)
        # Invalid selector combinations must fail before spawning a test or writing a receipt.
        bad = subprocess.run(['node', 'scripts/ci/local-ci.mjs', '--darwin-host-preflight', '--no-native'],
                             cwd=ROOT, text=True, capture_output=True, timeout=15)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('--darwin-host-preflight must be used alone', bad.stderr)
        self.assertNotIn('native build:', bad.stdout)

    def test_local_shard_env_keeps_observation_and_no_nested_sharding(self):
        # 本地 shardEnv 只设置 reporter/observer，不给嵌套 runner 传 --test-shard/--test-concurrency。
        self.assertIn('--test-reporter=spec', self.local_ci)
        self.assertIn('--test-reporter-destination=stdout', self.local_ci)
        self.assertNotIn('--test-shard', self.local_ci.split('const shardEnv')[1].split('function runShard')[0])
        self.assertNotIn('--test-concurrency', self.local_ci.split('const shardEnv')[1].split('function runShard')[0])
        # 所有聚合门只针对云端 retained job；云端 CI 移除后该断言对象不存在。
        if self.workflow is not None:
            self.assertNotIn('needs.macos-partitions.result',
                             json.dumps(self.workflow))

    def test_actual_eight_partitions_cover_once_keep_failure_and_do_not_shard_nested_runner(self):
        names = [f'tests/file-{index:02d}.test.ts' for index in range(16)] + ['tests/nested/a.test.ts', 'tests/nested/b.test.ts']
        selected, receipts = [], []
        with tempfile.TemporaryDirectory(prefix='boardroom-macos-partitions-') as directory:
            for row in self.matrix:
                root = Path(directory) / row['partition'].replace('/', '-')
                (root / 'scripts/ci').mkdir(parents=True)
                (root / 'nested').mkdir()
                for name in ('test-process-observer.mjs', 'test-execution-reporter.mjs'):
                    shutil.copyfile(ROOT / 'scripts/ci' / name, root / 'scripts/ci' / name)
                for name in ('a', 'b'):
                    (root / 'nested' / f'{name}.test.mjs').write_text(
                        "import test from 'node:test';import {appendFileSync} from 'node:fs';"
                        f"test('{name}',()=>appendFileSync(process.env.BOARDROOM_NESTED_PROBE,'{name}\\n'));\n")
                for index, name in enumerate(names):
                    file = root / name
                    file.parent.mkdir(parents=True, exist_ok=True)
                    nested = ("assert.doesNotMatch(process.env.NODE_OPTIONS,/--test-(shard|concurrency)/);"
                              "const env={...process.env};delete env.NODE_TEST_CONTEXT;"
                              "execFileSync(process.execPath,['--test','nested/a.test.mjs','nested/b.test.mjs'],{env,stdio:'pipe'});") if index == 0 else ''
                    file.write_text("import test from 'node:test';import assert from 'node:assert/strict';"
                                    "import {appendFileSync} from 'node:fs';import {execFileSync} from 'node:child_process';"
                                    f"test({json.dumps(name)},()=>{{appendFileSync(process.env.BOARDROOM_MACOS_PROBE,JSON.stringify({{entry:{json.dumps(name)},partition:process.env.BOARDROOM_CI_TEST_PARTITION}})+{json.dumps(chr(10))});"
                                    + nested + ("assert.fail('deliberate macOS partition failure');" if index == 1 else '') + "});\n")
                # 本地 ci:local 的 shardEnv() 用真实绝对路径构造 reporter/observer；
                # 测试把 ROOT 替换到临时目录，验证嵌套 runner 不继承 --test-shard。
                node_options = " ".join([
                    "--test-reporter=spec",
                    "--test-reporter-destination=stdout",
                    f"--test-reporter={root}/scripts/ci/test-execution-reporter.mjs",
                    "--test-reporter-destination=stdout",
                    f"--import={root}/scripts/ci/test-process-observer.mjs",
                ])
                env = dict(os.environ, BOARDROOM_CI_TEST_PARTITION=row['partition'],
                           BOARDROOM_MACOS_PROBE=str(root / 'seen.txt'),
                           BOARDROOM_NESTED_PROBE=str(root / 'nested.txt'),
                           NODE_OPTIONS=node_options)
                env.pop('NODE_TEST_CONTEXT', None)
                command = self.scripts[row['script']]
                actual = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', command],
                                        cwd=root, env=env, text=True, stdout=subprocess.PIPE,
                                        stderr=subprocess.STDOUT, timeout=30)
                observed = [json.loads(line) for line in (root / 'seen.txt').read_text().splitlines()]
                self.assertEqual({entry['partition'] for entry in observed}, {row['partition']})
                entries = [entry['entry'] for entry in observed]
                self.assertEqual(len(entries), len(set(entries)))
                partition_index = int(row['partition'].split('/')[0]) - 1
                self.assertEqual(set(entries), set(names[partition_index::8]))
                selected.append(set(entries))
                if row['partition'] == '1/8':
                    self.assertEqual(actual.returncode, 0, actual.stdout)
                    self.assertEqual(sorted((root / 'nested.txt').read_text().splitlines()), ['a', 'b'])
                elif row['partition'] == '2/8':
                    self.assertNotEqual(actual.returncode, 0)
                    self.assertIn('deliberate macOS partition failure', actual.stdout)
                    self.assertIn(names[1], entries)
                else:
                    self.assertEqual(actual.returncode, 0, actual.stdout)
                receipts.append({'partition': row['partition'], 'script': row['script'],
                                 'command': command, 'exit': actual.returncode, 'entries': sorted(entries)})
        for index, entries in enumerate(selected):
            for other in selected[index + 1:]:
                self.assertFalse(entries & other)
        self.assertEqual(set().union(*selected), set(names))
        self.assertEqual(sum(map(len, selected)), len(names))
        print(json.dumps({'proof': 'actual-eight-partitions-and-nested-runner', 'receipts': receipts}))

    def test_local_summary_binds_candidate_and_host_and_failure_gate_exists(self):
        # macOS 验收证据由本地产生：摘要必须绑定候选 commit/tree 与主机环境，
        # 且保留"任一可执行步骤失败则非零退出"的聚合门（原云端 macOS 聚合门已移出）。
        self.assertIn('commit: git(["rev-parse", "HEAD"])', self.local_ci)
        self.assertIn('tree: git(["rev-parse", "HEAD^{tree}"])', self.local_ci)
        self.assertIn('spawnSync("sw_vers"', self.local_ci)
        self.assertIn('candidate: candidateIdentity(), host: hostEnvironment()', self.local_ci)
        self.assertIn('if (failed.length) process.exitCode = 1;', self.local_ci)
        self.assertIn('const failed = results.filter(result => !result.skipped && result.status !== 0);', self.local_ci)


if __name__ == '__main__':
    unittest.main()
