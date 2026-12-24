"use strict";
// Fixed candidate PG preloader, not a sandbox for intentionally hostile tests.
// No shim, no actual SQLite resolution/load. Only the exact trusted Linux
// source-file bridge produced by the protected fixture build is permitted.
const fs = require("node:fs");
const path = require("node:path");
const { registerHooks } = require("node:module");
const { fileURLToPath } = require("node:url");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "../..");
const log = process.env.BOARDROOM_CANDIDATE_GUARD_LOG;
const preset = process.env.BOARDROOM_CANDIDATE_PRESET;
const logs = preset === "maintenance-pg-regressions" ? [
  "maintenance-backup-lifecycle-postgres.test.ts", "maintenance-control-sql-postgres.test.ts",
  "maintenance-controller-history-postgres.test.ts", "maintenance-mutex-heartbeat-postgres.test.ts",
  "maintenance-source-facts-postgres.test.ts", "maintenance-mutex-lifecycle-postgres.test.ts",
  "maintenance-source-audit-postgres.test.ts", "maintenance-source-lock-lifecycle-postgres.test.ts",
] : preset === "maintenance-ready-readonly" ? ["maintenance-ready-revalidation-postgres.acceptance.ts"] : null;
if (!logs) process.exit(97);
const validFile = new Set([...logs, "canary-cjs", "canary-esm", "canary-native"].map(name => name + ".log"));
const logRoot = path.join(root, ".agent-output/linux-ci-isolation", preset, "candidate-guard");
const expectedNative = process.env.BOARDROOM_CANDIDATE_NATIVE_SHA256;
if (typeof expectedNative !== "string" || !/^[0-9a-f]{64}$/.test(expectedNative)) process.exit(97);
const addon = path.join(root, "build/maintenance-platform/maintenance-source-files-linux-x64.node");
if (typeof log !== "string" || path.dirname(log) !== logRoot ||
    !validFile.has(path.basename(log)) ||
    !process.env.NODE_OPTIONS?.split(" ").includes("--no-experimental-sqlite")) process.exit(97);
function record(kind) {
  const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600)
      process.exit(97);
    fs.writeSync(fd, kind + ":" + process.pid + "\n");
  } finally { fs.closeSync(fd); }
}
function deny() {
  try { record("attempt"); }
  finally { process.exit(97); }
}
record("startup");
if (process.env.NODE_TEST_CONTEXT === "child-v8") record("child");
function name(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}
function engine(value) {
  const decoded = name(value);
  return /(?:^|[\\/])(?:node:|@)?(?:better-sqlite3|sqlite3?|sqlite\.ts|sqlcipher|libsql|sql\.js)(?:[\\/]|$|[?#])/i.test(decoded) ||
    /(?:^|[\\/])[^\\/]*sqlite[^\\/]*\.node(?:$|[?#])/i.test(decoded);
}
function exactAddon(value) {
  try {
    const resolved = value.startsWith("file:") ? fileURLToPath(value) : path.resolve(value);
    if (resolved !== addon || fs.realpathSync(resolved) !== addon) return false;
    const info = fs.lstatSync(resolved);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() ||
        (info.mode & 0o777) !== 0o700 || info.size < 64 || info.size > 16 * 1024 * 1024) return false;
    // Bound the sole native exception to real ELF64 little-endian x64 shared
    // objects; the protected fixture compiler/source/headers supply provenance.
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== BigInt(info.dev) || opened.ino !== BigInt(info.ino) || opened.size !== BigInt(info.size)) return false;
      const payload = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < payload.length) {
        const count = fs.readSync(fd, payload, offset, payload.length - offset, offset);
        if (count === 0) return false;
        offset += count;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return false;
      return payload.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) &&
        payload.readUInt16LE(16) === 3 && payload.readUInt16LE(18) === 62 &&
        createHash("sha256").update(payload).digest("hex") === expectedNative;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}
const native = value => /\.node(?:$|[?#])/i.test(name(value));
registerHooks({
  resolve(specifier, context, next) {
    if (engine(specifier)) return deny();
    // Reject unknown native paths before normal resolution, including relative
    // names which must be resolved from the actual requesting module.
    if (native(specifier)) {
      let selected = specifier;
      if (specifier.startsWith(".")) {
        try { selected = new URL(specifier, context.parentURL).href; } catch { return deny(); }
      }
      if (!exactAddon(selected)) return deny();
    }
    const resolved = next(specifier, context);
    if (engine(resolved.url) || (native(resolved.url) && !exactAddon(resolved.url))) return deny();
    return resolved;
  },
});
const dlopen = process.dlopen;
process.dlopen = function guardedDlopen(module, filename, ...rest) {
  if (typeof filename !== "string" || engine(filename) || !exactAddon(filename)) return deny();
  return dlopen.call(this, module, filename, ...rest);
};
