// Child-only readback of the one already verified GitHub job service.
import assert from 'node:assert/strict';
import { Client } from 'pg';
import { writeFileSync } from 'node:fs';
const [phase, output] = process.argv.slice(2);
assert.equal(process.argv.length, 4);
assert.ok(['before', 'after'].includes(phase));
assert.match(output, /^\.agent-output\/linux-ci-isolation\/c1-private-(commit|cleanup|prefix)\/c1\/(?:before|after)\.json$/);
assert.ok(output.endsWith('/' + phase + '.json'));
const url = 'postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_c1';
assert.equal(process.env.AGENT_STUDIO_PG_TEST_URL, url);
assert.equal(process.env.AGENT_STUDIO_PG_CONNECTION_STRING, undefined);
assert.ok(!Object.keys(process.env).some(key => /^PG[A-Z]/.test(key)));
assert.match(process.env.BOARDROOM_C1_SERVICE_IDENTIFIER ?? '', /^[0-9]{1,24}$/);
assert.ok(process.env.BOARDROOM_C1_POSTMASTER_STARTED);
const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 5000, options: '-c default_transaction_read_only=on' });
try {
  await client.connect();
  const { rows: [row] } = await client.query(`SELECT (pg_control_system()).system_identifier::text AS "systemIdentifier",
    pg_postmaster_start_time()::text AS "postmasterStartedAt", current_database() AS database, current_user AS "user",
    (SELECT count(*)::int FROM pg_stat_activity WHERE datname IS NOT NULL AND pid <> pg_backend_pid()) AS "otherClients",
    (SELECT count(*)::int FROM pg_prepared_xacts) AS prepared,
    (SELECT array_agg(datname::text ORDER BY datname COLLATE "C") FROM pg_database) AS databases,
    current_setting('server_version_num') AS version, current_setting('autovacuum') AS autovacuum,
    current_setting('fsync') AS fsync, current_setting('max_prepared_transactions') AS prepared_max,
    current_setting('transaction_read_only') AS readonly`);
  const { version, autovacuum, fsync, prepared_max, readonly, ...identity } = row;
  assert.deepEqual({ version, autovacuum, fsync, prepared_max, readonly }, { version: '160016', autovacuum: 'off', fsync: 'on', prepared_max: '8', readonly: 'on' });
  const expected = { systemIdentifier: process.env.BOARDROOM_C1_SERVICE_IDENTIFIER,
    postmasterStartedAt: process.env.BOARDROOM_C1_POSTMASTER_STARTED, database: 'boardroom_c1', user: 'boardroom',
    otherClients: 0, prepared: 0, databases: ['boardroom_c1', 'postgres', 'template0', 'template1'] };
  assert.deepEqual(identity, expected);
  await client.end();
  writeFileSync(output, JSON.stringify({ phase, status: 'PASS', ...identity }) + '\n', { flag: 'wx', mode: 0o600 });
} catch (error) {
  await client.end().catch(() => {});
  throw error;
}
