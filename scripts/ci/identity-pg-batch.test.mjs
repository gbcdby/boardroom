import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { assertBatchTap, expected, files, modeKey, readBatchMode, requireDedicatedUrl, root } from "./identity-pg-batch.mjs";

const dsn = "postgresql://tester@127.0.0.1:15432/owned_fixture";
const env = { [modeKey]: "1", NODE_TEST_CONTEXT: "child-v8", AGENT_STUDIO_PG_TEST_URL: dsn };
const argv = ["node", resolve(root, files[0])];

test("default ignores this batch and explicit mode requires an owned isolated child", () => {
  assert.equal(readBatchMode({}, []), undefined);
  assert.equal(readBatchMode(env, argv, value => value), dsn);
  assert.throws(() => readBatchMode({ ...env, NODE_TEST_CONTEXT: undefined }, argv, value => value), /isolated Node/);
  assert.throws(() => readBatchMode(env, ["node", resolve(root, "tests/other.test.ts")], value => value), /not owned/);
  assert.throws(() => readBatchMode(env, [...argv, "extra"], value => value), /exact test child argv/);
});
test("dedicated URL never falls back to the application or ambient libpq", () => {
  assert.throws(() => requireDedicatedUrl({ AGENT_STUDIO_PG_CONNECTION_STRING: dsn }), /application DSN/);
  assert.throws(() => requireDedicatedUrl({ ...env, PGOPTIONS: "-c search_path=other" }), /libpq/);
  assert.throws(() => requireDedicatedUrl({ ...env, AGENT_STUDIO_PG_TEST_URL: undefined }), /dedicated.*required/);
  assert.throws(() => requireDedicatedUrl({ ...env, AGENT_STUDIO_PG_TEST_URL: dsn + "?host=elsewhere" }), /loopback/);
});
test("failed, partial, duplicated and skipped TAP cannot be green", () => {
  const summary = `# tests ${expected}\n# pass ${expected}\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  assertBatchTap(0, summary);
  assert.throws(() => assertBatchTap(1, summary), /process failed/);
  assert.throws(() => assertBatchTap(0, summary.replace("# skipped 0", "# skipped 1")), /unexpected TAP/);
  assert.throws(() => assertBatchTap(0, summary.repeat(2)), /duplicate TAP/);
  assert.throws(() => assertBatchTap(0, ""), /missing/);
});
