import assert from 'node:assert/strict';
import test from 'node:test';
import { linuxTestSelection, planLinuxPartitions } from './linux-test-partitions.mjs';

const names = Array.from({ length: 64 }, (_, i) => `tests/file-${String(i).padStart(2, '0')}.test.ts`);

test('all discovered files, including nested and unmeasured additions, run exactly once', () => {
  const entries = [...names, 'tests/nested/new file.test.ts'];
  const plan = planLinuxPartitions(entries, { [names[0]]: 500_000, 'tests/deleted.test.ts': 900_000 });
  const selected = plan.flatMap(shard => shard.entries);
  assert.deepEqual(selected.toSorted(), entries.toSorted());
  assert.equal(new Set(selected).size, entries.length);
  assert.equal(plan.length, 16);
  assert.ok(plan.every(shard => shard.entries.length > 0));
});

test('the two measured slow files cannot exhaust one shard together', () => {
  // These actual failing-shard costs are scheduling inputs, never pass evidence.
  const weights = { [names[0]]: 564_083, [names[16]]: 542_703 };
  const plan = planLinuxPartitions(names, weights);
  const first = plan.findIndex(shard => shard.entries.includes(names[0]));
  const second = plan.findIndex(shard => shard.entries.includes(names[16]));
  assert.notEqual(first, second);
  assert.ok(Math.max(...plan.map(shard => shard.estimatedMs)) < 600_000);
});

test('discovery order and weight insertion order cannot change the assignment', () => {
  const weights = { [names[5]]: 100_000, [names[21]]: 100_000, [names[9]]: 12_000 };
  const a = planLinuxPartitions(names, weights);
  const b = planLinuxPartitions(names.toReversed(), Object.fromEntries(Object.entries(weights).reverse()));
  assert.deepEqual(a, b);
  assert.deepEqual(planLinuxPartitions(names, {}), planLinuxPartitions(names, {}));
});

test('bad or duplicate discovery and invalid scheduling costs fail closed', () => {
  for (const entries of [[], [names[0], names[0]], ['../outside.test.ts'], ['tests/../outside.test.ts'], ['tests/a.ts'], Array.from({ length: 1025 }, (_, i) => `tests/${i}.test.ts`)]) {
    assert.throws(() => planLinuxPartitions(entries, {}));
  }
  for (const cost of [0, -1, NaN, Infinity, '100', 1.5]) {
    assert.throws(() => planLinuxPartitions(names, { [names[0]]: cost }));
  }
});

// Weights are a content-addressed sample: a tree hash has no meaningful partial
// distance, so the only safe threshold is zero drift from the validated candidate.
// run/attempt/url/candidate/tree are only the current-candidate anchor for this
// assertion; per-file durations come from multiple CI runs' execution reporter.
// Rebaseline all together when the test set changes.
const MEASURED_CANDIDATE = '10bca94fc25f7a7bff0b2b91ccae47acacc286b7';
const MEASURED_TREE = '85440a2d1631168a83378c55895733b73db8b856';
// These are predictive controls, not launcher time limits. The measured stress
// model already includes the conservative margin recorded with its weights.
const PARTITIONED_RUNTIME_MS = 1_440_000;
const RATED_STRESS_CEILING_MS = 1_080_000;
const RATED_RUNTIME_HEADROOM_FRACTION = .25;
const SPLIT_FILES = [
  'tests/00-maintenance-capture.test.ts',
  'tests/memory-replay-zcapture-postgres-basics.test.ts',
  'tests/memory-replay-zcapture-postgres-drift.test.ts',
  'tests/memory-replay-zcapture-postgres-failures.test.ts',
  'tests/zz-maintenance-service-postgres-cli.test.ts',
];

test('real measured stress plan reserves a quarter of the unchanged partition runtime budget', () => {
  const selection = linuxTestSelection('1/16');
  assert.equal(selection.estimatesSource.candidate, MEASURED_CANDIDATE, 'weights must be rebaselined on the current candidate');
  assert.equal(selection.estimatesSource.tree, MEASURED_TREE, 'weights tree drift invalidates current-candidate reconciliation');
  const selected = selection.plan.flatMap(shard => shard.entries);
  assert.deepEqual(selected.toSorted(), selection.entries.toSorted());
  assert.equal(new Set(selected).size, selection.entries.length);
  assert.ok(RATED_STRESS_CEILING_MS <= PARTITIONED_RUNTIME_MS * (1 - RATED_RUNTIME_HEADROOM_FRACTION));
  assert.ok(Math.max(...selection.plan.map(shard => shard.estimatedMs)) <= RATED_STRESS_CEILING_MS,
    `max shard estimate exceeds ${RATED_STRESS_CEILING_MS / 1000}s rated stress ceiling`);
  for (const path of SPLIT_FILES) assert.ok(selection.entries.includes(path), `${path} missing from real plan`);
  const provenance = selection.estimatesSource.rebaseline;
  assert.match(provenance.samplesSha256, /^[0-9a-f]{64}$/);
  assert.ok(provenance.completeObservedFiles > 400, 'stress model must retain broad measured coverage');
  assert.deepEqual(provenance.runEvidence.map(run => run.run), [50104196283, 50084884341]);
  for (const run of provenance.runEvidence) {
    assert.match(run.candidate, /^[0-9a-f]{40}$/);
    assert.deepEqual(run.artifacts.map(([shard]) => shard), Array.from({ length: 16 }, (_, index) => index + 1));
    assert.equal(new Set(run.artifacts.map(([, id]) => id)).size, 16);
    for (const [, id, digest] of run.artifacts) {
      assert.ok(Number.isSafeInteger(id) && id > 0);
      assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    }
  }
});

test('the three PostgreSQL recovery groups each occupy a different bounded shard', () => {
  const { entries, plan } = linuxTestSelection('1/16');
  const files = ['commit', 'encoding', 'replay'].map(group =>
    `tests/maintenance-capture-recovery-postgres-${group}.test.ts`);
  assert.equal(entries.includes('tests/maintenance-capture-recovery-postgres.test.ts'), false,
    'retired combined file must not run the same cases twice');
  const placements = files.map(file => {
    assert.ok(entries.includes(file), `${file} missing from original test glob`);
    const shards = plan.filter(shard => shard.entries.includes(file));
    assert.equal(shards.length, 1, `${file} must be assigned exactly once`);
    assert.ok(shards[0].estimatedMs <= RATED_STRESS_CEILING_MS, `${file} shard exceeds rated stress ceiling`);
    return shards[0].partition;
  });
  assert.equal(new Set(placements).size, files.length, 'do not serialize the slow groups in one shard');
});

test('C1 failure groups and full C2 SQLite occupy five different rated shards', () => {
  const { entries, plan } = linuxTestSelection('1/16');
  assert.ok(!entries.includes('tests/00-maintenance-capture-failures.test.ts'),
    'retired combined file must not duplicate the C1 cases');
  const files = ['sqlite', 'pg-commit', 'pg-cleanup', 'pg-prefix']
    .map(group => `tests/00-maintenance-capture-failures-${group}.test.ts`)
    .concat('tests/maintenance-capture-recovery.test.ts');
  const placements = files.map(file => {
    assert.ok(entries.includes(file), `${file} missing from original test glob`);
    const shards = plan.filter(shard => shard.entries.includes(file));
    assert.equal(shards.length, 1, `${file} must be assigned exactly once`);
    assert.ok(shards[0].estimatedMs <= RATED_STRESS_CEILING_MS, `${file} shard exceeds rated stress ceiling`);
    return shards[0].partition;
  });
  assert.equal(new Set(placements).size, files.length, 'do not serialize these heavy groups in one shard');
});
