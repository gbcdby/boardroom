import test from 'node:test';
import assert from 'node:assert/strict';
import { auditInventory, digestInventory } from './linux-test-scope-audit.mjs';

const files = ['tests/a.test.ts', 'tests/b.test.ts'];
const reviewed = { path: files[0], scope: 'postgres', blob: 'a'.repeat(40), evidence: 'fixture trace' };
const manifest = { schema: 'boardroom-linux-test-scope/v2', count: 2, digest: digestInventory(files), reviewed: [reviewed] };
const read = () => reviewed.blob;

test('unknown is explicit and discovery order does not change the receipt', () => {
  assert.deepEqual(auditInventory(files.toReversed(), manifest, read).rows, [reviewed, { path: files[1], scope: 'unknown' }]);
});
test('path drift is rejected even when the count matches', () => {
  assert.throws(() => auditInventory([files[0], 'tests/new.test.ts'], manifest, read), /paths changed/);
  assert.throws(() => auditInventory([files[0]], manifest, read), /count changed/);
  assert.throws(() => auditInventory([files[0], files[0]], manifest, read), /duplicate discovered/);
});
test('unbacked, stale, duplicate and off-inventory review rows fail', () => {
  const check = (rows, message) => assert.throws(() => auditInventory(files, { ...manifest, reviewed: rows }, read), message);
  check([reviewed, reviewed], /duplicate review/);
  check([{ ...reviewed, path: 'tests/missing.test.ts' }], /not in/);
  check([{ ...reviewed, scope: 'unknown' }], /invalid reviewed scope/);
  check([{ ...reviewed, evidence: '' }], /missing review evidence/);
  assert.throws(() => auditInventory(files, manifest, () => 'b'.repeat(40)), /blob changed/);
});

test('ordinary receipt requires exact known dependencies, counts and mode', () => {
  const path = 'tests/after-commit-postgres.test.ts';
  const dependencies = Object.fromEntries([
    'scripts/ci/identity-pg-batch.mjs',
    'tests/helpers/after-commit-cases.ts',
    'tests/helpers/identity-fixture.ts',
  ].map(path => [path, reviewed.blob]));
  const receipt = { mode: 'ordinary-node-postgres', tree: reviewed.blob,
    tests: 5, passed: 5, skipped: 0, tapSha256: 'b'.repeat(64), dependencies };
  const run = (overrides = {}, readBlob = read) => auditInventory([path], {
    ...manifest, count: 1, digest: digestInventory([path]),
    reviewed: [{ ...reviewed, path, receipt, ...overrides }],
  }, readBlob);
  assert.equal(run().rows[0].receipt, receipt);
  assert.throws(() => auditInventory([path], {
    ...manifest, count: 1, digest: digestInventory([path]), reviewed: [],
  }, read), /required mode-qualified review missing/);
  assert.throws(() => run({ receipt: undefined }), /required mode-qualified receipt/);
  assert.throws(() => run({ receipt: { ...receipt, mode: 'identity-pg-batch' } }), /invalid receipt mode/);
  assert.throws(() => run({ receipt: { ...receipt, skipped: 1 } }), /unexpected receipt skips/);
  assert.throws(() => run({ receipt: { ...receipt, dependencies: {} } }), /dependency paths changed/);
  assert.throws(() => run({}, key => key === path ? reviewed.blob : undefined), /dependency blob changed/);
  assert.throws(() => run({}, key => key === path ? reviewed.blob : 'c'.repeat(40)), /dependency blob changed/);
});
