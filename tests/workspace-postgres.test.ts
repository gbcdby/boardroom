import assert from "node:assert/strict";
import { registerWorkspaceCases as registerApi } from "./helpers/workspace-api-cases.ts";
import { registerWorkspaceCases as registerMapping } from "./helpers/workspace-mapping-cases.ts";
import { registerWorkspaceCases as registerPathSemantics } from "./helpers/workspace-path-semantics-cases.ts";
import { registerWorkspaceCases as registerService } from "./helpers/workspace-service-cases.ts";

const url = process.env.AGENT_STUDIO_PG_TEST_URL;
if (url !== undefined) {
  const dsn = new URL(url);
  assert.match(dsn.protocol, /^postgres(?:ql)?:$/, "dedicated PostgreSQL test DSN required");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(dsn.hostname)
    && dsn.port && /^\/[A-Za-z0-9_-]+$/.test(dsn.pathname) && !dsn.search && !dsn.hash,
  "dedicated PostgreSQL test DSN must name a loopback database and port");
  assert.ok(!Object.keys(process.env).some(key => /^PG[A-Z]/.test(key)), "ambient libpq overrides forbidden");
}
for (const register of [registerApi, registerMapping, registerPathSemantics, registerService]) {
  register("postgres", url === undefined, url);
}
