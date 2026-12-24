// Trusted fixed memory-data, transaction-data and decision-data lanes only. Not a sandbox for hostile JavaScript.
"use strict";
const fs = require("node:fs");
const Module = require("node:module");
const cp = require("node:child_process");
const path = require("node:path");
// Trusted fixed data lanes. The job identity is set by the scrubbed launcher;
// no environment-selected path, arbitrary test file or command is accepted.
const job = process.env.GITHUB_JOB;
const lane = job === "postgres-memory-data" ? {
  entry: "memory-data", log: "BOARDROOM_MEMORY_GUARD_LOG", files: [
    "memory-repository-postgres.test.ts.log", "memory-durable-head-commit-postgres.test.ts.log",
    "memory-domain-postgres.test.ts.log", "memory-http-postgres.test.ts.log"]
} : job === "postgres-transaction-data" ? {
  entry: "transaction-data", log: "BOARDROOM_TRANSACTION_GUARD_LOG", files: [
    "after-commit-postgres.test.ts.log", "database-read-snapshot-postgres.test.ts.log",
    "work-event-lifecycle-postgres.test.ts.log"]
} : job === "postgres-decision-data" ? {
  entry: "decision-data", log: "BOARDROOM_DECISION_GUARD_LOG", files: [
    "decisions-database-storage-postgres.test.ts.log", "decisions-purge-postgres.test.ts.log",
    "decisions-repository-postgres.test.ts.log"]
} : null;
if (!lane) process.exit(97);
const log = process.env[lane.log];
const guardRoot = path.join(process.cwd(), ".agent-output/linux-ci-isolation", lane.entry, "guard");
const validNames = new Set(["canary-cjs.log", "canary-esm.log", "canary-native.log", "canary-child.log", ...lane.files]);
if (typeof log !== "string" || path.dirname(log) !== guardRoot || !validNames.has(path.basename(log)) ||
    process.env.NODE_OPTIONS !== "--no-experimental-sqlite --require=" + path.join(process.cwd(), "scripts/ci/memory-pg-no-engine.cjs"))
  process.exit(97);
function record(kind) {
  const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600) process.exit(97);
    fs.writeSync(fd, kind + ":" + process.pid + "\n");
  } finally { fs.closeSync(fd); }
}
function deny() { try { record("attempt"); } finally { process.exit(97); } }
function blocked(value) {
  if (typeof value !== "string") return false;
  let normalized; try { normalized = decodeURIComponent(value); } catch { normalized = value; }
  return /(?:^|[\\/])(?:node:|@)?(?:better-sqlite3|sqlite3?|sqlite\.ts|sqlcipher|libsql|sql\.js)(?:[\\/]|$|[?#])/i.test(normalized) ||
    /\.node(?:$|[?#])/i.test(normalized);
}
record("startup");
const child = process.env.NODE_TEST_CONTEXT === "child-v8";
if (child) record("child");
const original = Module._load;
Module._load = function (specifier, ...args) {
  if (blocked(specifier)) deny();
  return original.call(this, specifier, ...args);
};
Module.registerHooks({ resolve(specifier, context, next) {
  if (blocked(specifier)) deny();
  const result = next(specifier, context);
  if (blocked(result.url)) deny();
  return result;
}});
process.dlopen = deny;
// The fixed Node --test parent launches its one test-file child; actual
// test-file code and the child canary cannot launch any subprocess.
if (child || path.basename(log) === "canary-child.log") {
  for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"])
    cp[method] = deny;
  Module.syncBuiltinESMExports();
}
