// Exact read-only service identity and cleanup, before and after each fixed root.
import assert from "node:assert/strict";
import { Client } from "pg";
import { writeFileSync } from "node:fs";
const [phase, output] = process.argv.slice(2);
assert.equal(process.argv.length, 4);
const job = process.env.GITHUB_JOB;
const lane = job === "postgres-memory-data" ? {
  entry: "memory-data", database: "boardroom_memory_pg", key: "MEMORY",
  phases: /^(?:repo|durable|domain|http)-(?:before|after)$/
} : job === "postgres-transaction-data" ? {
  entry: "transaction-data", database: "boardroom_transaction_pg", key: "TRANSACTION",
  phases: /^(?:after-commit|read-snapshot|work-event)-(?:before|after)$/
} : job === "postgres-decision-data" ? {
  entry: "decision-data", database: "boardroom_decision_pg", key: "DECISION",
  phases: /^(?:storage|purge|repository)-(?:before|after)$/
} : null;
assert.ok(lane);
const { entry, database, key, phases } = lane;
assert.match(phase, phases);
assert.equal(output, ".agent-output/linux-ci-isolation/" + entry + "/service/" + phase + ".json");
const url = "postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/" + database;
assert.equal(process.env.AGENT_STUDIO_PG_TEST_URL, url);
assert.equal(process.env.AGENT_STUDIO_PG_CONNECTION_STRING, undefined);
assert.ok(!Object.keys(process.env).some(key => /^PG[A-Z]/.test(key)));
const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 5000,
  options: "-c default_transaction_read_only=on" });
try {
  await client.connect();
  const { rows: [data] } = await client.query(`SELECT (pg_control_system()).system_identifier::text AS "systemIdentifier",
    pg_postmaster_start_time()::text AS "postmasterStartedAt", current_database() AS database, current_user AS "user",
    current_setting('server_version_num') AS version, current_setting('autovacuum') AS autovacuum,
    current_setting('fsync') AS fsync, current_setting('max_prepared_transactions') AS prepared_max,
    current_setting('transaction_read_only') AS readonly,
    (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()) AS "otherClients",
    (SELECT count(*)::int FROM pg_prepared_xacts) AS prepared,
    (SELECT array_agg(datname::text ORDER BY datname COLLATE "C") FROM pg_database) AS databases,
    (SELECT array_agg(nspname::text ORDER BY nspname COLLATE "C") FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema') AS schemas,
    (SELECT array_agg(rolname::text ORDER BY rolname COLLATE "C") FROM pg_roles WHERE rolname !~ '^pg_') AS roles,
    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public') AS "publicObjects"`);
  assert.deepEqual(data, { systemIdentifier: process.env["BOARDROOM_" + key + "_SERVICE_IDENTIFIER"],
    postmasterStartedAt: process.env["BOARDROOM_" + key + "_POSTMASTER_STARTED"], database, user: "boardroom",
    version: "160016", autovacuum: "off", fsync: "on", prepared_max: "8", readonly: "on",
    otherClients: 0, prepared: 0, databases: [database, "postgres", "template0", "template1"],
    schemas: ["public"], roles: ["boardroom"], publicObjects: 0 });
  await client.end();
  writeFileSync(output, JSON.stringify({ phase, status: "PASS", ...data }) + "\n", { flag: "wx", mode: 0o600 });
} catch (error) {
  await client.end().catch(() => {});
  // The fixed receipt contains no arbitrary error body/query/credentials.
  console.error("Fixed data service readback failed");
  process.exitCode = 1;
}
