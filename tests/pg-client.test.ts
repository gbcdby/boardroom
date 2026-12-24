import assert from "node:assert/strict";
import test from "node:test";
import { createRequire, registerHooks } from "node:module";
import { Socket } from "node:net";

// Scope: module import only. Never connect, instantiate Pool/Client, use a DSN,
// load native pg or an old database engine. The resolver rejects even an
// attempted optional native getter, rather than relying on package absence.
test("production PostgreSQL modules import the locked pure-JS client and reject forced native before package load", async (t) => {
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
  const originalConnect = Socket.prototype.connect;
  let connectionAttempts = 0;
  Socket.prototype.connect = function () {
    connectionAttempts++;
    throw new Error("unexpected connection from import-only test");
  };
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
    t.diagnostic("PostgresDriver: zero forbidden imports/connections");
    const maintenance = await import("../src/server/storage/maintenance/postgres.ts");
    assert.equal(typeof maintenance.createPostgresMaintenanceAdapter, "function");
    assert.deepEqual(attempts, []);
    t.diagnostic("maintenance adapter: zero forbidden imports/connections");
    const sourceClient = await import("../src/server/storage/source-client.ts");
    assert.equal(typeof sourceClient.registerStorageSourceClient, "function");
    assert.deepEqual(attempts, []);
    t.diagnostic("source client: zero forbidden imports/connections");
    // The worker module installs message/disconnect handlers at evaluation.
    // Do not send any IPC or invoke its exported historical entry. Remove
    // precisely the newly registered handlers in this isolated test child.
    const eventNames = ["message", "disconnect"] as const;
    const prior = eventNames.map(event => process.rawListeners(event));
    try {
      const reader = await import("../src/server/memory/injection-reader-child.ts");
      assert.equal(typeof reader.openReadonlyMemorySqlite, "function");
      for (const [i, event] of eventNames.entries()) {
        assert.equal(process.rawListeners(event).filter(listener => !prior[i]!.includes(listener)).length, 1);
      }
      assert.deepEqual(attempts, []);
      t.diagnostic("memory reader child import only: zero forbidden imports/connections");
    } finally {
      for (const [i, event] of eventNames.entries()) {
        for (const listener of process.rawListeners(event)) {
          if (!prior[i]!.includes(listener)) process.removeListener(event, listener as (...args: unknown[]) => void);
        }
        assert.deepEqual(process.rawListeners(event), prior[i]);
      }
    }
    assert.equal(connectionAttempts, 0);
  } finally {
    Socket.prototype.connect = originalConnect;
    hooks.deregister();
    if (saved === undefined) delete process.env.NODE_PG_FORCE_NATIVE;
    else process.env.NODE_PG_FORCE_NATIVE = saved;
  }
});
