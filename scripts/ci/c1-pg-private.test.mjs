import test from 'node:test';
import assert from 'node:assert/strict';
import { root } from './identity-pg-batch.mjs';
import { join } from 'node:path';
import { c1PrivatePostgresUrl as read, c1PrivateFiles, c1FixturePostgresUrl } from './c1-pg-private.mjs';

const key = 'BOARDROOM_TEST_PG_C1_PRIVATE';
const good = 'postgresql://boardroom:test@127.0.0.1:55432/boardroom_c1';
const env = (overrides = {}) => ({ [key]: '1', NODE_TEST_CONTEXT: 'child-v8', AGENT_STUDIO_PG_TEST_URL: good, ...overrides });
const c1PrivatePostgresUrl = (kind, env, platform, file = c1PrivateFiles[0]) =>
  read(kind, env, platform, ['node', join(root,file)], x => x);
test('ordinary lane leaves historical SQLite and service-backed PostgreSQL unchanged', () => {
  assert.equal(c1PrivatePostgresUrl('sqlite', {}, 'linux'), undefined);
  assert.equal(c1PrivatePostgresUrl('postgres', { AGENT_STUDIO_PG_TEST_URL: 'postgres://boardroom:ci@127.0.0.1:5432/boardroom_ci' }, 'linux'), undefined);
});
test('private C1 admits only its explicit Linux PG route and dedicated URL', () => {
  assert.equal(c1PrivatePostgresUrl('postgres', env(), 'linux'), good);
  assert.throws(() => c1PrivatePostgresUrl('sqlite', env(), 'linux'));
  assert.throws(() => c1PrivatePostgresUrl('postgres', env(), 'darwin'));
  assert.throws(() => c1PrivatePostgresUrl('postgres', env({[key]:'0'}), 'linux'));
});
for (const [name, values] of Object.entries({
  'missing URL': { AGENT_STUDIO_PG_TEST_URL: undefined },
  'app-only': { AGENT_STUDIO_PG_TEST_URL: undefined, AGENT_STUDIO_PG_CONNECTION_STRING: good },
  'app override': { AGENT_STUDIO_PG_CONNECTION_STRING: good },
  'wrong protocol': { AGENT_STUDIO_PG_TEST_URL: 'http://127.0.0.1:55432/db' },
  'remote host': { AGENT_STUDIO_PG_TEST_URL: 'postgres://example.invalid:55432/db' },
  'default port': { AGENT_STUDIO_PG_TEST_URL: 'postgres://127.0.0.1:5432/db' },
  'missing port': { AGENT_STUDIO_PG_TEST_URL: 'postgres://127.0.0.1/db' },
  'missing database': { AGENT_STUDIO_PG_TEST_URL: 'postgres://127.0.0.1:55432/' },
  'production database name': { AGENT_STUDIO_PG_TEST_URL: good.replace('/boardroom_c1','/production') },
  'postgres admin database': { AGENT_STUDIO_PG_TEST_URL: good.replace('/boardroom_c1','/postgres') },
  'multi database path': { AGENT_STUDIO_PG_TEST_URL: 'postgres://127.0.0.1:55432/a/b' },
  'query option': { AGENT_STUDIO_PG_TEST_URL: good+'?host=example.invalid' },
  'hash option': { AGENT_STUDIO_PG_TEST_URL: good+'#fragment' },
  'ambient PGHOST': { PGHOST: '127.0.0.1' },
  'ambient PGSERVICE': { PGSERVICE: 'fixture' },
  'ambient PGOPTIONS': { PGOPTIONS: '-c search_path=public' }
})) test('private C1 rejects '+name, () => assert.throws(() => c1PrivatePostgresUrl('postgres', env(values), 'linux')));

test('private C1 file/child restriction rejects broader ordinary tests', () => {
  for (const file of c1PrivateFiles) assert.equal(c1PrivatePostgresUrl('postgres',env(),'linux',file),good);
  assert.throws(() => c1PrivatePostgresUrl('postgres',env(),'linux','tests/maintenance-enter.test.ts'));
  assert.throws(() => c1PrivatePostgresUrl('postgres',env({NODE_TEST_CONTEXT:undefined}),'linux'));
});

test('fixture allocation must keep the captured private URL and never fall back', () => {
  const allocate = (captured, values) => c1FixturePostgresUrl('postgres',captured,values,'linux',
    ['node',join(root,c1PrivateFiles[0])], x => x);
  assert.equal(allocate(good, env()), good);
  assert.throws(() => allocate(undefined, env()));
  assert.throws(() => allocate(good, env({AGENT_STUDIO_PG_TEST_URL:good.replace('55432','55433')})));
  assert.throws(() => allocate(good, env({AGENT_STUDIO_PG_TEST_URL:undefined})));
  assert.throws(() => allocate(good, {}));
  const ordinary = 'postgres://boardroom:ci@127.0.0.1:5432/boardroom_ci';
  assert.equal(allocate(undefined, {AGENT_STUDIO_PG_TEST_URL:ordinary}),ordinary);
});
