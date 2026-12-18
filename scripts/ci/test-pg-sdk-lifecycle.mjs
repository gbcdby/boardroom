import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertSdkPgIdentity, beginSdkReport, cleanupSdkApplication, publishSdkReport, sdkFailureMessages, SDK_PG_IDENTITY_SQL, sdkProcessGroupAbsent } from "../pg-sdk-fixture.mjs";

test("SDK identity is verified on the supplied application connection", async () => {
  const expected = { schema: "dedicated", database: "test_only", role: "fixture" };
  await assertSdkPgIdentity(async sql => { assert.equal(sql, SDK_PG_IDENTITY_SQL); return [expected]; }, expected);
  for (const [key, bad] of [["schema", "public"], ["database", "wrong"], ["role", "different"]]) {
    await assert.rejects(assertSdkPgIdentity(async () => [{ ...expected, [key]: bad }], expected), /did not match/);
  }
});

test("failed or unconfirmed boot does not grant a schema drop or directory deletion", async () => {
  for (const server of [undefined, { async close() { throw new Error("SECRET low-level text"); } }]) {
    const directory = await mkdtemp(path.join(tmpdir(), "pg-sdk-close-"));
    const closeCalls = [], errors = ["primary business failure"];
    try {
      const stopped = await cleanupSdkApplication({ startupAttempted: true, server, directory,
        database: { async close(arg) { closeCalls.push(arg); } } }, errors);
      assert.equal(stopped, false);
      assert.deepEqual(closeCalls, [{ dropSchema: false }]);
      assert.equal(errors[0], "primary business failure");
      assert.match(errors.at(-1), /deferred/);
      assert.doesNotMatch(errors.join("|"), /SECRET/);
      await access(directory);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test("confirmed shutdown can drop schema; directory cleanup failure is not allowed to erase earlier failure", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pg-sdk-report-"));
  const errors = ["first"]; let dropped = false;
  try {
    const stopped = await cleanupSdkApplication({ startupAttempted: true, server: { async close() {} },
      database: { async close({ dropSchema }) { dropped = dropSchema; } }, directory: directory + "\0" }, errors);
    assert.equal(stopped, true); assert.equal(dropped, true);
    assert.deepEqual(errors, ["first", "temporary directory cleanup failed"]);
    const report = path.join(directory, "result.json");
    await publishSdkReport(report, { status: "PASS" });
    await publishSdkReport(report, { status: "RUNNING" });
    assert.equal(JSON.parse(await readFile(report)).status, "RUNNING");
    await publishSdkReport(report, { status: "FAIL", errors });
    assert.deepEqual(JSON.parse(await readFile(report)), { status: "FAIL", errors });
    assert.deepEqual(await readdir(directory), ["result.json"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("only OS-confirmed absence of the owned process group permits cleanup", () => {
  assert.equal(sdkProcessGroupAbsent(42, (target, signal) => {
    assert.equal(target, -42); assert.equal(signal, 0);
  }), false);
  assert.equal(sdkProcessGroupAbsent(42, () => { throw { code: "ESRCH" }; }), true);
  for (const code of ["EPERM", "EACCES", "ETIMEDOUT"]) {
    assert.throws(() => sdkProcessGroupAbsent(42, () => { throw { code }; }), /could not verify/);
  }
  assert.throws(() => sdkProcessGroupAbsent(0, () => {}), /invalid owned/);
});

test("SDK reports belong to the current invocation and do not retain stale PASS", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pg-sdk-attempt-"));
  try {
    const file = path.join(directory, "result.json");
    const first = await beginSdkReport(file, { driver: "postgres" });
    await first({ status: "PASS" });
    const previous = JSON.parse(await readFile(file));
    const second = await beginSdkReport(file, { driver: "postgres" });
    const running = JSON.parse(await readFile(file));
    assert.equal(running.status, "RUNNING");
    assert.notEqual(running.runId, previous.runId);
    assert.match(running.runId, /^[a-f0-9-]{36}$/);
    const errors = sdkFailureMessages(Object.assign(new Error("not public"), { code: "ERR_ASSERTION" }),
      "fixture failed", "application identity");
    assert.deepEqual(errors, ["fixture failed (stage: application identity; category: assertion)"]);
    await second({ status: "FAIL", errors });
    const failed = JSON.parse(await readFile(file));
    assert.deepEqual(failed, { driver: "postgres", status: "FAIL", errors, runId: running.runId });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
