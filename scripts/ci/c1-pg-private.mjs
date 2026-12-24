import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { root, requireDedicatedUrl } from './identity-pg-batch.mjs';

// Opt-in private C1 verification; ordinary full-suite still uses the original
// service-backed PostgreSQL URL (including port 5432), and historical SQLite.
export const c1PrivateFiles = Object.freeze([
  'tests/00-maintenance-capture-failures-pg-commit.test.ts',
  'tests/00-maintenance-capture-failures-pg-cleanup.test.ts',
  'tests/00-maintenance-capture-failures-pg-prefix.test.ts',
]);

export function c1PrivatePostgresUrl(kind, env = process.env, platform = process.platform,
  argv = process.argv, canonicalize = realpathSync) {
  if (env.BOARDROOM_TEST_PG_C1_PRIVATE === undefined) return undefined;
  assert.equal(env.BOARDROOM_TEST_PG_C1_PRIVATE, '1', 'invalid private C1 mode');
  assert.equal(kind, 'postgres', 'private C1 mode forbids SQLite');
  assert.equal(platform, 'linux', 'private C1 mode requires native Linux');
  assert.equal(env.NODE_TEST_CONTEXT, 'child-v8', 'private C1 requires isolated node:test child');
  assert.ok(argv.length === 2 && isAbsolute(argv[1]), 'private C1 requires exact test child argv');
  const name = relative(canonicalize(root), canonicalize(argv[1])).split(sep).join('/');
  assert.ok(c1PrivateFiles.includes(name), 'test file is not owned by private C1');
  const value = requireDedicatedUrl(env);
  assert.equal(new URL(value).pathname, "/boardroom_c1", "private C1 requires its dedicated database name");
  return value;
}

// Require the registration-time URL to survive unchanged to allocation.
export function c1FixturePostgresUrl(kind, captured, env = process.env, platform = process.platform,
  argv = process.argv, canonicalize = realpathSync) {
  const current = c1PrivatePostgresUrl(kind, env, platform, argv, canonicalize);
  assert.equal(captured, current, 'private C1 DSN missing or changed before allocation');
  return current ?? env.AGENT_STUDIO_PG_TEST_URL;
}
