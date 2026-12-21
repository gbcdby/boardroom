import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const digestInventory = entries => createHash('sha256').update(JSON.stringify(entries)).digest('hex');
export const digestBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const scopes = new Set(['neutral', 'postgres', 'legacy', 'mixed']);

// Known dependency pins are deliberately bounded, not a transitive import closure.
const ordinaryReceipts = new Map([
  ['after-commit', 5], ['database-read-snapshot', 3], ['work-event-lifecycle', 3],
].map(([name, tests]) => [`tests/${name}-postgres.test.ts`, {
  tests,
  dependencies: ['scripts/ci/identity-pg-batch.mjs', `tests/helpers/${name}-cases.ts`, 'tests/helpers/identity-fixture.ts'].sort(),
}]));

function verifyReceipt(entry, readBlob) {
  const expected = ordinaryReceipts.get(entry.path);
  const receipt = entry.receipt;
  if (!expected) {
    assert.equal(receipt, undefined, 'unsupported mode-qualified receipt');
    return;
  }
  assert.ok(receipt, 'required mode-qualified receipt');
  assert.equal(entry.scope, 'postgres', 'invalid receipt scope');
  assert.equal(receipt.mode, 'ordinary-node-postgres', 'invalid receipt mode');
  assert.match(receipt.tree, /^[a-f0-9]{40}$/);
  assert.match(receipt.tapSha256, /^[a-f0-9]{64}$/);
  assert.equal(receipt.tests, expected.tests, 'unexpected receipt case count');
  assert.equal(receipt.passed, expected.tests, 'unexpected receipt pass count');
  assert.equal(receipt.skipped, 0, 'unexpected receipt skips');
  assert.deepEqual(Object.keys(receipt.dependencies ?? {}).sort(), expected.dependencies, 'receipt dependency paths changed');
  for (const path of expected.dependencies) {
    const blob = receipt.dependencies[path];
    assert.match(blob, /^[a-f0-9]{40}$/);
    assert.equal(readBlob(path), blob, `receipt dependency blob changed: ${path}`);
  }
}

// This is an audit only. No result from this module is an execution allowlist.
export function auditInventory(discovered, manifest, readBlob) {
  assert.equal(manifest.schema, 'boardroom-linux-test-scope/v2');
  const names = discovered.toSorted();
  assert.equal(new Set(names).size, names.length, 'duplicate discovered file');
  assert.equal(names.length, manifest.count, 'discovery count changed');
  assert.equal(digestInventory(names), manifest.digest, 'discovery paths changed');
  const paths = new Set(names), reviews = new Map();
  for (const entry of manifest.reviewed) {
    assert.ok(paths.has(entry.path), 'review not in exact discovery');
    assert.ok(!reviews.has(entry.path), 'duplicate review');
    assert.ok(scopes.has(entry.scope), 'invalid reviewed scope');
    assert.ok(typeof entry.evidence === 'string' && entry.evidence.trim(), 'missing review evidence');
    assert.match(entry.blob, /^[a-f0-9]{40}$/);
    assert.equal(readBlob(entry.path), entry.blob, 'reviewed source blob changed');
    verifyReceipt(entry, readBlob);
    reviews.set(entry.path, entry);
  }
  for (const path of ordinaryReceipts.keys()) {
    if (paths.has(path)) assert.ok(reviews.has(path), `required mode-qualified review missing: ${path}`);
  }
  const rows = names.map(path => reviews.get(path) ?? { path, scope: 'unknown' });
  return { count: names.length, digest: manifest.digest, unknown: names.length - reviews.size, rows };
}
