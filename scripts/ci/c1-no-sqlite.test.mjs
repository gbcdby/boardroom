import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

test('C1 preload proves constructor canary and actual isolated child marker without opening SQLite', () => {
  const root = mkdtempSync(join(tmpdir(), 'boardroom-c1-guard-'));
  const dir = join(root, 'c1');
  mkdirSync(dir, { mode: 0o700 });
  const preload = join(root, 'c1-no-sqlite.cjs');
  const canary = join(root, 'c1-guard-canary.cjs');
  // Fake package cannot open any database even if a regression bypasses the
  // hook; the constructor throws a distinct failure.
  for (const name of ['c1-no-sqlite.cjs', 'c1-sqlite-guard-export.cjs', 'c1-guard-canary.cjs'])
    copyFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), join(root, name));
  const moduleDir = join(root, 'node_modules/better-sqlite3');
  mkdirSync(moduleDir, { recursive: true });
  const database = join(moduleDir, 'index.js');
  writeFileSync(database, 'module.exports = function FakeDatabase(){throw new Error("SYNTHETIC_REAL_CONSTRUCTOR_REACHED")}');
  try {
    const run = (log, args) => spawnSync(process.execPath, ['--require', preload, ...args], {
      env: { PATH: process.env.PATH, BOARDROOM_C1_GUARD_LOG: join(dir, log) }, encoding: 'utf8', timeout: 5000,
    });
    const c = run('canary.log', [canary]);
    assert.equal(c.status, 0, c.stderr);
    assert.match(readFileSync(join(dir, 'canary.log'), 'ascii'), /^startup:([1-9][0-9]*)\nattempt:\1\n$/);
    const fixture = join(root, 'fixture.test.mjs');
    writeFileSync(fixture, 'import test from "node:test";import assert from "node:assert/strict";import DB from ' +
      JSON.stringify(pathToFileURL(database).href) + ';test("guarded import",()=>assert.equal(typeof DB.prototype,"object"));');
    const positive = run('guard.log', ['--test', fixture]);
    assert.equal(positive.status, 0, positive.stderr);
    const log = readFileSync(join(dir, 'guard.log'), 'ascii');
    assert.match(log, /^startup:\d+\nstartup:(\d+)\nchild:\1\n$/);
    assert.doesNotMatch(log, /attempt:/);
    writeFileSync(fixture, 'import test from "node:test";import assert from "node:assert/strict";import DB from ' +
      JSON.stringify(pathToFileURL(database).href) + ';test("guarded construction",()=>assert.throws(()=>new DB(":memory:"), /C1 SQLite construction forbidden/));');
    // Same process-specific trace contains an intentionally blocked attempt;
    // no SQLite constructor is reached.
    const negative = run('guard.log', ['--test', fixture]);
    assert.equal(negative.status, 0, negative.stdout + negative.stderr);
    assert.match(readFileSync(join(dir, 'guard.log'), 'ascii'), /child:(\d+)\nattempt:\1\n$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
