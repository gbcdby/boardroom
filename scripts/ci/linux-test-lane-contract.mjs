// A pure, separate lane ledger validator. Never run tests, mutate process.env,
// promote the audit inventory, or treat a plan as a current test result.
// The caller must provide independently reviewed control obligations and
// artifact verification. Dependency pins are a bounded reviewed set, not a
// claim of transitive import closure. No production ledger is supplied here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { auditInventory, digestInventory } from './linux-test-scope-audit.mjs';
import { files as identityFiles, expected as identityCount } from './identity-pg-batch.mjs';

const BLOBS = /^[a-f0-9]{40}$/;
const DIGESTS = /^[a-f0-9]{64}$/;
const IDS = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const matches = (regex, value) => typeof value === 'string' && regex.test(value);
const literal = /^[A-Za-z0-9._/-]+$/;
const MAX_FILES = 1024, MAX_CONTROLS = 32768;
const maintenanceCounts = {
  'tests/maintenance-backup-lifecycle-postgres.test.ts': 17,
  'tests/maintenance-control-sql-postgres.test.ts': 28,
  'tests/maintenance-controller-history-postgres.test.ts': 9,
  'tests/maintenance-mutex-heartbeat-postgres.test.ts': 7,
  'tests/maintenance-source-facts-postgres.test.ts': 23,
  'tests/maintenance-mutex-lifecycle-postgres.test.ts': 22,
  'tests/maintenance-source-audit-postgres.test.ts': 11,
  'tests/maintenance-source-lock-lifecycle-postgres.test.ts': 19,
};
const policies = new Map([
  ['ordinary-postgres', { scopes: ['postgres'], env: 'owned-private-postgres' }],
  ['neutral', { scopes: ['neutral'], env: 'no-database' }],
  ['identity-pg-batch', { scopes: ['postgres', 'mixed'], env: 'owned-private-postgres-identity-batch', preset: 'identity-pg-batch' }],
  ['maintenance-pg-regressions', { scopes: ['postgres'], env: 'owned-private-postgres', preset: 'maintenance-pg-regressions' }],
  ['historical', { scopes: ['legacy', 'mixed'], env: 'retain-explicit-historical-full-suite' }],
]);
const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
function shape(value, fields, label) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), label);
  assert.deepEqual(Object.keys(value).sort(), fields.toSorted(), label);
}
function safePath(path) {
  return typeof path === 'string' && path.length <= 512 && literal.test(path) &&
    !path.split('/').some(part => part === '' || part === '.' || part === '..') &&
    !path.split('/').some(part => part === 'node_modules' || part === '.git');
}
function testPath(path) {
  return safePath(path) && path.startsWith('tests/') && path.endsWith('.test.ts');
}
function count(n) {
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_CONTROLS;
}
export function digestControls(controls) {
  return digest(controls.map(c => ({ id: c.id, lane: c.lane, path: c.path, mode: c.mode })).toSorted((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function digestCohort(cohort) {
  return digest({ id: cohort.id, mode: cohort.mode, files: cohort.files.map(file => ({
    path: file.path, blob: file.blob, dependencies: Object.entries(file.dependencies).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    controls: file.controls.toSorted(), tests: file.tests,
  })).toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) });
}
function receiptFor(cohort, verifyReceipt) {
  const receipt = cohort.receipt;
  shape(receipt, ['mode', 'bindingSha256', 'tree', 'tapSha256', 'files'], 'receipt schema');
  assert.equal(receipt.mode, cohort.mode, 'receipt mode mismatch');
  assert.equal(receipt.bindingSha256, digestCohort(cohort), 'receipt invocation/input binding mismatch');
  assert.ok(matches(BLOBS, receipt.tree) && matches(DIGESTS, receipt.tapSha256), 'receipt identity');
  assert.ok(Array.isArray(receipt.files) && receipt.files.length === cohort.files.length, 'receipt file list');
  const byPath = new Map(cohort.files.map(f => [f.path, f.tests]));
  for (const row of receipt.files) {
    shape(row, ['path', 'tests', 'passed', 'failed', 'skipped', 'cancelled', 'todo'], 'receipt summary schema');
    assert.ok(byPath.has(row.path), 'receipt unknown or duplicate file');
    const expected = byPath.get(row.path);
    assert.equal(row.tests, expected, 'receipt expected tests');
    assert.equal(row.passed, expected, 'receipt expected passes');
    for (const field of ['failed', 'skipped', 'cancelled', 'todo']) assert.equal(row[field], 0, 'receipt nonpassing test');
    byPath.delete(row.path);
  }
  assert.equal(byPath.size, 0, 'receipt missing file');
  // Verifier must independently authenticate prior raw artifact, exact mode,
  // source/dependency identity, successful cleanup and (for PG) zero SQLite
  // constructor attempts. Its verdict is eligibility, not fresh execution.
  // Give the callback its own snapshot; it must not retain references to the
  // planner's validated rows or modify any later cohort or obligation.
  const verificationInput = structuredClone(cohort);
  const before = digest(verificationInput);
  assert.equal(verifyReceipt(verificationInput.receipt, verificationInput), true, 'receipt not independently verified');
  assert.equal(digest(verificationInput), before, 'receipt verifier modified inputs');
}

export function planTestLanes(discovered, scopeManifest, ledger, requiredControls,
  { readBlob, verifyReceipt }, { full = false } = {}) {
  assert.ok(typeof readBlob === 'function' && typeof verifyReceipt === 'function', 'independent input/receipt reviewers required');
  assert.equal(typeof full, 'boolean');
  // Snapshot every caller-owned data input before even the first readBlob
  // callback. A closure over the caller's ledger/control objects cannot change
  // a later destination, source identity or receipt after validation.
  discovered = structuredClone(discovered);
  scopeManifest = structuredClone(scopeManifest);
  ledger = structuredClone(ledger);
  requiredControls = structuredClone(requiredControls);
  assert.ok(Array.isArray(discovered) && discovered.length > 0 && discovered.length <= MAX_FILES, 'discovery bounds');
  assert.ok(discovered.every(testPath), 'unsafe test path; no fallback glob');
  const audit = auditInventory(discovered, scopeManifest, readBlob);
  const scope = new Map(audit.rows.map(row => [row.path, row.scope]));
  shape(ledger, ['schema', 'discoveryCount', 'discoverySha256', 'controlsSha256', 'cohorts'], 'ledger schema');
  assert.equal(ledger.schema, 'linux-test-lane-contract/v1');
  assert.equal(ledger.discoveryCount, audit.count, 'ledger discovery count');
  assert.equal(ledger.discoverySha256, audit.digest, 'ledger discovery identity');
  assert.ok(Array.isArray(requiredControls) && requiredControls.length > 0 && requiredControls.length <= MAX_CONTROLS, 'reviewed control obligations');
  const controls = new Map();
  for (const c of requiredControls) {
    shape(c, ['id', 'lane', 'path', 'mode'], 'control schema');
    assert.ok(matches(IDS, c.id) && ['current', 'historical'].includes(c.lane) && !controls.has(c.id), 'invalid or duplicate control obligation');
    assert.ok(testPath(c.path) && scope.has(c.path) && policies.has(c.mode) && (c.mode === 'historical') === (c.lane === 'historical'), 'reviewed control destination');
    // A separately reviewed control obligation names its exact destination;
    // a neutral or historical file cannot self-claim an unrelated PG control.
    controls.set(c.id, c);
  }
  assert.ok([...controls.values()].some(c => c.lane === 'current'), 'current controls required');
  assert.equal(ledger.controlsSha256, digestControls(requiredControls), 'reviewed control obligations changed');
  assert.ok(Array.isArray(ledger.cohorts) && ledger.cohorts.length <= MAX_FILES, 'cohort bounds');
  const seenIds = new Set(), assigned = new Map(), claimedControls = new Set(), covered = new Set(), cohorts = [];
  for (const cohort of ledger.cohorts) {
    shape(cohort, ['id', 'mode', 'files', ...(Object.hasOwn(cohort, 'receipt') ? ['receipt'] : [])], 'cohort schema');
    assert.ok(matches(IDS, cohort.id) && !seenIds.has(cohort.id), 'duplicate or invalid cohort');
    seenIds.add(cohort.id);
    const policy = policies.get(cohort.mode);
    assert.ok(policy, 'unsupported mode');
    assert.ok(Array.isArray(cohort.files) && cohort.files.length > 0 && cohort.files.length <= MAX_FILES, 'nonempty cohort');
    const historical = cohort.mode === 'historical';
    for (const file of cohort.files) {
      shape(file, ['path', 'blob', 'dependencies', 'controls', 'tests'], 'file row schema');
      assert.ok(testPath(file.path) && scope.has(file.path), 'file not discovered');
      assert.ok(scope.get(file.path) !== 'unknown', 'unknown scope');
      assert.ok(policy.scopes.includes(scope.get(file.path)), 'scope/mode mismatch');
      assert.ok(!assigned.has(file.path), 'duplicate file');
      assert.ok(typeof file.blob === 'string' && BLOBS.test(file.blob), 'source blob format');
      assert.equal(readBlob(file.path), file.blob, 'source blob changed');
      assert.ok(file.dependencies && typeof file.dependencies === 'object' && !Array.isArray(file.dependencies), 'dependency schema');
      const dependencies = Object.entries(file.dependencies);
      assert.ok(dependencies.length > 0 && dependencies.length <= MAX_FILES, 'dependency evidence required');
      for (const [path, blob] of dependencies) {
        assert.ok(safePath(path) && path !== file.path, 'unsafe dependency path');
        assert.ok(typeof blob === 'string' && BLOBS.test(blob), 'dependency blob format');
        assert.equal(readBlob(path), blob, 'dependency blob changed');
      }
      assert.ok(historical ? file.tests === null : count(file.tests), 'invalid fixed TAP count');
      assert.ok(Array.isArray(file.controls) && file.controls.length > 0 && file.controls.length <= MAX_CONTROLS, 'control mapping required');
      for (const id of file.controls) {
        assert.ok(controls.has(id), 'unknown control');
        assert.equal(controls.get(id).lane, historical ? 'historical' : 'current', 'control lane mismatch');
        assert.ok(!claimedControls.has(id), 'duplicate control');
        assert.equal(file.path, controls.get(id).path, 'control destination file mismatch');
        assert.equal(cohort.mode, controls.get(id).mode, 'control destination mode mismatch');
        claimedControls.add(id);
      }
      assigned.set(file.path, 'RECEIPT_REQUIRED');
    }
    if (cohort.mode === 'identity-pg-batch') {
      assert.deepEqual(cohort.files.map(f => f.path).sort(), identityFiles.toSorted(), 'identity batch fixed file set');
      assert.equal(cohort.files.reduce((n, f) => n + f.tests, 0), identityCount, 'identity batch fixed TAP count');
    }
    if (cohort.mode === 'maintenance-pg-regressions') {
      assert.deepEqual(cohort.files.map(f => f.path).sort(), Object.keys(maintenanceCounts).sort(), 'maintenance regression fixed file set');
      for (const file of cohort.files) assert.equal(file.tests, maintenanceCounts[file.path], 'maintenance regression fixed TAP count');
    }
    if (historical) assert.ok(!Object.hasOwn(cohort, 'receipt'), 'historical disposition is not a PG receipt');
    else if (!Object.hasOwn(cohort, 'receipt')) continue;
    else receiptFor(cohort, verifyReceipt);
    for (const file of cohort.files) {
      assigned.set(file.path, null);
      for (const id of file.controls) covered.add(id);
    }
    const paths = cohort.files.map(f => f.path).sort();
    const specialized = policy.preset !== undefined;
    cohorts.push({ id: cohort.id, mode: cohort.mode, files: paths,
      // Specialized modes need an independently authenticated runner, not a
      // generic Node invocation: e.g. the identity fixture otherwise defaults
      // to SQLite. This pure planner cannot approve that supervisor.
      runnerPreset: policy.preset ?? null,
      requiresSupervisor: !historical && cohort.mode !== 'neutral',
      executionPolicy: historical || specialized ? 'NOT_EXECUTABLE' : 'DECLARATIVE_ARGV_NOT_RUN',
      expectedTests: paths.map(path => ({ path, tests: cohort.files.find(file => file.path === path).tests })),
      invocations: historical || specialized ? [] : paths.map(path => ({ path,
        argv: ['--test', '--test-concurrency=1', '--test-reporter=tap', path],
        tests: cohort.files.find(file => file.path === path).tests })),
      environmentPolicy: policy.env });
  }
  const blockedFiles = [...scope].filter(([path]) => assigned.get(path) !== null).map(([path, engine]) => ({
    path, reason: engine === 'unknown' ? 'UNKNOWN_SCOPE' : assigned.get(path) ?? 'UNMAPPED_FILE',
  }));
  const blockedControls = [...controls.keys()].filter(id => !covered.has(id)).sort();
  const complete = blockedFiles.length === 0 && blockedControls.length === 0;
  if (full) assert.ok(complete, 'full lane incomplete');
  // History is intentionally not an argv in the new route. The old explicit
  // full suite still runs original mixed/legacy controls; specialized PG
  // modes never replace that history. PARTIAL_PG is not a CI green result.
  return { schema: 'linux-test-lane-plan/v1', status: complete ? 'PLAN_COMPLETE_NOT_RUN' : 'PARTIAL_PG',
    execution: 'NOT_RUN', discoverySha256: audit.digest, controlsSha256: ledger.controlsSha256,
    cohorts, blockedFiles, blockedControls };
}
