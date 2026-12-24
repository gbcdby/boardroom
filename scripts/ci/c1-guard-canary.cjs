'use strict';
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const guarded = globalThis[Symbol.for('boardroom.identity.pg-denied-sqlite')];
assert.equal(Database, guarded);
(async () => {
  const { default: imported } = await import('better-sqlite3');
  assert.equal(imported, guarded);
  // The synthetic stub terminates this process, even if a caller catches.
  try { new imported(':memory:'); } catch {}
  process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
