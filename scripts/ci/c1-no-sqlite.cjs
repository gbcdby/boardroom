'use strict';
// Trusted fixed test code, not a sandbox against malicious JS. Preserve the
// real prototype used by C1 PG branches. Block actual construction/call.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const log = process.env.BOARDROOM_C1_GUARD_LOG;
assert.equal(typeof log, 'string');
assert.ok(path.isAbsolute(log) && /\/c1\/(?:guard|canary)\.log$/.test(log));
function record(label) {
  const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const info = fs.fstatSync(fd);
    assert.ok(info.isFile() && info.nlink === 1 && info.uid === process.getuid());
    fs.writeSync(fd, label + ':' + process.pid + '\n');
  } finally { fs.closeSync(fd); }
}
record('startup');
if (process.env.NODE_TEST_CONTEXT === 'child-v8') record('child');
const resolved = require.resolve('better-sqlite3');
const real = require(resolved);
function deny() { record('attempt'); throw new Error('C1 SQLite construction forbidden'); }
const guarded = new Proxy(real, { apply: deny, construct: deny });
const key = Symbol.for('boardroom.c1.sqlite-guard');
assert.equal(globalThis[key], undefined);
Object.defineProperty(globalThis, key, { value: guarded, writable: false, configurable: false });
require.cache[resolved].exports = guarded;
// ESM's CommonJS translation can retain the original export even when the
// require cache is rewritten. Redirect the actual resolved entry to a fresh
// CJS shim for both require and import; that shim exposes only this proxy.
const target = pathToFileURL(resolved).href;
const shim = pathToFileURL(path.join(__dirname, 'c1-sqlite-guard-export.cjs')).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    return result.url === target ? { ...result, url: shim, format: 'commonjs', shortCircuit: true } : result;
  },
});
