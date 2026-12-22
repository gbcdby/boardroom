import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const modeKey = "BOARDROOM_TEST_PG_IDENTITY_BATCH";
export const files = Object.freeze([
  "tests/agent-alias-integrity.test.ts", "tests/agent-aliases.test.ts",
  "tests/decisions-concurrency.test.ts", "tests/decisions-database-storage-postgres.test.ts",
  "tests/decisions-event-binding.test.ts", "tests/decisions-initializer.test.ts",
  "tests/decisions-mcp.test.ts", "tests/decisions-owner-recovery.test.ts",
  "tests/decisions-purge-postgres.test.ts", "tests/decisions-repository-postgres.test.ts",
  "tests/decisions-service.test.ts", "tests/decisions-transaction.test.ts",
  "tests/identity-catalog.test.ts", "tests/identity/config-authority-v24.test.ts",
  "tests/identity/config-write-adapter.test.ts",
]);
export const expected = 57;
export const root = fileURLToPath(new URL("../../", import.meta.url));

export function requireDedicatedUrl(env = process.env) {
  assert.equal(env.AGENT_STUDIO_PG_CONNECTION_STRING, undefined, "application DSN forbidden in PG identity batch");
  assert.ok(!Object.keys(env).some(key => /^PG[A-Z]/.test(key)), "ambient libpq overrides forbidden");
  const value = env.AGENT_STUDIO_PG_TEST_URL;
  assert.ok(value, "dedicated PostgreSQL test DSN required");
  let url;
  try { url = new URL(value); } catch { assert.fail("invalid dedicated PostgreSQL test DSN"); }
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol)
    && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    && url.port && url.port !== "5432" && /^\/[A-Za-z0-9_-]+$/.test(url.pathname)
    && !url.search && !url.hash, "require a dedicated loopback PostgreSQL database and explicit private port");
  return value;
}

export function readBatchMode(env = process.env, argv = process.argv, canonicalize = realpathSync) {
  if (env[modeKey] === undefined) return undefined;
  assert.equal(env[modeKey], "1", "invalid PG identity batch mode");
  assert.equal(env.NODE_TEST_CONTEXT, "child-v8", "PG identity batch requires isolated Node test file");
  assert.ok(argv.length === 2 && isAbsolute(argv[1]), "PG identity batch requires exact test child argv");
  const name = relative(canonicalize(root), canonicalize(argv[1])).split(sep).join("/");
  assert.ok(files.includes(name), "test file is not owned by the PG identity batch");
  return requireDedicatedUrl(env);
}

export function assertBatchTap(status, output) {
  assert.equal(status, 0, "PG identity batch process failed");
  for (const [label, value] of Object.entries({ tests: expected, pass: expected, fail: 0, cancelled: 0, skipped: 0, todo: 0 })) {
    const rows = [...output.matchAll(new RegExp(`^# ${label} (\\d+)\\r?$`, "gm"))];
    assert.equal(rows.length, 1, `missing or duplicate TAP summary: ${label}`);
    assert.equal(Number(rows[0][1]), value, `unexpected TAP summary: ${label}`);
  }
}
