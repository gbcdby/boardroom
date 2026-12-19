import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { closeBrowserTestDatabase, openBrowserTestDatabase } from "../pg-browser-test-database.mjs";

const dedicated = process.env.AGENT_STUDIO_PG_TEST_URL;
assert.ok(dedicated, "此验收要求专用 AGENT_STUDIO_PG_TEST_URL");

for (const uncertain of [false, true]) {
  test(uncertain ? "应用退出失败仍断开管理员，保留原错误和待清理 schema" : "待其他清理报错时，只要应用客户端已退出，仍真实回收 schema 并断开管理员", async () => {
    const source = new URL(dedicated);
    const appName = `fixture_admin_${randomUUID().replaceAll("-", "")}`;
    source.searchParams.set("application_name", appName);
    const observer = new Client({ connectionString: dedicated, connectionTimeoutMillis: 5000 });
    await observer.connect();
    let database, schema;
    try {
      database = await openBrowserTestDatabase({ AGENT_STUDIO_PG_TEST_URL: source.href });
      schema = new URL(database.config.pgConnectionString).searchParams.get("options")?.split("=")[1];
      assert.match(schema ?? "", /^browser_[0-9a-f]{32}$/);
      const adminCount = async () => (await observer.query("select count(*)::int n from pg_stat_activity where application_name=$1", [appName])).rows[0].n;
      assert.equal(await adminCount(), 1);
      if (uncertain) {
        const first = new Error("original client close failure");
        await assert.rejects(closeBrowserTestDatabase(database, async () => { throw first; }), err =>
          err.cause === first && /schema cleanup deferred/.test(err.message));
      } else {
        // A proxy-level error is independent from whether the app clients closed.
        const failures = [new Error("original proxy cleanup failure")];
        const receipt = await closeBrowserTestDatabase(database, async () => {});
        assert.deepEqual(receipt, { schema: "removed" });
        assert.equal(failures[0].message, "original proxy cleanup failure");
      }
      assert.equal((await observer.query("select count(*)::int n from pg_namespace where nspname=$1", [schema])).rows[0].n, uncertain ? 1 : 0);
      const limit = Date.now() + 3000;
      while (await adminCount() !== 0 && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(await adminCount(), 0);
    } finally {
      try {
        await database?.close();
        if (schema && /^browser_[0-9a-f]{32}$/.test(schema)) await observer.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally { await observer.end(); }
    }
  });
}
