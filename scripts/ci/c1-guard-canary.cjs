'use strict';
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const guarded = globalThis[Symbol.for('boardroom.c1.sqlite-guard')];
assert.equal(Database, guarded);
(async () => {
  const { default: imported } = await import('better-sqlite3');
  // Prove both routes resolve to the guard before attempting construction.
  assert.equal(imported, guarded);
  assert.throws(() => new imported(':memory:'), /C1 SQLite construction forbidden/);
})().catch(error => { console.error(error); process.exitCode = 1; });
