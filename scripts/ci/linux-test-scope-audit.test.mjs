import test from 'node:test';
import assert from 'node:assert/strict';
import { auditInventory, digestInventory } from './linux-test-scope-audit.mjs';

const files = ['tests/a.test.ts', 'tests/b.test.ts'];
const reviewed = { path: files[0], scope: 'postgres', blob: 'a'.repeat(40), evidence: 'fixture trace' };
const manifest = { schema: 'boardroom-linux-test-scope/v1', count: 2, digest: digestInventory(files), reviewed: [reviewed] };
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
