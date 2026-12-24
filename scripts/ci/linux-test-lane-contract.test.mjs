import test from 'node:test';
import assert from 'node:assert/strict';
import { digestInventory } from './linux-test-scope-audit.mjs';
import { files as identityFiles, expected as identityCount } from './identity-pg-batch.mjs';
import { planTestLanes, digestCohort, digestControls } from './linux-test-lane-contract.mjs';

const A = 'a'.repeat(40), B = 'b'.repeat(40), H = 'c'.repeat(64);
const pg = 'tests/a.test.ts', neutral = 'tests/b.test.ts', legacy = 'tests/c.test.ts', unknown = 'tests/d.test.ts';
const dependency = 'tests/helpers/fixture.ts';
const discovered = [pg, neutral, legacy, unknown];
const rows = [
  { path: pg, scope: 'postgres', blob: A, evidence: 'synthetic' },
  { path: neutral, scope: 'neutral', blob: A, evidence: 'synthetic' },
  { path: legacy, scope: 'legacy', blob: A, evidence: 'synthetic' },
];
const controls = [
  { id: 'PG-A', lane: 'current', path: pg, mode: 'ordinary-postgres' },
  { id: 'NEUTRAL-B', lane: 'current', path: neutral, mode: 'neutral' },
  { id: 'SQLITE-C', lane: 'historical', path: legacy, mode: 'historical' },
];
const scope = (names = discovered, reviewed = rows) => ({
  schema: 'boardroom-linux-test-scope/v2', count: names.length, digest: digestInventory(names.toSorted()), reviewed,
});
const file = (path, id, tests) => ({ path, blob: A, dependencies: { [dependency]: B }, controls: [id], tests });
const pgCohort = { id: 'pg-a', mode: 'ordinary-postgres', files: [file(pg, 'PG-A', 2)] };
const neutralCohort = { id: 'neutral-b', mode: 'neutral', files: [file(neutral, 'NEUTRAL-B', 1)] };
const historicalCohort = { id: 'historical-c', mode: 'historical', files: [file(legacy, 'SQLITE-C', null)] };
const qualify = c => ({ ...c, receipt: {
  mode: c.mode, bindingSha256: digestCohort(c), tree: A, tapSha256: H,
  files: c.files.map(f => ({ path: f.path, tests: f.tests, passed: f.tests, failed: 0, skipped: 0, cancelled: 0, todo: 0 })),
} });
const ledger = (names, cohorts, cs = controls) => ({
  schema: 'linux-test-lane-contract/v1', discoveryCount: names.length,
  discoverySha256: digestInventory(names.toSorted()), controlsSha256: digestControls(cs), cohorts,
});
const readBlob = path => path === dependency ? B : A;
const verifyReceipt = () => true; // Synthetic collaborator only; not real artifact evidence.
const plan = (cohorts, options = {}) => {
  const { names = discovered, reviewed = rows, cs = controls, full = false, readers = {} } = options;
  return planTestLanes(names, scope(names, reviewed), ledger(names, cohorts, cs), cs,
    { readBlob, verifyReceipt, ...readers }, { full });
};

test('partial qualified plan reports unknown and missing current/historical controls without execution', () => {
  const result = plan([qualify(pgCohort)]);
  assert.equal(result.status, 'PARTIAL_PG');
  assert.equal(result.execution, 'NOT_RUN');
  assert.deepEqual(result.blockedFiles, [
    { path: neutral, reason: 'UNMAPPED_FILE' }, { path: legacy, reason: 'UNMAPPED_FILE' }, { path: unknown, reason: 'UNKNOWN_SCOPE' },
  ]);
  assert.deepEqual(result.blockedControls, ['NEUTRAL-B', 'SQLITE-C']);
  assert.deepEqual(result.cohorts[0].invocations[0].argv, ['--test', '--test-concurrency=1', '--test-reporter=tap', pg]);
  assert.equal(result.cohorts[0].environmentPolicy, 'owned-private-postgres');
  assert.throws(() => plan([qualify(pgCohort)], { full: true }), /full lane incomplete/);
});

test('complete mapping preserves historical route but never claims a completed runtime', () => {
  const names = discovered.slice(0,3);
  const result = plan([qualify(pgCohort), qualify(neutralCohort), historicalCohort], { names, full: true });
  assert.equal(result.status, 'PLAN_COMPLETE_NOT_RUN');
  assert.equal(result.execution, 'NOT_RUN');
  assert.equal(result.cohorts[1].environmentPolicy, 'no-database');
  assert.deepEqual(result.cohorts[2].invocations, []);
  assert.equal(result.cohorts[2].environmentPolicy, 'retain-explicit-historical-full-suite');
  assert.deepEqual(result.blockedControls, []);
});

test('scope labels and missing, rejected or malformed receipts cannot qualify a route', () => {
  const missing = plan([pgCohort]);
  assert.deepEqual(missing.cohorts, []);
  assert.deepEqual(missing.blockedFiles[0], { path: pg, reason: 'RECEIPT_REQUIRED' });
  assert.throws(() => plan([qualify(pgCohort)], { readers: { verifyReceipt: () => false } }), /receipt not independently verified/);
  const good = qualify(pgCohort);
  for (const r of [
    { ...good.receipt, mode: 'neutral' },
    { ...good.receipt, bindingSha256: H },
    { ...good.receipt, tapSha256: 'bogus' },
    { ...good.receipt, files: [{ ...good.receipt.files[0], skipped: 1 }] },
    { ...good.receipt, files: [] },
  ]) assert.throws(() => plan([{ ...good, receipt: r }]), /receipt/);
});

test('duplicate assignments, duplicate controls, mismatched scope and unknown file cannot pass', () => {
  const other = { ...pgCohort, id: 'other' };
  assert.throws(() => plan([pgCohort, other]), /duplicate file/);
  assert.throws(() => plan([pgCohort, { ...neutralCohort, files: [file(neutral, 'PG-A', 1)] }]), /duplicate control/);
  assert.throws(() => plan([{ ...pgCohort, mode: 'neutral' }]), /scope.mode/);
  assert.throws(() => plan([{ ...pgCohort, files: [file(unknown, 'PG-A', 1)] }]), /unknown scope/);
  assert.throws(() => plan([{ ...pgCohort, files: [file('tests/missing.test.ts', 'PG-A', 1)] }]), /not discovered/);
  assert.throws(() => plan([{ ...pgCohort, files: [] }]), /nonempty cohort/);
  assert.throws(() => plan([{ ...pgCohort, mode: 'unreviewed-c1' }]), /unsupported mode/);
  assert.throws(() => plan([{ ...pgCohort, mode: 'historical' }]), /scope.mode/);
  assert.throws(() => plan([{ ...pgCohort, files: [file(pg, 'SQLITE-C', 1)] }]), /control lane/);
});

test('source dependency and discovery drift fail including invalid literal paths', () => {
  assert.throws(() => plan([pgCohort], { readers: { readBlob: p => p === dependency ? A : B } }), /blob changed/);
  const names = [pg, 'tests/x[0].test.ts'];
  assert.throws(() => plan([], { names, reviewed: rows.slice(0,1) }), /unsafe test path/);
  const l = ledger(discovered, []);
  l.discoverySha256 = H;
  assert.throws(() => planTestLanes(discovered, scope(), l, controls, { readBlob, verifyReceipt }), /discovery/);
  assert.throws(() => plan([{ ...pgCohort, files: [{ ...pgCohort.files[0], dependencies: { '../outside': B } }] }]), /unsafe dependency/);
  assert.throws(() => plan([{ ...pgCohort, files: [{ ...pgCohort.files[0], dependencies: {} }] }]), /dependency/);
});

test('mixed and legacy controls only retain historical path; no implicit PG fallback', () => {
  const mixedRows = [...rows.slice(0,2), { ...rows[2], scope: 'mixed' }];
  assert.deepEqual(plan([historicalCohort], { reviewed: mixedRows }).cohorts[0].invocations, []);
  assert.throws(() => plan([{ ...pgCohort, files: [file(legacy, 'PG-A', 2)] }], { reviewed: mixedRows }), /scope.mode/);
});

test('approved control destination cannot be reassigned to a different file or mode', () => {
  assert.throws(() => plan([{ ...neutralCohort, files: [file(neutral, 'PG-A', 1)] }]), /control destination file/);
  const cs = controls.map(c => c.id === 'PG-A' ? { ...c, mode: 'maintenance-pg-regressions' } : c);
  assert.throws(() => plan([pgCohort], { cs }), /control destination mode/);
});

test('specialized identity cohort cannot reuse ordinary mode evidence or narrow the fixed batch', () => {
  const names = [...identityFiles];
  const reviewed = names.map(path => ({ path, scope: 'mixed', blob: A, evidence: 'synthetic identity scope' }));
  const cs = names.map((path, i) => ({ id: 'IDENTITY-' + i, lane: 'current', path, mode: 'identity-pg-batch' }));
  const perFile = names.map((path, i) => file(path, cs[i].id, i === names.length - 1 ? 1 : 4));
  assert.equal(perFile.reduce((n, f) => n + f.tests, 0), identityCount);
  const cohort = { id: 'identity', mode: 'identity-pg-batch', files: perFile };
  const result = plan([qualify(cohort)], { names, reviewed, cs, full: true });
  assert.equal(result.cohorts[0].environmentPolicy, 'owned-private-postgres-identity-batch');
  assert.deepEqual(result.cohorts[0].invocations, []);
  assert.equal(result.cohorts[0].requiresSupervisor, true);
  assert.equal(result.cohorts[0].runnerPreset, 'identity-pg-batch');
  assert.equal(result.cohorts[0].executionPolicy, 'NOT_EXECUTABLE');
  assert.equal(result.cohorts[0].expectedTests.reduce((n, row) => n + row.tests, 0), 57);
  assert.throws(() => plan([{ ...cohort, files: perFile.slice(1) }], { names, reviewed, cs }), /fixed file set/);
  assert.throws(() => plan([{ ...cohort, files: [{ ...perFile[0], tests: 5 }, ...perFile.slice(1)] }], { names, reviewed, cs }), /fixed TAP count/);
  const good = qualify(cohort);
  assert.throws(() => plan([{ ...good, receipt: { ...good.receipt, mode: 'ordinary-postgres' } }], { names, reviewed, cs }), /receipt mode/);
});

test('mapped files are insufficient if an independent required control is missing', () => {
  const names = discovered.slice(0,3);
  const cs = [...controls, { id: 'EXTRA-PG', lane: 'current', path: pg, mode: 'ordinary-postgres' }];
  const cohorts = [qualify(pgCohort), qualify(neutralCohort), historicalCohort];
  assert.deepEqual(plan(cohorts, { names, cs }).blockedControls, ['EXTRA-PG']);
  assert.throws(() => plan(cohorts, { names, cs, full: true }), /full lane incomplete/);
});

test('maintenance ledger preserves exact eight-file observed counts distinct from supervisor minima', () => {
  const pathsAndCounts = [
    ['tests/maintenance-backup-lifecycle-postgres.test.ts', 18],
    ['tests/maintenance-control-sql-postgres.test.ts', 28],
    ['tests/maintenance-controller-history-postgres.test.ts', 9],
    ['tests/maintenance-mutex-heartbeat-postgres.test.ts', 7],
    ['tests/maintenance-source-facts-postgres.test.ts', 23],
    ['tests/maintenance-mutex-lifecycle-postgres.test.ts', 53],
    ['tests/maintenance-source-audit-postgres.test.ts', 11],
    ['tests/maintenance-source-lock-lifecycle-postgres.test.ts', 19],
  ];
  const names = pathsAndCounts.map(([path]) => path);
  const reviewed = names.map(path => ({ path, scope: 'postgres', blob: A, evidence: 'synthetic scope' }));
  const cs = names.map((path, i) => ({ id: 'MAINTENANCE-' + i, lane: 'current', path, mode: 'maintenance-pg-regressions' }));
  const perFile = pathsAndCounts.map(([path, n], i) => file(path, cs[i].id, n));
  const cohort = { id: 'maintenance', mode: 'maintenance-pg-regressions', files: perFile };
  const result = plan([qualify(cohort)], { names, reviewed, cs, full: true });
  assert.deepEqual(result.cohorts[0].invocations, []);
  assert.equal(result.cohorts[0].requiresSupervisor, true);
  assert.equal(result.cohorts[0].runnerPreset, 'maintenance-pg-regressions');
  assert.equal(result.cohorts[0].executionPolicy, 'NOT_EXECUTABLE');
  assert.equal(result.cohorts[0].expectedTests.reduce((n, row) => n + row.tests, 0), 168);
  assert.throws(() => plan([{ ...cohort, files: perFile.slice(1) }], { names, reviewed, cs }), /fixed file set/);
  assert.throws(() => plan([{ ...cohort, files: [{ ...perFile[0], tests: 17 }, ...perFile.slice(1)] }], { names, reviewed, cs }), /fixed TAP count/);
  const mutexIndex = names.indexOf('tests/maintenance-mutex-lifecycle-postgres.test.ts');
  assert.throws(() => plan([{ ...cohort, files: perFile.map((f, i) => i === mutexIndex ? { ...f, tests: 22 } : f) }],
    { names, reviewed, cs }), /fixed TAP count/);
  // An actual-shaped receipt must report all observed tests, not the
  // supervisor floor and not a projected/padded aggregate.
  for (const [index, count] of [[0, 17], [mutexIndex, 22], [mutexIndex, 54]]) {
    const good = qualify(cohort);
    good.receipt.files[index] = { ...good.receipt.files[index], tests: count, passed: count };
    assert.throws(() => plan([good], { names, reviewed, cs }), /receipt expected tests/);
  }
});
test('external verification cannot mutate a validated execution plan', () => {
  const c = qualify({ ...pgCohort, files: structuredClone(pgCohort.files) });
  assert.throws(() => plan([c], { readers: { verifyReceipt: (_receipt, candidate) => {
    candidate.files[0].tests = 1; return true;
  } } }), /verifier modified inputs/);
});

test('cross-cohort verifier cannot rewrite an approved control destination', () => {
  const names = discovered.slice(0,3);
  const cs = structuredClone(controls);
  // An equivalent control assigned to the wrong path is not approved.
  cs[1].path = pg;
  const l = ledger(names, [qualify(pgCohort), qualify(neutralCohort), historicalCohort], cs);
  assert.throws(() => planTestLanes(names, scope(names), l, cs, {
    readBlob, verifyReceipt: () => { cs[1].path = neutral; return true; },
  }, { full: true }), /control destination file mismatch/);
});
test('verifier cannot rewrite another control mode', () => {
  const names = discovered.slice(0,3);
  const cs = structuredClone(controls);
  cs[1].mode = 'ordinary-postgres';
  const l = ledger(names, [qualify(pgCohort), qualify(neutralCohort), historicalCohort], cs);
  assert.throws(() => planTestLanes(names, scope(names), l, cs, {
    readBlob, verifyReceipt: () => { cs[1].mode = 'neutral'; return true; },
  }, { full: true }), /control destination mode mismatch/);
});
test('verifier cannot replace the next cohort receipt', () => {
  const names = discovered.slice(0,3);
  const l = ledger(names, [qualify(pgCohort), neutralCohort, historicalCohort].map(x => structuredClone(x)));
  const result = planTestLanes(names, scope(names), l, controls, {
    readBlob, verifyReceipt: () => { l.cohorts[1] = qualify(neutralCohort); return true; },
  });
  assert.equal(result.status, 'PARTIAL_PG');
  assert.deepEqual(result.blockedFiles, [{ path: neutral, reason: 'RECEIPT_REQUIRED' }]);
});
test('readBlob callback cannot rewrite ledger discovery or source mapping', () => {
  const names = discovered.slice(0,3);
  const l = ledger(names, []);
  l.discoverySha256 = H;
  assert.throws(() => planTestLanes(names, scope(names), l, controls, {
    readBlob: p => { l.discoverySha256 = digestInventory(names); return readBlob(p); }, verifyReceipt,
  }), /discovery identity/);
});
test('receipt callback may not alias or retain live input objects from other cohorts', () => {
  const names = discovered.slice(0,3);
  const l = ledger(names, [qualify(pgCohort), qualify(neutralCohort), historicalCohort].map(x => structuredClone(x)));
  let captured;
  const result = planTestLanes(names, scope(names), l, controls, {
    readBlob, verifyReceipt: (_receipt, cohort) => {
      if (captured) captured.files[0].tests = 99;
      captured = cohort;
      return true;
    },
  }, { full: true });
  assert.equal(result.cohorts[0].expectedTests[0].tests, 2);
  assert.equal(result.cohorts[0].invocations[0].tests, 2);
  assert.equal(l.cohorts[0].files[0].tests, 2);
});
test('specialized supervisor presets are not generic executable commands', () => {
  assert.throws(() => plan([{ ...pgCohort, mode: 'identity-pg-batch', argv: ['--test', pg] }]), /cohort schema/);
  assert.throws(() => plan([{ ...pgCohort, mode: 'maintenance-pg-regressions', invocations: [{ argv: ['--test', pg] }] }]), /cohort schema/);
});
test('ordinary literal requests and historical retention still lack execution claims', () => {
  const result = plan([qualify(pgCohort), historicalCohort]);
  assert.equal(result.execution, 'NOT_RUN');
  assert.equal(result.cohorts[0].executionPolicy, 'DECLARATIVE_ARGV_NOT_RUN');
  assert.equal(result.cohorts[0].runnerPreset, null);
  assert.equal(result.cohorts[0].requiresSupervisor, true);
  assert.equal(result.cohorts[1].executionPolicy, 'NOT_EXECUTABLE');
  assert.deepEqual(result.cohorts[1].invocations, []);
});

// These C1 envelopes are synthetic examples of the independent receipt adapter
// contract, not normalized real evidence or a production ledger.
const c1Rows = [
  ['c1-private-commit', 'tests/00-maintenance-capture-failures-pg-commit.test.ts', 5],
  ['c1-private-cleanup', 'tests/00-maintenance-capture-failures-pg-cleanup.test.ts', 5],
  ['c1-private-prefix', 'tests/00-maintenance-capture-failures-pg-prefix.test.ts', 9],
];
const c1Deps = [
  '.github/actions/assert-cache-mode/action.yml',
  '.github/actions/assert-cache-mode/index.js',
  '.github/workflows/database-ci.yml',
  'package.json',
  'package-lock.json',
  'scripts/ci/linux_isolation.py',
  'scripts/ci/c1-pg-private.mjs',
  'scripts/ci/identity-pg-batch.mjs',
  'scripts/ci/c1-no-sqlite.cjs',
  'scripts/ci/c1-sqlite-guard-export.cjs',
  'scripts/ci/c1-guard-canary.cjs',
  'scripts/ci/verify-pg-fixture.mjs',
  'scripts/ci/verify-c1-private-service.mjs',
  'scripts/prepare-ci-pg16-tools.sh',
  'scripts/build-maintenance-platform.mjs',
  'native/maintenance-source-files.c',
  'native/node-api/v24.22.1/node_api.h',
  'native/node-api/v24.22.1/node_api_types.h',
  'native/node-api/v24.22.1/js_native_api.h',
  'native/node-api/v24.22.1/js_native_api_types.h',
  'native/node-api/v24.22.1/LICENSE',
  'tests/fixtures/maintenance-capture-c1-failures.ts',
  'tests/fixtures/maintenance-capture.ts',
  'tests/fixtures/maintenance-enter.ts',
  'tests/fixtures/maintenance-source-files.ts',
  'tests/fixtures/maintenance-preview-graph.ts',
  'tests/fixtures/maintenance-source-inventory-diagnostic.ts',
  'src/server/storage/maintenance/controller-owner.ts',
  'src/server/storage/maintenance/objects.ts',
  'src/server/storage/maintenance/journal.ts',
  'src/server/storage/maintenance/canonical.ts',
  'src/server/storage/maintenance/capture.ts',
  'src/server/storage/maintenance/error.ts',
  'src/server/storage/maintenance/parse.ts',
  'src/server/storage/maintenance/snapshot-bundle.ts',
  'src/server/storage/maintenance/verify-bundle.ts',
  'src/server/storage/maintenance/snapshot-ready.ts',
  'src/server/storage/maintenance/postgres.ts',
  'src/server/storage/maintenance/types.ts',
];
const c1Names = c1Rows.map(r => r[1]);
const c1Reviews = c1Names.map(path => ({ path, scope: 'postgres', blob: A, evidence: 'synthetic' }));
const c1Controls = c1Rows.map(([mode, path], i) => ({ id: 'C1-' + i, lane: 'current', mode, path }));
const c1Cohorts = c1Rows.map(([mode, path, tests], i) => ({ id: mode, mode,
  files: [{ path, blob: A, dependencies: Object.fromEntries(c1Deps.map(path => [path, A])), controls: [c1Controls[i].id], tests }] }));
const c1Qualified = (cohort, i) => {
  const out = qualify(cohort);
  out.receipt.tapSha256 = String(i+1).repeat(64);
  out.receipt.artifact = { runId: '1001', runAttempt: '1', artifactId: String(2001+i),
    artifactSha256: String(i+4).repeat(64), head: A };
  return out;
};
const c1Plan = (cohorts, extra = {}) => plan(cohorts, {names:c1Names,reviewed:c1Reviews,cs:c1Controls,...extra});

test('C1 three independent mode descriptors need independent receipt, never bare argv', () => {
  const missing = c1Plan(c1Cohorts);
  assert.equal(missing.status, 'PARTIAL_PG');
  assert.equal(missing.execution, 'NOT_RUN');
  assert.deepEqual(missing.cohorts, []);
  assert.equal(missing.blockedFiles.length, 3);
  assert.ok(missing.blockedFiles.every(row => row.reason === 'RECEIPT_REQUIRED'));
  assert.throws(() => c1Plan(c1Cohorts, { full:true }), /full lane incomplete/);
  const seen = [];
  const mapped = c1Plan(c1Cohorts.map(c1Qualified), { full:true, readers: {verifyReceipt:(receipt, cohort) => {
    seen.push([receipt.mode, cohort.mode, receipt.artifact.artifactId]);
    return true; // synthetic verifier only
  }}});
  assert.equal(mapped.status,'PLAN_COMPLETE_NOT_RUN'); assert.equal(mapped.execution,'NOT_RUN');
  assert.deepEqual(seen,c1Rows.map(([mode],i)=>[mode,mode,String(2001+i)]));
  for (const [i, [mode,path,tests]] of c1Rows.entries()) {
    const row=mapped.cohorts[i];
    assert.equal(row.runnerPreset,mode);assert.equal(row.requiresSupervisor,true);
    assert.equal(row.executionPolicy,'NOT_EXECUTABLE');assert.deepEqual(row.invocations,[]);
    assert.equal(row.environmentPolicy,'owned-private-postgres-c1');
    assert.deepEqual(row.expectedTests,[{path,tests}]);
  }
});

test('C1 rejects generic route, swapped fixed files, combined groups and wrong counts', () => {
  const [a,b] = c1Cohorts;
  assert.throws(()=>c1Plan([{...a,mode:'ordinary-postgres'}],{cs:[{...c1Controls[0],mode:'ordinary-postgres'},...c1Controls.slice(1)]}), /C1 file requires its fixed mode/);
  const wrongPath={...a,files:[{...b.files[0],controls:[c1Controls[0].id]}]};
  assert.throws(()=>c1Plan([wrongPath],{cs:[{...c1Controls[0],path:b.files[0].path},...c1Controls.slice(1)]}), /C1/);
  const wrongCount={...a,files:[{...a.files[0],tests:9}]};
  assert.throws(()=>c1Plan([wrongCount]), /C1 fixed TAP count/);
  assert.throws(()=>c1Plan([{...a,files:[a.files[0],b.files[0]]}]), /C1/);
  assert.throws(()=>c1Plan([{...a,argv:['--test',a.files[0].path]}]), /cohort schema/);
});

test('C1 requires full bounded pin set and exact current source identity before verification', () => {
  const [a] = c1Cohorts;
  const f=a.files[0], deps={...f.dependencies}; delete deps['scripts/ci/c1-no-sqlite.cjs'];
  assert.throws(()=>c1Plan([{...a,files:[{...f,dependencies:deps}]}]), /C1 dependency paths/);
  assert.throws(()=>c1Plan([{...a,files:[{...f,dependencies:{...f.dependencies,'other.ts':A}}]}]), /C1 dependency paths/);
  assert.throws(()=>c1Plan([c1Qualified(a,0)],{readers:{readBlob:p=>p==='scripts/ci/c1-no-sqlite.cjs'?B:readBlob(p),verifyReceipt:()=>assert.fail('must not reach verifier')}}), /dependency blob changed/);
});

test('C1 receipt must bind distinct authenticated archive and per-mode TAP, not aggregate or static evidence', () => {
  const a=c1Qualified(c1Cohorts[0],0), b=c1Qualified(c1Cohorts[1],1);
  assert.throws(()=>c1Plan([qualify(c1Cohorts[0])]), /receipt schema/);
  assert.throws(()=>c1Plan([{...a,receipt:{...a.receipt,mode:b.mode}}]), /receipt mode mismatch/);
  assert.throws(()=>c1Plan([{...a,receipt:{...a.receipt,bindingSha256:H}}]), /binding mismatch/);
  assert.throws(()=>c1Plan([{...a,receipt:{...a.receipt,artifact:{...a.receipt.artifact,artifactId:'bad'}}}]), /C1 artifact identity/);
  assert.throws(()=>c1Plan([a],{readers:{verifyReceipt:()=>false}}), /not independently verified/);
  assert.throws(()=>c1Plan([a,{...b,receipt:{...b.receipt,tapSha256:a.receipt.tapSha256}}]), /C1 duplicate TAP/);
  assert.throws(()=>c1Plan([a,{...b,receipt:{...b.receipt,artifact:{...b.receipt.artifact,artifactId:a.receipt.artifact.artifactId}}}]), /C1 duplicate artifact/);
  assert.throws(()=>c1Plan([a,{...b,receipt:{...b.receipt,artifact:{...b.receipt.artifact,artifactSha256:a.receipt.artifact.artifactSha256}}}]), /C1 duplicate artifact/);
});
