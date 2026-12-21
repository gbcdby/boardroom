import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { assertBatchTap, files, modeKey, requireDedicatedUrl, root } from "./identity-pg-batch.mjs";

assert.equal(process.platform, "linux", "PG identity batch requires Linux process-group timeout");
assert.equal(process.argv.length, 2, "the PG identity batch accepts no file or runner overrides");
assert.equal(process.env[modeKey], undefined, "PG identity batch mode must originate in its own runner");
assert.equal(process.env.NODE_TEST_CONTEXT, undefined, "run the PG identity batch directly");
assert.equal(process.env.NODE_OPTIONS, undefined, "ambient Node execution overrides forbidden");
const dedicatedUrl = requireDedicatedUrl();
// GNU timeout owns a separate process group. Do not send a timeout signal
// only to Node's parent runner while isolated file processes are still alive.
const run = spawnSync("/usr/bin/timeout", ["--signal=TERM", "--kill-after=5s", "180s", process.execPath,
  "--test", "--test-isolation=process", "--test-concurrency=1", "--test-reporter=tap", ...files], {
  cwd: root,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: "C.UTF-8",
    AGENT_STUDIO_PG_TEST_URL: dedicatedUrl, [modeKey]: "1" },
  encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
});
assert.ok(!run.error && !run.signal, "PG identity batch execution did not complete");
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);
assertBatchTap(run.status, run.stdout);
