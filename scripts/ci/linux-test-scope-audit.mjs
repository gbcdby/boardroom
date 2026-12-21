import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const digestInventory = entries => createHash('sha256').update(JSON.stringify(entries)).digest('hex');
export const digestBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const scopes = new Set(['neutral', 'postgres', 'legacy', 'mixed']);

// This is an audit only. No result from this module is an execution allowlist.
export function auditInventory(discovered, manifest, readBlob) {
  assert.equal(manifest.schema, 'boardroom-linux-test-scope/v1');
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
    reviews.set(entry.path, entry);
  }
  const rows = names.map(path => reviews.get(path) ?? { path, scope: 'unknown' });
  return { count: names.length, digest: manifest.digest, unknown: names.length - reviews.size, rows };
}
