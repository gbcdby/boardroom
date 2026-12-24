import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const wf = YAML.parse(fs.readFileSync(new URL('../../.github/workflows/database-ci.yml', import.meta.url), 'utf8'), {
  uniqueKeys: true,
});
const jobs = wf.jobs;
const inputs = wf.on.workflow_dispatch.inputs;
const pg = jobs['candidate-pg'];
const scope = jobs['candidate-scope'];
const variants = ['maintenance-pg-regressions', 'maintenance-ready-readonly'];

test('候选 PG 入口仅手动显式选择固定 preset，历史全量默认退役', () => {
  assert.equal(inputs.candidate_mode.type, 'boolean');
  assert.equal(inputs.candidate_mode.default, false);
  assert.deepEqual(inputs.candidate_preset.options, variants);
  assert.equal(inputs.candidate_preset.type, 'choice');
  for (const field of ['candidate_pr', 'candidate_head', 'candidate_base', 'candidate_tree']) {
    assert.equal(inputs[field].type, 'string');
    assert.equal(inputs[field].default, '');
  }
  assert.deepEqual(Object.keys(wf.on).sort(), ['issues', 'workflow_dispatch']);
  assert.deepEqual(wf.on.issues.types, ['closed']);
  assert.equal(inputs.full_matrix.default, false);
  assert.equal(inputs.browser_preview.default, false);
  assert.equal(inputs.macos_native.default, false);
});

test('候选入口经过显式准入，不启动已退役历史矩阵或浏览器预览', () => {
  assert.match(jobs['dispatch-scope'].if, /github.event_name == 'workflow_dispatch' && inputs.mb1_isolation != true/);
  assert.match(jobs['dispatch-scope'].if, /github.event.issue.number == 390/);
  assert.match(jobs['dispatch-scope'].if, /7078908726/);
  assert.match(jobs['dispatch-scope'].if, /github.event.sender.id == 137158171/);
  assert.match(jobs['dispatch-scope'].steps[0].run, /RETIRED\/NOT_RUN: #390/);
  assert.doesNotMatch(wf.concurrency.group, /boardroom-manual-ci-main|github.event_name == 'issues'/);
  for (const job of ['smoke','database-partitions','database-integration','database-tests','macos-native','docker-native']) {
    assert.equal(jobs[job].if, '${{ false }}');
  }
  for (const job of ['browser-preview-scope', 'browser-preview-producer', 'browser-preview-consumer', 'browser-preview-aggregate']) {
    assert.match(jobs[job].if, /inputs.browser_preview == true && inputs.candidate_mode != true/);
  }
  assert.equal(scope.needs, 'dispatch-scope');
  assert.match(scope.if, /needs.dispatch-scope.result == 'success' && github.event_name == 'workflow_dispatch' && inputs.candidate_mode == true/);
  assert.equal(pg.needs, 'candidate-scope');
  assert.deepEqual(Object.keys(jobs).filter(s => s.startsWith('candidate-')).sort(), ['candidate-pg', 'candidate-scope']);
  assert.equal(pg.strategy, undefined);
});

test('所有者准入、只读权限、平台缓存隔离、固定无凭据检出', () => {
  for (const j of [scope, pg]) {
    assert.deepEqual(j.permissions, {contents: 'read', 'pull-requests': 'read'});
    assert.equal(j['cache-mode'], 'none');
    // Runner 2.338.2 injects ACTIONS_CACHE_MODE into NodeScriptActionHandler,
    // not ScriptHandler. The trusted controller action must observe it directly.
    assert.equal(j.steps.some(s => s.run?.includes('ACTIONS_CACHE_MODE')), false);
    assert.equal(j.steps.some(s => Object.hasOwn(s.env ?? {}, 'ACTIONS_CACHE_MODE')), false);
    assert.equal(j['runs-on'], 'ubuntu-24.04');
    const checkout = j.steps.filter(s => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout[0].with.path, 'ci-controller');
    assert.equal(checkout[0].with.repository, 'gbcdby/boardroom');
    assert.equal(checkout[0].with.ref, '${{ github.sha }}');
    for (const step of checkout) assert.equal(step.with['persist-credentials'], false);
    for (const step of j.steps.filter(s => s.env?.GITHUB_TOKEN)) {
      assert.equal(step.env.GITHUB_TOKEN, '${{ github.token }}');
      assert.equal(step['working-directory'], 'ci-controller');
      assert.match(step.run, /python3 -I -B scripts\/ci\/candidate_admission.py/);
    }
    assert.doesNotMatch(JSON.stringify(j), /secrets\.|pull_request_target|continue-on-error/);
  }
  for (const line of ['test "$GITHUB_REPOSITORY_ID" = 1428690613', 'test "$GITHUB_ACTOR_ID" = 137158171',
    'test "$GITHUB_TRIGGERING_ACTOR" = gbcdby', 'test "$GITHUB_REF" = refs/heads/main']) assert.ok(scope.steps[0].run.includes(line));
  const checked = pg.steps.filter(s => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checked.length, 2);
  assert.equal(checked[1].with.ref, '${{ needs.candidate-scope.outputs.subject_sha }}');
  assert.equal(checked[1].with.path, 'ci-candidate');
  assert.equal(checked[1].with.repository, 'gbcdby/boardroom');
  assert.equal(checked[1].with['fetch-depth'], 0);
});

test('缓存门采用可信控制器 Node action，在准入、候选检出及最终执行前严格观察 runner 有效模式', () => {
  const path = './ci-controller/.github/actions/assert-cache-mode';
  const action = YAML.parse(fs.readFileSync(new URL('../../.github/actions/assert-cache-mode/action.yml', import.meta.url), 'utf8'));
  assert.deepEqual(action.runs, {using: 'node24', main: 'index.js'});
  assert.equal(action.inputs, undefined);
  assert.equal(action.outputs, undefined);
  const scopeGuards = scope.steps.filter(step => step.uses === path);
  const pgGuards = pg.steps.filter(step => step.uses === path);
  assert.equal(scopeGuards.length, 1);
  assert.equal(pgGuards.length, 2);
  for (const step of [...scopeGuards, ...pgGuards]) {
    assert.equal(step.env, undefined);
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
    assert.equal(step.with, undefined);
  }
  // Reject incorrect owner/branch/event before even checking out the controller.
  assert.equal(scope.steps[1].with.path, 'ci-controller');
  assert.equal(scope.steps[2], scopeGuards[0]);
  assert.equal(scope.steps[3].id, 'admission');
  assert.equal(pg.steps[1].id, 'controller_checkout');
  assert.equal(pg.steps[2], pgGuards[0]);
  assert.equal(pg.steps[3].id, 'initial_admission');
  assert.ok(pg.steps.indexOf(pgGuards[0]) < pg.steps.findIndex(s => s.id === 'candidate_checkout'));
  const before = pg.steps.findIndex(s => s.id === 'before_launch');
  assert.equal(pg.steps[before - 1], pgGuards[1]);
  assert.ok(before < pg.steps.findIndex(s => s.id === 'regressions'));
  assert.ok(before < pg.steps.findIndex(s => s.id === 'readonly'));
  assert.equal([...scope.steps, ...pg.steps].filter(step => step.uses?.includes('assert-cache-mode')).length, 3);
});

test('实际 Node action 只接纳 none，缺失及其它观察值失败且不输出原始值', () => {
  const script = new URL('../../.github/actions/assert-cache-mode/index.js', import.meta.url);
  for (const [mode, pass] of [
    ['none', true], [undefined, false], ['', false], ['read', false], ['write', false],
    ['NONE', false], ['none\n', false], ['synthetic-secret-never-logged', false],
  ]) {
    const env = {...process.env};
    delete env.ACTIONS_CACHE_MODE;
    if (mode !== undefined) env.ACTIONS_CACHE_MODE = mode;
    const result = spawnSync(process.execPath, [fileURLToPath(script)], {env, encoding: 'utf8', timeout: 5000});
    assert.ifError(result.error);
    assert.equal(result.status === 0, pass);
    if (pass) assert.equal(result.stdout, 'effective cache-mode=none\n');
    else {
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '::error::Runner effective cache mode is missing or not none.\n');
    }
  }
});

test('从可信控制器准备依赖、固定 PG 工具与精确候选，不在 runner 执行候选源码', () => {
  const order = id => pg.steps.findIndex(s => s.id === id);
  assert.ok(order('initial_admission') < order('candidate_checkout'));
  assert.ok(order('candidate_checkout') < order('verify_candidate'));
  assert.ok(order('verify_candidate') < order('trusted_build'));
  assert.ok(order('trusted_build') < order('before_launch'));
  assert.ok(order('before_launch') < order('regressions'));
  assert.ok(order('before_launch') < order('readonly'));
  const lookup = id => pg.steps.find(s => s.id === id);
  assert.match(lookup('verify_candidate').run, /linux_isolation\.py" "\$PRESET" --verify-candidate/);
  assert.equal(lookup('trusted_build')['working-directory'], 'ci-controller');
  assert.match(lookup('trusted_build').run, /pg_dependency_guard\.py prepare/);
  assert.match(lookup('trusted_build').run, /pg_dependency_guard\.py installed/);
  assert.match(jobs['dispatch-scope'].steps[0].run, /values\["candidate_preset"\] not in \("maintenance-pg-regressions", "maintenance-ready-readonly"\)/);
  assert.doesNotMatch(lookup('trusted_build').run, /npm run build|vite build/);
  assert.match(lookup('trusted_build').run, /for frontend in dist \.\.\/ci-candidate\/dist; do\n +test ! -e "\$frontend"\n +test ! -L "\$frontend"\ndone/);
  assert.match(lookup('trusted_build').run, /for item in node_modules build; do/);
  assert.doesNotMatch(lookup('trusted_build').run, /for item in [^\n]*\bdist\b/);
  assert.equal(lookup('trusted_build').run.match(/node --no-experimental-sqlite scripts\/build-maintenance-platform\.mjs --source-files/g).length, 2);
  assert.match(lookup('trusted_build').run, /test "\$trusted_native" =/);
  assert.match(lookup('trusted_build').run, /cp -a --/);
  assert.match(lookup('pg_restart_tools').run, /B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8/);
  assert.match(lookup('pg_restart_tools').run, /bash scripts\/prepare-ci-pg16-tools\.sh/);
  assert.equal(lookup('pg_restart_tools').run, jobs['database-integration'].steps.find(step => step.id === 'pg_restart_tools').run, '签名与私有解包规则必须和现有主线完全一致');
  assert.match(pg.services.postgres.image, /maintenance-pg-regressions.*postgres@sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663.*\|\| ''/);
  assert.ok(pg.services.postgres.env.POSTGRES_INITDB_ARGS.includes('max_prepared_transactions=8'));
  assert.equal(lookup('regressions').env.AGENT_STUDIO_PG_TEST_URL, 'postgres://boardroom:boardroom-ci-only@127.0.0.1:5432/boardroom_ci');
  assert.equal(lookup('readonly').env.AGENT_STUDIO_PG_TEST_URL, undefined);
  assert.equal(pg['timeout-minutes'], "${{ needs.candidate-scope.outputs.preset == 'maintenance-pg-regressions' && 40 || 30 }}");
  assert.equal(lookup('regressions')['timeout-minutes'], 30);
  assert.equal(lookup('readonly')['timeout-minutes'], 18);
  for (const [step, preset] of [['regressions', variants[0]], ['readonly', variants[1]]]) {
    const launch = lookup(step);
    assert.match(launch.if, new RegExp(preset));
    assert.ok(launch.run.includes('linux_isolation.py" ' + preset));
    assert.equal(launch.env.GITHUB_TOKEN, undefined);
    assert.doesNotMatch(launch.run, /GITHUB_(?:SHA|JOB)=|sudo|npm/);
  }
  assert.equal(pg.steps.some(s => s['working-directory'] === 'ci-candidate'), false);
});

test('固定候选的实际前端目录门禁仅接受双方 dist 缺失', () => {
  const run = pg.steps.find(s => s.id === 'trusted_build').run;
  const guard = run.match(/for frontend in dist \.\.\/ci-candidate\/dist; do[\s\S]*?\ndone/)?.[0];
  assert.ok(guard);
  const root = fs.mkdtempSync(join(tmpdir(), 'boardroom-candidate-no-web-'));
  const controller = join(root, 'ci-controller'), candidate = join(root, 'ci-candidate');
  try {
    fs.mkdirSync(controller); fs.mkdirSync(candidate);
    const probe = () => spawnSync('bash', ['-e', '-c', guard], {cwd: controller, encoding: 'utf8', timeout: 5000});
    assert.equal(probe().status, 0);
    for (const base of [controller, candidate]) {
      const dist = join(base, 'dist');
      fs.mkdirSync(dist);
      assert.notEqual(probe().status, 0);
      fs.rmdirSync(dist);
      fs.symlinkSync('missing-target', dist);
      assert.notEqual(probe().status, 0);
      fs.unlinkSync(dist);
    }
    assert.equal(probe().status, 0);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('失败或跳过不得成为正向证据：独立清理、终局重验、有限工件', () => {
  const lookup = id => pg.steps.find(s => s.id === id);
  for (const id of ['initial_admission', 'before_launch', 'terminal_admission']) {
    assert.match(lookup(id).run, /cmp --silent/);
  }
  assert.match(lookup('cleanup').if, /always\(\)/);
  assert.match(lookup('cleanup').run, /linux_isolation\.py" cleanup/);
  assert.match(lookup('terminal_admission').if, /steps.cleanup.outcome == 'success'/);
  const gate = lookup('positive_gate');
  assert.match(gate.run, /steps|case|test/);
  assert.match(gate.run, /final-cleanup\.json/);
  assert.match(gate.run, /lifecycle\.json/);
  assert.match(gate.run, /skipped/);
  assert.match(gate.run, /success/);
  const upload = pg.steps.find(s => s.uses?.startsWith('actions/upload-artifact@'));
  assert.match(upload.if, /steps.cleanup.outcome == 'success'/);
  assert.match(upload.if, /steps.verify_candidate.outcome == 'success'/);
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.equal(upload.with['retention-days'], 7);
  assert.match(upload.with.path, /linux-ci-isolation/);
  assert.doesNotMatch(upload.with.path, /^\s*ci-candidate\/\s*$/m);
  for (const root of ['ci-candidate', 'ci-controller']) {
    for (const file of [...regressionFiles, ...readonlyFiles, 'canary-cjs', 'canary-esm', 'canary-native'])
      assert.ok(upload.with.path.includes(root + '/.agent-output/linux-ci-isolation/${{ needs.candidate-scope.outputs.preset }}/candidate-guard/' + file + '.log'));
  }
});

// 执行 workflow 的终局 shell 门槛（合成回执而非实际候选验收），避免只有字符串匹配。

const regressionFiles = ['maintenance-backup-lifecycle-postgres.test.ts', 'maintenance-control-sql-postgres.test.ts',
  'maintenance-controller-history-postgres.test.ts', 'maintenance-mutex-heartbeat-postgres.test.ts',
  'maintenance-source-facts-postgres.test.ts', 'maintenance-mutex-lifecycle-postgres.test.ts',
  'maintenance-source-audit-postgres.test.ts', 'maintenance-source-lock-lifecycle-postgres.test.ts'];
const readonlyFiles = ['maintenance-ready-revalidation-postgres.acceptance.ts'];

function gateProbe(preset, mutate = () => {}) {
  const root = fs.mkdtempSync(join(tmpdir(), 'boardroom-ci-gate-'));
  try {
    const temp = join(root, 'runner-temp');
    const dir = join(root, 'ci-candidate/.agent-output/linux-ci-isolation', preset);
    const files = preset === variants[0] ? regressionFiles : readonlyFiles;
    const admitted = {schema_version: 1, preset, subject_sha: 'a'.repeat(40), subject_tree: 'b'.repeat(40)};
    const cleanup = {status: 'PASS', run_id: '1234', attempt: '2', errors: [], checked_entries: [...variants]};
    const tapContent = 'synthetic receipt input\n';
    const tapSummary = {tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0,
      bytes: Buffer.byteLength(tapContent), sha256: createHash('sha256').update(tapContent).digest('hex')};
    const lifecycle = {entry: preset, candidate: admitted.subject_sha, tree: admitted.subject_tree,
      command_exit: 0, exit_code: 0, setup_complete: true, cleanup_complete: true, errors: [],
      candidate_admission: structuredClone(admitted), candidate_tap: Object.fromEntries(files.map(f => ['tests/' + f, {...tapSummary}]))};
    const guardSummary = {bytes: tapSummary.bytes, sha256: tapSummary.sha256};
    lifecycle.candidate_guard = {
      guard_sha256: tapSummary.sha256, native_sha256: tapSummary.sha256,
      canaries: Object.fromEntries(["cjs", "esm", "native"].map(label => [label, {...guardSummary, attempts: 1, startups: 1, children: 0}])),
      tests: Object.fromEntries(files.map(f => ["tests/" + f, {...guardSummary, attempts: 0, startups: 2, children: 1}]))
    };
    const env = {...process.env, RUNNER_TEMP: temp, PRESET: preset, SUBJECT_SHA: admitted.subject_sha,
      SUBJECT_TREE: admitted.subject_tree, REGRESSION_RESULT: preset === variants[0] ? 'success' : 'skipped',
      READONLY_RESULT: preset === variants[1] ? 'success' : 'skipped', CLEANUP_RESULT: 'success',
      TERMINAL_RESULT: 'success', GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '2'};
    const context = {admitted, cleanup, lifecycle, env, omit: new Set()};
    mutate(context);
    function put(path, content) {
      fs.mkdirSync(dirname(path), {recursive: true});
      fs.writeFileSync(path, content);
    }
    put(join(root, 'ci-controller/scripts/ci/candidate-pg-no-sqlite.cjs'), tapContent);
    put(join(root, 'ci-controller/build/maintenance-platform/maintenance-source-files-linux-x64.node'), tapContent);
    put(join(temp, 'boardroom-candidate-admission.json'), JSON.stringify(admitted) + '\n');
    if (!context.omit.has('cleanup')) put(join(root, 'ci-controller/.agent-output/linux-ci-isolation/final-cleanup.json'), JSON.stringify(cleanup));
    if (!context.omit.has('lifecycle')) put(join(dir, 'lifecycle.json'), JSON.stringify(lifecycle));
    for (const file of files) {
      if (!context.omit.has(file)) put(join(dir, 'candidate-tap', file + '.tap'), tapContent);
      if (!context.omit.has(file + '.log')) put(join(dir, 'candidate-guard', file + '.log'), tapContent);
    }
    for (const label of ["cjs", "esm", "native"])
      if (!context.omit.has(label)) put(join(dir, 'candidate-guard', 'canary-' + label + '.log'), tapContent);
    const gate = pg.steps.find(s => s.id === 'positive_gate');
    return spawnSync('bash', ['-c', gate.run], {cwd: root, env, encoding: 'utf8', timeout: 5000});
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
}

test('终局 shell 实际拒绝未执行、身份漂移、回执/工件缺失和收尾失败', () => {
  for (const preset of variants) {
    const positive = gateProbe(preset);
    assert.equal(positive.status, 0, positive.stderr);
    const badCases = [
      v => { v.env.REGRESSION_RESULT = 'failure'; },
      v => { v.env.READONLY_RESULT = 'failure'; },
      v => { v.env.REGRESSION_RESULT = v.env.READONLY_RESULT = 'skipped'; },
      v => { v.env.REGRESSION_RESULT = v.env.READONLY_RESULT = 'success'; },
      v => { v.env.CLEANUP_RESULT = 'failure'; },
      v => { v.env.TERMINAL_RESULT = 'skipped'; },
      v => { v.lifecycle.candidate = 'c'.repeat(40); },
      v => { v.lifecycle.candidate_admission.subject_tree = 'd'.repeat(40); },
      v => { v.lifecycle.candidate_tap = {}; },
      v => { const key = Object.keys(v.lifecycle.candidate_tap)[0]; delete v.lifecycle.candidate_tap[key]; v.lifecycle.candidate_tap['tests/wrong.test.ts'] = {tests: 1}; },
      v => { Object.values(v.lifecycle.candidate_tap)[0].sha256 = '0'.repeat(64); },
      v => { Object.values(v.lifecycle.candidate_tap)[0].bytes += 1; },
      v => { Object.values(v.lifecycle.candidate_tap)[0].skipped = 1; },
      v => { delete v.lifecycle.candidate_guard; },
      v => { v.lifecycle.candidate_guard.guard_sha256 = '0'.repeat(64); },
      v => { v.lifecycle.candidate_guard.native_sha256 = '0'.repeat(64); },
      v => { Object.values(v.lifecycle.candidate_guard.tests)[0].attempts = 1; },
      v => { Object.values(v.lifecycle.candidate_guard.tests)[0].children = 0; },
      v => { v.lifecycle.candidate_guard.canaries.cjs.attempts = 0; },
      v => { v.lifecycle.candidate_guard.canaries.esm.sha256 = "0".repeat(64); },
      v => { v.omit.add("native"); },
      v => { v.omit.add((preset === variants[0] ? regressionFiles[0] : readonlyFiles[0]) + ".log"); },
      v => { v.lifecycle.command_exit = 124; },
      v => { v.lifecycle.errors = ['synthetic error']; },
      v => { v.lifecycle.cleanup_complete = false; },
      v => { v.cleanup.attempt = '1'; },
      v => { v.cleanup.status = 'FAIL'; },
      v => { v.omit.add('cleanup'); },
      v => { v.omit.add('lifecycle'); },
      v => { v.omit.add(preset === variants[0] ? regressionFiles[0] : readonlyFiles[0]); },
    ];
    for (const mutate of badCases) {
      const denied = gateProbe(preset, mutate);
      assert.notEqual(denied.status, 0, 'synthetic invalid final evidence must fail');
      assert.equal(denied.error, undefined, 'the actual gate must reject, not time out');
    }
  }
});
