import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "../src/server/db/pg-client.ts";
import { createDbDriver } from "../src/server/db/driver.ts";
import { migrations } from "../src/server/db/migrations/index.ts";
import { closeMemoryRuntime } from "../src/server/memory/runtime.ts";
import { assertMemoryRuntimeReader } from "./helpers/memory-runtime-reader-case.ts";
import { withCleanup } from "./helpers/memory-reader-observer.ts";

const url = process.env.AGENT_STUDIO_PG_TEST_URL;
if (url !== undefined) {
  const dsn = new URL(url);
  assert.match(dsn.protocol, /^postgres(?:ql)?:$/, "dedicated PostgreSQL test DSN required");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(dsn.hostname)
    && dsn.port && /^\/[A-Za-z0-9_-]+$/.test(dsn.pathname) && !dsn.search && !dsn.hash,
  "dedicated PostgreSQL test DSN must name a loopback database and port");
  assert.ok(!Object.keys(process.env).some(key => /^PG[A-Z]/.test(key)), "ambient libpq overrides forbidden");
}

test("postgres DbDriver 共用真实只读 reader，拒绝重复装配，关闭后不再暴露私有记忆", { skip: url === undefined, timeout: 10_000 }, async t => {
  assert.ok(url, "dedicated PostgreSQL test DSN required");
  const schema = `memory_runtime_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 10000, query_timeout: 12000 });
  const db = createDbDriver({ dbDriver: "postgres", pgConnectionString: url, pgSchema: schema });
  let ownedSchema = false;
  await withCleanup(async () => {
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    ownedSchema = true;
    await db.connect(); await db.migrate(migrations);
    assert.equal((await db.query("SELECT current_schema() AS schema"))[0]?.schema, schema);
    await assertMemoryRuntimeReader(t, db, { kind: "postgres", connectionString: url, schema },
      { kind: "postgres", connectionString: url, schema: `${schema}_different` });
  }, () => closeMemoryRuntime(db), () => db.close(),
  async () => { if (ownedSchema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); },
  () => admin.end());
});
