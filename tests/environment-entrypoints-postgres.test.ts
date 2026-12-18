import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync, fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createDbDriver } from "../src/server/db/driver.ts";
import { migrations } from "../src/server/db/migrations/index.ts";
import { createRepositories } from "../src/server/db/repositories.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JoinResult } from "../src/server/mcp/core.ts";
import { createMemoryReaderObservation, withCleanup } from "./helpers/memory-reader-observer.ts";
import { Client as PgClient } from "pg";

import { root, stdioEntry, cleanEnv, closeHttpFixture, expectedMemory, assertStoredMemory } from "./helpers/entrypoint-observations.ts";

test("S4-AC01: stdio 显式缺失配置在 connect/migrate/建目录前失败", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "boardroom-entry-"));
  try {
    const trace = path.join(dir, "trace.mjs");
    await writeFile(trace, `import { writeSync } from 'node:fs';
import { SqliteDriver } from ${JSON.stringify(pathToFileURL(path.join(root, "src/server/db/drivers/sqlite.ts")).href)};
for (const method of ['connect', 'migrate']) {
  const original = SqliteDriver.prototype[method];
  SqliteDriver.prototype[method] = function(...args) { writeSync(3, method + '\\n'); return original.apply(this, args); };
}`);
    const before = await readdir(dir);
    const result = spawnSync(process.execPath, ["--import", trace, stdioEntry], {
      cwd: dir, env: cleanEnv({ BOARDROOM_HOME: path.join(dir, "home"), AGENT_STUDIO_CONFIG: path.join(dir, "missing.json") }),
      input: "", encoding: "utf8", timeout: 15_000, stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    assert.equal(result.error, undefined);
    assert.deepEqual({ code: result.status, stdout: result.stdout, calls: result.output[3], files: await readdir(dir) },
      { code: 1, stdout: "", calls: "", files: before });
    assert.match(result.stderr, /config_invalid/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("REQ-001: 真实 PG 连接失败不泄漏 query 凭据，HTTP 对照与 stdio 协议保持安全", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "boardroom-pg-diagnostic-"));
  try {
    const canary = "REVIEW_SYNTHETIC_QUERY_PASSWORD_132";
    const config = path.join(dir, "config.json");
    await writeFile(config, JSON.stringify({ dbDriver: "postgres", pgConnectionString: `postgres://tester@127.0.0.1:1/no_database?password=${canary}` }));
    const trace = path.join(dir, "trace.mjs");
    await writeFile(trace, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { SqliteDriver } from ${JSON.stringify(pathToFileURL(path.join(root, "src/server/db/drivers/sqlite.ts")).href)};
import { PostgresDriver } from ${JSON.stringify(pathToFileURL(path.join(root, "src/server/db/drivers/postgres.ts")).href)};
for (const [kind, Driver] of [['sqlite', SqliteDriver], ['postgres', PostgresDriver]]) for (const method of ['connect', 'migrate']) {
  const original = Driver.prototype[method];
  Driver.prototype[method] = function(...args) { fs.writeSync(3, kind + '.' + method + '\\n'); return original.apply(this, args); };
}
const mkdir = fs.mkdirSync; fs.mkdirSync = (...args) => { fs.writeSync(3, 'mkdir\\n'); return mkdir(...args); }; syncBuiltinESMExports();`);
    const before = await readdir(dir);
    for (const entry of [path.join(root, "src/server/index.ts"), stdioEntry]) {
      const result = spawnSync(process.execPath, ["--import", trace, entry], { cwd: dir,
        env: cleanEnv({ BOARDROOM_HOME: path.join(dir, "home"), AGENT_STUDIO_CONFIG: config, AGENT_STUDIO_LOG_LEVEL: "error" }),
        input: "", encoding: "utf8", timeout: 8000, stdio: ["pipe", "pipe", "pipe", "pipe"] });
      const diagnostic = result.stdout + result.stderr;
      t.diagnostic(JSON.stringify({ entry: entry === stdioEntry ? "stdio" : "http", exitCode: result.status,
        calls: result.output[3], canaryPresent: diagnostic.includes(canary), filesUnchanged: JSON.stringify(await readdir(dir)) === JSON.stringify(before) }));
      assert.equal(result.error, undefined); assert.equal(result.status, 1);
      assert.equal(result.output[3], "postgres.connect\n");
      assert.deepEqual(await readdir(dir), before);
      assert.equal(diagnostic.includes(canary), false);
      assert.equal(diagnostic.includes("postgres://"), false);
      if (entry === stdioEntry) {
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /stdio_startup_failed/);
        assert.match(result.stderr, /恢复方式/);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("REQ-001: stdio 不转发任意底层 Error 或非 Error 原文", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "boardroom-opaque-diagnostic-"));
  try {
    const canary = "SYNTHETIC_UNSTRUCTURED_DRIVER_DETAIL_132";
    const preload = path.join(dir, "failure.mjs");
    for (const expression of [`new Error(${JSON.stringify(canary)})`, JSON.stringify(canary)]) {
      await writeFile(preload, `import { PostgresDriver } from ${JSON.stringify(pathToFileURL(path.join(root, "src/server/db/drivers/postgres.ts")).href)};
PostgresDriver.prototype.connect = async function() { throw ${expression}; };`);
      const before = await readdir(dir);
      const result = spawnSync(process.execPath, ["--import", preload, stdioEntry], { cwd: dir,
        env: cleanEnv({ BOARDROOM_HOME: path.join(dir, "home"), AGENT_STUDIO_DB_DRIVER: "postgres",
          AGENT_STUDIO_PG_CONNECTION_STRING: "postgres://tester@127.0.0.1:1/no_database" }),
        input: "", encoding: "utf8", timeout: 8000 });
      assert.equal(result.error, undefined); assert.equal(result.status, 1); assert.equal(result.stdout, "");
      assert.equal(result.stderr.includes(canary), false); assert.match(result.stderr, /stdio_startup_failed/);
      assert.deepEqual(await readdir(dir), before);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("S4-AC01: HTTP/stdio 配置错误矩阵在连接和 mkdir 前失败，诊断不泄露配置原文", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "boardroom-strict-errors-"));
  try {
    const trace = path.join(dir, "trace.mjs");
    await writeFile(trace, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { SqliteDriver } from ${JSON.stringify(pathToFileURL(path.join(root, "src/server/db/drivers/sqlite.ts")).href)};
import { PostgresDriver } from ${JSON.stringify(pathToFileURL(path.join(root, "src/server/db/drivers/postgres.ts")).href)};
for (const Driver of [SqliteDriver,PostgresDriver]) for (const method of ['connect','migrate']) {
  const original = Driver.prototype[method];
  Driver.prototype[method] = function(...args) { fs.writeSync(3, method+'\\n'); return original.apply(this,args); };
}
const mkdir = fs.mkdirSync; fs.mkdirSync = (...args) => { fs.writeSync(3,'mkdir\\n'); return mkdir(...args); }; syncBuiltinESMExports();`);
    const secret = "do-not-print-config-secret";
    const broken = path.join(dir, "broken.json"); await writeFile(broken, `{"pgConnectionString":"${secret}"`);
    const pg = path.join(dir, "pg.json"); await writeFile(pg, JSON.stringify({ dbDriver: "postgres", extra: secret }));
    const v2 = path.join(dir, "v2.json"); await writeFile(v2, JSON.stringify({ layoutVersion: 2, storageId: "unactivated", pgConnectionString: "postgres://tester@127.0.0.1:1/not_opened" }));
    const cases = [
      { AGENT_STUDIO_CONFIG: path.join(dir, "missing.json") },
      { AGENT_STUDIO_CONFIG: broken }, { AGENT_STUDIO_CONFIG: pg },
      { BOARDROOM_HOME: "relative-home" }, { AGENT_STUDIO_CONFIG: v2 },
    ];
    const before = await readdir(dir);
    for (const entry of [stdioEntry, path.join(root, "src/server/index.ts")]) for (const overrides of cases) {
      const result = spawnSync(process.execPath, ["--import", trace, entry], { cwd: dir,
        env: cleanEnv({ BOARDROOM_HOME: path.join(dir, "home"), ...overrides }), input: "", encoding: "utf8", timeout: 8000,
        stdio: ["pipe", "pipe", "pipe", "pipe"] });
      assert.equal(result.error, undefined); assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, ""); assert.equal(result.output[3], "");
      assert.match(result.stderr, /config_invalid|legacy_migration_required/);
      assert.equal(result.stderr.includes(secret), false);
      assert.deepEqual(await readdir(dir), before);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("无驱动配置或 PG 连接串时 HTTP/stdio 拒绝启动且不创建目录", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "boardroom-no-default-dsn-"));
  try {
    for (const entry of [path.join(root, "src/server/index.ts"), stdioEntry]) {
      const result = spawnSync(process.execPath, [entry], {
        cwd: dir, env: cleanEnv({ BOARDROOM_HOME: path.join(dir, "home") }),
        input: "", encoding: "utf8", timeout: 8000,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /AGENT_STUDIO_PG_CONNECTION_STRING/);
      assert.doesNotMatch(result.stdout, /mcp_stdio_connected|server_started/);
      assert.deepEqual(await readdir(dir), []);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("PG 端到端检查不会使用应用连接串作为测试连接串", { timeout: 25_000 }, () => {
  for (const required of ["0", "1"]) {
    const env = cleanEnv({ AGENT_STUDIO_PG_CONNECTION_STRING: "postgres://canary@127.0.0.1:1/not_a_test_db",
      BOARDROOM_REQUIRE_PG_TESTS: required });
    delete env["NODE_TEST_CONTEXT"];
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap",
      "--test-name-pattern=PostgreSQL: HTTP/stdio", import.meta.filename], {
      env, encoding: "utf8", timeout: 10_000,
    });
    const output = result.stdout + result.stderr;
    assert.equal(result.error, undefined);
    assert.equal(result.status, required === "1" ? 1 : 0, output);
    if (required === "1") assert.match(output, /必须配置专用 AGENT_STUDIO_PG_TEST_URL/);
    else assert.match(output, /# SKIP .*AGENT_STUDIO_PG_TEST_URL/);
    assert.doesNotMatch(output, /ECONNREFUSED|not_a_test_db/);
  }
});

const pgUrl = process.env["AGENT_STUDIO_PG_TEST_URL"]?.trim();
const requirePg = process.env["BOARDROOM_REQUIRE_PG_TESTS"] === "1";
test("S4-AC01 PostgreSQL: HTTP/stdio 跨 cwd 共用默认 PG 源与记忆，绝不创建 SQLite", {
  skip: pgUrl || requirePg ? false : "未配置专用 AGENT_STUDIO_PG_TEST_URL，不借用应用数据库", timeout: 30_000,
}, async t => {
  assert.ok(pgUrl, "必须配置专用 AGENT_STUDIO_PG_TEST_URL");
  const dir = await mkdtemp(path.join(tmpdir(), "boardroom-pg-entry-"));
  const schema = `env_${randomUUID().replaceAll("-", "")}`;
  const admin = new PgClient({ connectionString: pgUrl }); await admin.connect();
  const url = new URL(pgUrl); url.searchParams.set("options", `-c search_path=${schema}`);
  const db = createDbDriver({ dbDriver: "postgres", pgConnectionString: url.href });
  let stopHttp: (() => Promise<void>) | undefined;
  await withCleanup(async () => {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await db.connect(); await db.migrate(migrations);
    const repos = createRepositories(db);
    const fixtures: { projectId: string; groupId: string }[] = [];
    for (let i = 0; i < 2; i++) {
      const project = await repos.projects.create({ name: `PG-${i}` });
      const group = await repos.groups.create({ projectId: project.id, name: "PG group" });
      fixtures.push({ projectId: project.id, groupId: group.id });
    }
    const httpCwd = path.join(dir, "http"); const stdioCwd = path.join(dir, "stdio"); await mkdir(httpCwd); await mkdir(stdioCwd);
    const config = path.join(dir, "pg.json");
    await writeFile(config, JSON.stringify({ dataDir: path.join(dir, "management"), pgConnectionString: url.href }));
    const env = cleanEnv({ BOARDROOM_HOME: path.join(dir, "home"), AGENT_STUDIO_CONFIG: config, AGENT_STUDIO_LOG_LEVEL: "error" });
    const expectedDatabase = { kind: "postgres" as const, connectionString: url.href };
    const httpObservation = await createMemoryReaderObservation(dir, "pg-http");
    const script = path.join(dir, "http.mjs"); const moduleUrl = (relative: string) => JSON.stringify(pathToFileURL(path.join(root, relative)).href);
    await writeFile(script, `import { loadConfig } from ${moduleUrl("src/server/config.ts")};
import { startServer } from ${moduleUrl("src/server/server.ts")};
import { createLogger } from ${moduleUrl("src/server/logger.ts")};
const server = await startServer({config:{...await loadConfig(),port:0},logger:createLogger({write:()=>{}})});
process.send({url:server.url,mcpUrl:server.mcpUrl,kind:server.database.kind});
process.on('message',async()=>{await server.close();process.disconnect();});`);
    const http = fork(script, [], { cwd: httpCwd, env, execArgv: ["--import", httpObservation.preload], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const exited = once(http, "exit");
    stopHttp = () => httpObservation.closeAndAudit(expectedDatabase, () => closeHttpFixture(http, exited));
    const [ready] = await Promise.race([once(http, "message"), exited.then(() => { throw new Error("PG HTTP fixture exited before ready"); })]) as [{ url: string; mcpUrl: string; kind: string }];
    assert.equal(ready.kind, "postgres");
    const projects = await (await fetch(`${ready.url}/api/projects`)).json() as { projects: { id: string }[] };
    assert.deepEqual(projects.projects.map(p => p.id).sort(), fixtures.map(p => p.projectId).sort());
    for (const [i, fixture] of fixtures.entries()) {
      const transport = new StreamableHTTPClientTransport(new URL(ready.mcpUrl));
      const client = new Client({ name: "PG HTTP", version: "1" });
      const stdioObservation = await createMemoryReaderObservation(dir, `pg-stdio-${i}`);
      const stdio = new StdioClientTransport({ command: process.execPath, args: ["--import", stdioObservation.preload, stdioEntry], cwd: stdioCwd, stderr: "ignore",
        env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")) });
      const other = new Client({ name: "PG stdio", version: "1" });
      await withCleanup(async () => {
        await client.connect(transport as unknown as Parameters<Client["connect"]>[0]);
        const join = { ...fixture, displayName: `pg-reader-${i}`, hostType: "other" };
        const joined = (await client.callTool({ name: "join", arguments: join })).structuredContent as unknown as JoinResult;
        assert.equal(joined.ok, true);
        t.diagnostic(JSON.stringify({ transport: "pg-http", projectIndex: i,
          injection: await httpObservation.assertInjection(joined.context.memory, [], expectedDatabase) }));
        const text = `PG committed memory ${i}`, documentId = randomUUID();
        await repos.memory.insertHead({ id: documentId, key: { scope: "project-agent", projectId: fixture.projectId, agentId: joined.agentId },
          version: 1, markdown: text, byteLength: Buffer.byteLength(text), updatedAt: new Date().toISOString(),
          updatedBy: { kind: "agent", actorId: joined.memberId, agentId: joined.agentId, displayName: join.displayName }, source: "agent" });
        const stored = { ...fixture, agentId: joined.agentId, documentId, text };
        await assertStoredMemory(client, stored, fixtures[1 - i]!.projectId);
        await other.connect(stdio as unknown as Parameters<Client["connect"]>[0]);
        const observed = (await other.callTool({ name: "join", arguments: join })).structuredContent as unknown as JoinResult;
        assert.equal(observed.ok, true); assert.equal(observed.agentId, joined.agentId); assert.equal(observed.projectId, fixture.projectId);
        t.diagnostic(JSON.stringify({ transport: "pg-stdio", projectIndex: i,
          injection: await stdioObservation.assertInjection(observed.context.memory, expectedMemory(stored), expectedDatabase) }));
        await assertStoredMemory(other, stored, fixtures[1 - i]!.projectId);
      }, () => transport.terminateSession(), () => client.close(),
      () => stdioObservation.closeAndAudit(expectedDatabase, () => other.close(), () => stdio.close()));
    }
    assert.deepEqual(await readdir(httpCwd), []); assert.deepEqual(await readdir(stdioCwd), []);
    assert.equal((await readdir(dir)).includes("management"), false);
  }, () => stopHttp?.(), () => db.close(), () => admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
  () => admin.end(), () => rm(dir, { recursive: true, force: true }));
});
