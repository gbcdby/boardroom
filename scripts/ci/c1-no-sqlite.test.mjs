import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

test('C1 fixed guard needs no real SQLite package and denies attempts even if caught', () => {
  const root = mkdtempSync(join(tmpdir(), 'boardroom-c1-guard-'));
  const dir = join(root, 'c1'), scripts = join(root, 'scripts/ci');
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(scripts, { recursive: true });
  const preload = join(scripts, 'c1-no-sqlite.cjs');
  const canary = join(scripts, 'c1-guard-canary.cjs');
  for (const name of ['c1-no-sqlite.cjs', 'c1-guard-canary.cjs',
    'identity-pg-no-sqlite.cjs', 'identity-pg-denied-export.cjs'])
    copyFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), join(scripts, name));
  try {
    const run = (log, args) => {
      const file = join(dir, log);
      writeFileSync(file, '', { mode: 0o600 });
      return spawnSync(process.execPath, ['--require', preload, ...args], {
        env: { PATH: process.env.PATH, BOARDROOM_C1_GUARD_LOG: file }, encoding: 'utf8', timeout: 5000,
      });
    };
    const c = run('canary.log', [canary]);
    assert.equal(c.status, 97, c.stderr);
    assert.match(readFileSync(join(dir, 'canary.log'), 'ascii'), /^startup:([1-9][0-9]*)\nattempt:\1\n$/);
    const fixture = join(root, 'fixture.test.mjs');
    writeFileSync(fixture, 'import test from "node:test";import assert from "node:assert/strict";import DB from "better-sqlite3";test("guarded import",()=>assert.equal(typeof DB,"function"));');
    const positive = run('guard.log', ['--test', fixture]);
    assert.equal(positive.status, 0, positive.stderr);
    const log = readFileSync(join(dir, 'guard.log'), 'ascii');
    assert.match(log, /^startup:\d+\nstartup:(\d+)\nchild:\1\n$/);
    assert.doesNotMatch(log, /attempt:/);
    // The child dies despite catching the synthetic constructor failure.
    writeFileSync(fixture, 'import test from "node:test";import DB from "better-sqlite3";test("guarded construction",()=>{try{new DB(":memory:")}catch{}});');
    const negative = run('guard.log', ['--test', fixture]);
    assert.notEqual(negative.status, 0);
    assert.match(readFileSync(join(dir, 'guard.log'), 'ascii'), /child:(\d+)\nattempt:\1\n$/);
    // Absolute package path outside the stage cannot reach a synthetic module.
    const outside = join(root, 'external/better-sqlite3'), marker = join(root, 'loaded');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside,'index.cjs'), 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "loaded");');
    writeFileSync(fixture, 'try{await import(' + JSON.stringify(pathToFileURL(join(outside,'index.cjs')).href) + ')}catch{}');
    assert.equal(run('guard.log', [fixture]).status, 97);
    assert.equal(existsSync(marker), false);
    // Stage must exclude the real package even before installing hooks.
    mkdirSync(join(root, 'node_modules/better-sqlite3'), { recursive: true });
    const refused = run('canary.log', [canary]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /C1 staged real SQLite package forbidden/);
    assert.equal(readFileSync(join(dir, 'canary.log'), 'ascii'), '');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
