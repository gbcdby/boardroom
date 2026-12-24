import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { assertBatchTap, files, modeKey, requireDedicatedUrl, root } from "./identity-pg-batch.mjs";

assert.equal(process.platform, "linux", "PG identity batch requires Linux process-group timeout");
assert.equal(process.argv.length, 2, "the PG identity batch accepts no file or runner overrides");
assert.equal(process.env[modeKey], undefined, "PG identity batch mode must originate in its own runner");
assert.equal(process.env.NODE_TEST_CONTEXT, undefined, "run the PG identity batch directly");
assert.equal(process.env.NODE_OPTIONS, undefined, "ambient Node execution overrides forbidden");
assert.equal(process.env.BOARDROOM_IDENTITY_GUARD_LOG, undefined, "ambient guard override forbidden");
const dedicatedUrl = requireDedicatedUrl();
assert.equal(new URL(dedicatedUrl).pathname, "/boardroom_identity", "fixed identity test database required");
const privateRoot = mkdtempSync(join(tmpdir(), "boardroom-identity-guard-"));
assert.ok(isAbsolute(privateRoot));
const guard = join(root, "scripts/ci/identity-pg-no-sqlite.cjs");
const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: "C.UTF-8" };
try {
  const canary = join(privateRoot, "canary.log"), trace = join(privateRoot, "guard.log");
  for (const file of [canary, trace]) writeFileSync(file, "", { mode: 0o600, flag: "wx" });
  // Run the same fixed preload with a synthetic denied constructor. Even a
  // caught attempt must fail the process. No real module can be resolved.
  const negative = spawnSync(process.execPath, ["--require", guard, "--input-type=module", "-e",
    'import DB from "better-sqlite3";try { new DB(":memory:"); } catch {}'], {
    cwd: root, env: { ...baseEnv, BOARDROOM_IDENTITY_GUARD_LOG: canary },
    encoding: "utf8", timeout: 5000,
  });
  assert.ok(!negative.error && !negative.signal && negative.status === 97, "SQLite guard canary did not terminate");
  assert.match(readFileSync(canary, "utf8"), /^startup:([1-9]\d*)\nattempt:\1\n$/);
  process.stdout.write("identity SQLite denial canary: PASS\n");
  // GNU timeout owns a separate process group. Do not send a timeout signal
  // only to Node's parent runner while isolated file processes are still alive.
  const run = spawnSync("/usr/bin/timeout", ["--signal=TERM", "--kill-after=5s", "180s", process.execPath,
    "--require", guard, "--test", "--test-isolation=process", "--test-concurrency=1", "--test-reporter=tap", ...files], {
    cwd: root,
    env: { ...baseEnv, AGENT_STUDIO_PG_TEST_URL: dedicatedUrl, [modeKey]: "1", BOARDROOM_IDENTITY_GUARD_LOG: trace },
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  const records = readFileSync(trace, "utf8");
  const starts = [...records.matchAll(/^startup:(\d+)$/gm)].map(row => row[1]);
  const children = [...records.matchAll(/^child:(\d+)$/gm)].map(row => row[1]);
  const attempts = [...records.matchAll(/^attempt:(\d+)$/gm)];
  process.stdout.write(`identity SQLite guard: startups=${starts.length}, children=${children.length}, attempts=${attempts.length}\n`);
  process.stdout.write(run.stdout ?? "");
  process.stderr.write(run.stderr ?? "");
  assert.ok(!run.error && !run.signal, "PG identity batch execution did not complete");
  assert.equal(attempts.length, 0, "SQLite attempt forbidden in PG identity batch");
  assert.ok(/^(?:(?:startup|child):[1-9]\d*\n)+$/.test(records), "unexpected SQLite guard trace");
  assert.equal(starts.length, files.length + 1, "guard must start in test parent and all fixed children");
  assert.equal(new Set(starts).size, starts.length, "duplicate guard startup identity");
  assert.equal(children.length, files.length, "guard must start in every fixed test child");
  assert.equal(new Set(children).size, children.length, "duplicate guard child identity");
  assert.ok(children.every(pid => starts.includes(pid)), "guard child lacks startup receipt");
  assertBatchTap(run.status, run.stdout);
} finally {
  rmSync(privateRoot, { recursive: true, force: true });
}
