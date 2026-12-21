import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { h04Roles, openCatalogGuardTestCluster } from "./fixtures/postgres-catalog-guard-cluster.ts";

const title = "WL10/WL11 PostgreSQL: exact sidecar audit closure, rejected replication, recovery and scoped purge";
const execute = promisify(execFile);
const tools = process.env.AGENT_STUDIO_PG_RESTART_BIN;
const evidence = ".agent-output/maintenance-pg-restart";

function verifyTap(tap: string) {
  const lines = tap.split(/\r?\n/);
  assert.equal(lines[0], "TAP version 13");
  assert.deepEqual(lines.filter(line => /^(?:not )?ok \d+ - /.test(line)), ["ok 1 - " + title]);
  assert.deepEqual(lines.filter(line => /^\d+\.\.\d+/.test(line)), ["1..1"]);
  for (const [key, count] of Object.entries({ tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 })) {
    assert.deepEqual(lines.filter(line => line.startsWith("# " + key + " ")), [`# ${key} ${count}`]);
  }
}

test("owned private PG16.15 runs exactly WL10/WL11 and shuts down", async () => {
  assert.ok(tools, "require staged private PostgreSQL binaries, not the shared service");
  assert.equal(process.env.AGENT_STUDIO_PG_TEST_URL, undefined);
  assert.equal(process.env.AGENT_STUDIO_PG_CONNECTION_STRING, undefined);
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  let cluster: Awaited<ReturnType<typeof openCatalogGuardTestCluster>> | undefined;
  let dsn: string | undefined;
  let stdout = "", stderr = "", phase = "cluster_start";
  let firstFailure: string | undefined, cleanupFailure = false, cleaned = false;
  try {
    cluster = await openCatalogGuardTestCluster(tools, "wl10-wl11");
    phase = "create_fixture_database";
    const admin = await cluster.connect();
    try {
      await admin.query("CREATE DATABASE boardroom_wl TEMPLATE template0");
    } finally { await admin.end(); }
    dsn = cluster.connectionString("boardroom_wl");
    const ready = await cluster.connect("boardroom_wl", h04Roles.administrator);
    try {
      const { rows } = await ready.query("SELECT current_database() AS database");
      assert.equal(rows[0]?.database, "boardroom_wl");
    } finally { await ready.end(); }

    phase = "exact_wl10_wl11_child";
    // Preserve only the staged tool path and private HOME/TMPDIR. No ambient
    // libpq settings, inherited runner reporters, application DSN or secrets.
    const env = {
      PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR!, LANG: "C.UTF-8",
      AGENT_STUDIO_PG_TEST_URL: dsn, BOARDROOM_TEST_WL10_WL11_PG: "1",
    };
    const child = execute(process.execPath, [
      "--test", "--test-isolation=none", "--test-reporter=tap", "--test-concurrency=1",
      "--test-name-pattern=^" + title + "$", "tests/work-event-migration-postgres.test.ts",
    ], { env, timeout: 210_000, killSignal: "SIGKILL", maxBuffer: 512_000 });
    // execFile normally settles at close; wait explicitly on timeout/overflow too.
    const closed = new Promise<void>(resolve => child.child.once("close", () => resolve()));
    try {
      ({ stdout, stderr } = await child);
    } catch (error) {
      const captured = error as { stdout?: unknown; stderr?: unknown };
      if (typeof captured.stdout === "string") stdout = captured.stdout;
      if (typeof captured.stderr === "string") stderr = captured.stderr;
      throw error;
    } finally { await closed; }
    phase = "verify_named_tap";
    verifyTap(stdout);
  } catch {
    firstFailure = phase;
  } finally {
    if (cluster) {
      try { await cluster.close(); cleaned = true; }
      catch { cleanupFailure = true; }
    }
    const redact = (text: string) => dsn ? text.replaceAll(dsn, "[private fixture DSN]") : text;
    await writeFile(join(evidence, "wl10-wl11.tap"), redact(stdout), { mode: 0o600 });
    await writeFile(join(evidence, "wl10-wl11.stderr"), redact(stderr), { mode: 0o600 });
    await writeFile(join(evidence, "wl10-wl11.json"), JSON.stringify({
      status: !firstFailure && cleaned ? "PASS" : "FAIL", firstFailure, cleaned, cleanupFailure,
      candidate: process.env.GITHUB_SHA, tests: !firstFailure ? 1 : null,
    }) + "\n", { mode: 0o600 });
  }
  assert.ok(!firstFailure && cleaned, `owned WL10/WL11 failed: ${firstFailure ?? "cluster_cleanup"}`);
});
