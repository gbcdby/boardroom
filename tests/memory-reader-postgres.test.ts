import test from "node:test";
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Client } from "../src/server/db/pg-client.ts";
import { DEFAULT_MEMORY_CONFIG } from "../src/server/config.ts";
import { createMemoryInjectionReader } from "../src/server/memory/injection-reader.ts";
import { withCleanup } from "./helpers/memory-reader-observer.ts";

const dedicatedPgUrl = process.env.AGENT_STUDIO_PG_TEST_URL;
if (dedicatedPgUrl !== undefined) {
  const dsn = new URL(dedicatedPgUrl);
  assert.match(dsn.protocol, /^postgres(?:ql)?:$/, "dedicated PostgreSQL test DSN required");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(dsn.hostname)
    && dsn.port && /^\/[A-Za-z0-9_-]+$/.test(dsn.pathname) && !dsn.search && !dsn.hash,
  "dedicated PostgreSQL test DSN must name a loopback database and port");
  assert.ok(!Object.keys(process.env).some(key => /^PG[A-Z]/.test(key)), "ambient libpq overrides forbidden");
}

async function postgresReaderFixture(body: (admin: Client, schema: string, connectionString: string, name: string) => Promise<void>): Promise<void> {
  const schema = `memory_reader_${randomUUID().replaceAll("-", "")}`;
  assert.ok(dedicatedPgUrl, "dedicated PostgreSQL test DSN required");
  const admin = new Client({ connectionString: dedicatedPgUrl, connectionTimeoutMillis: 5000, statement_timeout: 10000, lock_timeout: 5000, query_timeout: 12000 });
  const url = new URL(dedicatedPgUrl); url.searchParams.set("application_name", schema);
  let connected = false, ownedSchema = false;
  await withCleanup(async () => {
    await admin.connect(); connected = true;
    await admin.query(`CREATE SCHEMA "${schema}"`); ownedSchema = true;
    await admin.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE members(id TEXT PRIMARY KEY,project_id TEXT,agent_id TEXT,kind TEXT,status TEXT,removed_at TEXT,membership_revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE memory_documents(id TEXT PRIMARY KEY,scope TEXT,project_id TEXT,agent_id TEXT,version INTEGER,markdown TEXT);
      INSERT INTO members(id,project_id,agent_id,kind,status) VALUES('member','project','agent','agent','active');
      INSERT INTO memory_documents VALUES('global','global',NULL,'agent',1,'private-global'),('project','project-agent','project','agent',1,'private-project');`);
    await body(admin, schema, url.toString(), schema);
  }, async () => { if (connected) await admin.query("ROLLBACK"); },
  async () => { if (ownedSchema) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); },
  async () => { await admin.end(); });
}

for (const overrideUri of [false, true]) {
  function readerDatabase(connectionString: string, schema: string): { kind: "postgres"; connectionString: string; schema?: string } {
    if (!overrideUri) return { kind: "postgres", connectionString, schema };
    const url = new URL(connectionString);
    url.searchParams.set("options", `-c search_path=${schema} -c default_transaction_read_only=off -c lock_timeout=0`);
    url.searchParams.set("statement_timeout", "0");
    url.searchParams.set("lock_timeout", "0");
    // 不传 descriptor.schema，验证合法 URI search_path 被保留，而防护参数仍固定生效。
    return { kind: "postgres", connectionString: url.toString() };
  }
test(`postgres R-P4-S-003/C-S-001 URI override=${overrideUri}：真实 lock_timeout 结束查询，20次注入仅一个专属连接/子进程`, { skip: dedicatedPgUrl === undefined }, async () => postgresReaderFixture(async (admin, schema, connectionString, name) => {
  const children: ChildProcess[] = [];
  const reader = createMemoryInjectionReader({ database: readerDatabase(connectionString, schema), config: DEFAULT_MEMORY_CONFIG,
    spawnChild: () => { const child = fork(fileURLToPath(new URL("../src/server/memory/injection-reader-child.ts", import.meta.url)), [],
      { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } }); children.push(child); return child; } });
  const input = { memberId: "member", projectId: "project", membershipRevision: 1, bindingGeneration: "1" };
  try {
    assert.equal((await reader.readOwn(input)).state, "available");
    assert.equal(Number((await admin.query("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE application_name=$1", [name])).rows[0].n), 1);
    await admin.query("BEGIN"); await admin.query("LOCK memory_documents IN ACCESS EXCLUSIVE MODE");
    const results = await Promise.all(Array.from({ length: 20 }, () => reader.readOwn(input)));
    assert.ok(results.every(result => result.errors[0]?.code === "memory_reader_query_failed"), "服务器100ms锁超时先于父500ms deadline，不用延时模拟");
    if (children[0]!.exitCode === null && children[0]!.signalCode === null) await once(children[0]!, "exit");
    assert.equal(children.length, 1);
    assert.equal(Number((await admin.query("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE application_name=$1 AND state='active'", [name])).rows[0].n), 0);
    assert.equal((await reader.readOwn(input)).errors[0]?.code, "memory_reader_circuit_open");
    await admin.query("ROLLBACK");
  } finally { await reader.close(); }
}));

test(`postgres R-P4-S-003/C-S-001 URI override=${overrideUri}：实际 statement_timeout 与 readonly session 拒写`, { skip: dedicatedPgUrl === undefined }, async () => postgresReaderFixture(async (admin, schema, connectionString) => {
  const input = { memberId: "member", projectId: "project", membershipRevision: 1, bindingGeneration: "1" };
  let reader = createMemoryInjectionReader({ database: readerDatabase(connectionString, schema), config: DEFAULT_MEMORY_CONFIG });
  try {
    assert.equal((await reader.readOwn(input)).state, "available");
    await admin.query(`ALTER TABLE memory_documents RENAME TO memory_documents_raw;
      CREATE FUNCTION slow_memory(text) RETURNS text LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(2); RETURN $1; END $$;
      CREATE VIEW memory_documents AS SELECT id,scope,project_id,agent_id,version,slow_memory(markdown) AS markdown FROM memory_documents_raw;`);
    const result = await reader.readOwn(input);
    assert.equal(result.errors[0]?.code, "memory_reader_query_failed", "SQL在250ms超时并结束，而不是只停止等待");
    await reader.close();
    await admin.query(`DROP VIEW memory_documents; CREATE TABLE write_probe(id INTEGER);
      CREATE FUNCTION forbidden_memory(text) RETURNS text LANGUAGE plpgsql AS $$ BEGIN INSERT INTO write_probe VALUES(1); RETURN $1; END $$;
      CREATE VIEW memory_documents AS SELECT id,scope,project_id,agent_id,version,forbidden_memory(markdown) AS markdown FROM memory_documents_raw;`);
    reader = createMemoryInjectionReader({ database: readerDatabase(connectionString, schema), config: DEFAULT_MEMORY_CONFIG });
    assert.equal((await reader.readOwn(input)).errors[0]?.code, "memory_reader_query_failed");
    assert.equal(Number((await admin.query("SELECT COUNT(*) AS n FROM write_probe")).rows[0].n), 0, "生产只读session拒绝SELECT函数中的写入");
    await admin.query("BEGIN"); await admin.query("SELECT * FROM memory_documents");
    assert.ok(Number((await admin.query("SELECT COUNT(*) AS n FROM write_probe")).rows[0].n) > 0, "同一探针在可写连接确实会写，避免空测试");
    await admin.query("ROLLBACK");
  } finally { await reader.close(); }
}));
}
