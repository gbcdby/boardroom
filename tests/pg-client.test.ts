import assert from "node:assert/strict";
import test from "node:test";
import { createRequire, registerHooks } from "node:module";

// Scope: module import only. Never connect, instantiate Pool/Client, use a DSN,
// load native pg or an old database engine. The resolver rejects even an
// attempted optional native getter, rather than relying on package absence.
test("ordinary PostgreSQL driver imports the locked pure-JS client and rejects forced native before package load", async () => {
  const attempts: string[] = [];
  let forceProbe = false;
  let pgRequests = 0;
  function guard(value: string, parentURL = "") {
    const normalized = value.replaceAll("\\", "/");
    if (/(?:^|[/])(?:node:|@)?(?:pg-native|better-sqlite3|sqlite3?|sqlite\.ts|sqlcipher|libsql)(?:[/]|$|[?#])/i.test(normalized) ||
        /[/]pg[/]lib[/]native(?:[/]|$|[?#])/i.test(normalized) ||
        /\.node(?:$|[?#])/i.test(normalized) ||
        normalized === "./native" && /[/]pg[/]lib[/]index\.js$/.test(parentURL)) {
      attempts.push("forbidden-native-or-engine");
      throw new Error("forbidden native or old database module");
    }
    if (forceProbe && value === "pg") {
      pgRequests++;
      throw new Error("forced native import reached package");
    }
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      guard(specifier, context.parentURL);
      const resolved = nextResolve(specifier, context);
      guard(resolved.url, context.parentURL);
      return resolved;
    },
  });
  const saved = process.env.NODE_PG_FORCE_NATIVE;
  try {
    // Force a distinct ESM evaluation for each environment probe; neither
    // explicit truthy value may resolve even the public package entry.
    forceProbe = true;
    for (const value of ["1", "0"]) {
      process.env.NODE_PG_FORCE_NATIVE = value;
      await assert.rejects(import(new URL("../src/server/db/pg-client.ts?force=" + value, import.meta.url).href),
        { message: "native PostgreSQL client is not supported" });
    }
    assert.equal(pgRequests, 0);
    forceProbe = false;
    delete process.env.NODE_PG_FORCE_NATIVE;
    const { PostgresDriver } = await import("../src/server/db/drivers/postgres.ts");
    assert.equal(typeof PostgresDriver, "function");
    const adapter = await import("../src/server/db/pg-client.ts");
    const locked = createRequire(import.meta.url)("pg") as typeof import("pg");
    assert.equal(adapter.Client, locked.Client);
    assert.equal(adapter.Pool, locked.Pool);
    assert.deepEqual(attempts, []);
  } finally {
    hooks.deregister();
    if (saved === undefined) delete process.env.NODE_PG_FORCE_NATIVE;
    else process.env.NODE_PG_FORCE_NATIVE = saved;
  }
});
