import assert from "node:assert/strict";
import { registerMemoryCases as registerService } from "./helpers/memory-service-cases.ts";
import { registerMemoryCases as registerSummary } from "./helpers/memory-summary-cases.ts";
import { registerMemoryCases as registerTriggers } from "./helpers/memory-triggers-cases.ts";

const url = process.env.AGENT_STUDIO_PG_TEST_URL;
if (url !== undefined) {
  const dsn = new URL(url);
  assert.match(dsn.protocol, /^postgres(?:ql)?:$/, "dedicated PostgreSQL test DSN required");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(dsn.hostname)
    && dsn.port && /^\/[A-Za-z0-9_-]+$/.test(dsn.pathname) && !dsn.search && !dsn.hash,
  "dedicated PostgreSQL test DSN must name a loopback database and port");
  assert.ok(!Object.keys(process.env).some(key => /^PG[A-Z]/.test(key)), "ambient libpq overrides forbidden");
}
for (const register of [registerService, registerSummary, registerTriggers]) register("postgres", url);
