"use strict";
// Fixed test preloader, not a sandbox for hostile JavaScript. The real
// better-sqlite3 module is deliberately never resolved, imported or loaded.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const path = require("node:path");
const { registerHooks } = require("node:module");
const { pathToFileURL } = require("node:url");
const log = process.env.BOARDROOM_IDENTITY_GUARD_LOG;
assert.equal(typeof log, "string");
assert.ok(path.isAbsolute(log));
function record(label) {
  const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    assert.ok(info.isFile() && info.nlink === 1 && info.uid === process.getuid() && (info.mode & 0o777) === 0o600);
    fs.writeSync(fd, label + ":" + process.pid + "\n");
  } finally { fs.closeSync(fd); }
}
record("startup");
if (process.env.NODE_TEST_CONTEXT === "child-v8") record("child");
function deny() {
  try { record("attempt"); }
  finally { process.exit(97); }
}
const key = Symbol.for("boardroom.identity.pg-denied-sqlite");
assert.equal(globalThis[key], undefined);
const stub = new Proxy(function deniedSQLite() {}, { apply: deny, construct: deny, get: deny, set: deny });
Object.defineProperty(globalThis, key, { value: stub, writable: false, configurable: false });
const shim = pathToFileURL(path.join(__dirname, "identity-pg-denied-export.cjs")).href;
function forbidden(value) {
  let decoded;
  try { decoded = decodeURIComponent(value); } catch { decoded = value; }
  return /(?:^|[\\/])(?:better-sqlite3|sqlite3)(?:[\\/]|$)/i.test(decoded)
    || /(?:^|[\\/])[^\\/]*sqlite[^\\/]*\.node(?:$|[?#])/i.test(decoded)
    || decoded === "node:sqlite" || decoded === "sqlite";
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "better-sqlite3") return { url: shim, format: "commonjs", shortCircuit: true };
    if (forbidden(specifier)) return deny();
    const resolved = nextResolve(specifier, context);
    if (forbidden(resolved.url)) return deny();
    return resolved;
  },
});
const dlopen = process.dlopen;
process.dlopen = function guardedDlopen(module, filename, ...rest) {
  if (typeof filename === "string" && forbidden(filename)) return deny();
  return dlopen.call(this, module, filename, ...rest);
};
