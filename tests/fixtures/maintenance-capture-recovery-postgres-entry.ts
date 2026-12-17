import test, { before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const supported = process.platform === "linux" && !!process.env.AGENT_STUDIO_PG_TEST_URL;
export const nativeTest = supported ? test : test.skip;
before(() => {
  if (!supported) return;
  const build = spawnSync(process.execPath,
    [fileURLToPath(new URL("../../scripts/build-maintenance-platform.mjs", import.meta.url)), "--source-files"],
    { encoding: "utf8", timeout: 60_000 });
  assert.equal(build.status, 0, build.stderr);
});
