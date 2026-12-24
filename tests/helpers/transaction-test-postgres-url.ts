import assert from "node:assert/strict";
import { requireDedicatedUrl } from "../../scripts/ci/identity-pg-batch.mjs";

// A missing dedicated URL retains ordinary test skips, never the application
// DSN fallback. A supplied URL must pass the strict shared PG CI policy before
// registering any case that could allocate a schema/connection.
export function transactionTestPostgresUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.AGENT_STUDIO_PG_TEST_URL;
  if (value === undefined) return undefined;
  assert.ok(typeof value === "string" && value.length > 0 && value.length <= 2048 &&
    !/[\u0000-\u0020\u007f\s]/u.test(value), "invalid bounded dedicated PostgreSQL test URL");
  // Check raw syntax before URL normalization: trailing empty query/fragment,
  // dot-segments, encoded or extra path components and nonliteral hosts must
  // never be accepted as the exact private ASCII database name. Userinfo may
  // contain valid percent escapes, but only in the authority before one @.
  const raw = /^(?:postgres|postgresql):\/\/(?:(?:[A-Za-z0-9._~!$&'()*+,;=:-]|%[0-9A-Fa-f]{2})+@)?(?:127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})\/[A-Za-z0-9_-]+$/u.exec(value);
  assert.ok(raw && Number(raw[1]) <= 65535, "invalid literal dedicated PostgreSQL authority/path");
  return requireDedicatedUrl(env);
}
