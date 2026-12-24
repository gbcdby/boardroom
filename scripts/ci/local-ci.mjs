#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { release } from "node:os";
import { fileURLToPath } from "node:url";

// No legacy default, arbitrary focus, shard, native or full suite may be
// selected. Only this explicit, fixed neutral toolchain path is active.
const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== "--type-build" || process.env.NODE_OPTIONS !== undefined
    || process.env.NODE_PATH !== undefined || process.execArgv.length !== 0) {
  console.error("RETIRED/NOT_RUN: select --type-build alone without Node execution overrides; historical local modes are disabled.");
  process.exit(2);
}
const root = fileURLToPath(new URL("../..", import.meta.url));
const outDir = path.join(root, ".agent-output", "local-ci");
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG };
const commands = Object.freeze([
  ["typecheck:server", "node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json"],
  ["typecheck:web", "node_modules/vue-tsc/bin/vue-tsc.js", "--noEmit", "-p", "src/web/tsconfig.json"],
  ["build:web", "node_modules/vite/bin/vite.js", "build", "--config", "src/web/vite.config.ts"],
]);
const started = new Date().toISOString();
const results = [];
for (const [name, tool, ...toolArgs] of commands) {
  const at = Date.now();
  console.log(`BUILD_ONLY: ${name}`);
  // Invoke only locked local CLI paths; no npm hooks, install, native build,
  // test selection, shell expansion or database-bound command.
  const run = spawnSync(process.execPath, [path.join(root, tool), ...toolArgs], {
    cwd: root, env, stdio: "inherit",
  });
  const exitCode = run.error || run.signal ? 1 : (run.status ?? 1);
  results.push({ name, command: [tool, ...toolArgs], exitCode, durationMs: Date.now() - at });
  if (exitCode !== 0) break;
}
const passed = results.length === commands.length && results.every(row => row.exitCode === 0);
function gitValue(args) {
  const value = spawnSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return value.status === 0 ? value.stdout.trim() : null;
}
const dirty = gitValue(["status", "--porcelain"]);
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({
  scope: "BUILD_ONLY", status: passed ? "PASS" : "FAIL", pgAcceptance: "NOT_RUN", historical: "NOT_RUN",
  started, finished: new Date().toISOString(),
  candidate: { commit: gitValue(["rev-parse", "HEAD"]), tree: gitValue(["rev-parse", "HEAD^{tree}"]),
    worktreeDirty: dirty === null ? null : dirty !== "" },
  host: { platform: process.platform, arch: process.arch, release: release() }, node: process.version, results,
}, null, 2) + "\n");
console.log(`BUILD_ONLY ${passed ? "PASS" : "FAIL"}; PostgreSQL and historical tests: NOT_RUN`);
if (!passed) process.exitCode = 1;
