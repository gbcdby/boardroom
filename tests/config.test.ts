import test from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, realpath, readdir, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/server/config.ts";

const pgUrl = "postgres://tester@127.0.0.1:5432/boardroom_config_test";
const pgEnv = { AGENT_STUDIO_PG_CONNECTION_STRING: pgUrl };

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-studio-config-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("未声明驱动时默认使用 PostgreSQL 与其余默认值", async () => {
  await withTempDir(async (dir) => {
    const config = await loadConfig({ cwd: dir, env: pgEnv });

    assert.equal(config.dbDriver, "postgres");
    assert.equal(config.pgConnectionString, pgUrl);
    assert.equal(config.port, 4317);
    assert.equal(config.dataDir, path.join(await realpath(dir), "data"));
    assert.equal(config.heartbeat.intervalMs, 10_000);
    assert.equal(config.heartbeat.timeoutMs, 30_000);
    assert.equal(config.antiLoop?.maxConsecutiveAutoReplies, 6);
    assert.equal(config.antiLoop?.maxWakesPerMinutePerMember, 20);
  });
});

test("配置文件覆盖默认值", async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        port: 5555,
        dataDir: "./var/data",
        heartbeat: { intervalMs: 5000, timeoutMs: 20000 },
      }),
    );

    const config = await loadConfig({ cwd: dir, env: pgEnv });

    assert.equal(config.port, 5555);
    assert.equal(config.dataDir, path.join(await realpath(dir), "var/data"));
    assert.equal(config.heartbeat.intervalMs, 5000);
    assert.equal(config.heartbeat.timeoutMs, 20_000);
  });
});

test("环境变量覆盖配置文件", async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        port: 5555,
        dataDir: "./from-file",
        heartbeat: { intervalMs: 5000, timeoutMs: 20000 },
      }),
    );

    const config = await loadConfig({
      cwd: dir,
      env: {
        ...pgEnv,
        AGENT_STUDIO_PORT: "6001",
        AGENT_STUDIO_DATA_DIR: "./from-env",
        AGENT_STUDIO_HEARTBEAT_INTERVAL_MS: "7000",
        AGENT_STUDIO_HEARTBEAT_TIMEOUT_MS: "21000",
      },
    });

    assert.equal(config.port, 6001);
    assert.equal(config.dataDir, path.join(await realpath(dir), "from-env"));
    assert.equal(config.heartbeat.intervalMs, 7000);
    assert.equal(config.heartbeat.timeoutMs, 21_000);
  });
});

test("无效端口给出明确错误", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(loadConfig({ cwd: dir, env: { AGENT_STUDIO_PORT: "70000" } }), {
      name: "ConfigError",
      message: /port.*70000/,
    });
  });
});

test("心跳超时不大于间隔时给出明确错误", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(
      loadConfig({
        cwd: dir,
        env: {
          AGENT_STUDIO_HEARTBEAT_INTERVAL_MS: "30000",
          AGENT_STUDIO_HEARTBEAT_TIMEOUT_MS: "10000",
        },
      }),
      { name: "ConfigError", message: /heartbeat/ },
    );
  });
});

test("显式指定的配置文件不存在时报错", async () => {
  await withTempDir(async (dir) => {
    const missing = path.join(dir, "nope.json");
    await assert.rejects(loadConfig({ cwd: dir, env: { AGENT_STUDIO_CONFIG: missing } }), {
      name: "ConfigError",
      message: /nope\.json/,
    });
  });
});

test("配置文件不是合法 JSON 时报错", async () => {
  await withTempDir(async (dir) => {
    await writeFile(path.join(dir, "config.json"), "{ not json");
    await assert.rejects(loadConfig({ cwd: dir, env: {} }), {
      name: "ConfigError",
      message: /JSON/,
    });
  });
});

test("antiLoop 阈值可通过配置文件与环境变量覆盖", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      path.join(dir, "config.json"),
      JSON.stringify({ antiLoop: { maxConsecutiveAutoReplies: 3, maxWakesPerMinutePerMember: 5 } }),
    );
    const fromFile = await loadConfig({ cwd: dir, env: pgEnv });
    assert.equal(fromFile.antiLoop?.maxConsecutiveAutoReplies, 3);
    assert.equal(fromFile.antiLoop?.maxWakesPerMinutePerMember, 5);

    const fromEnv = await loadConfig({
      cwd: dir,
      env: {
        ...pgEnv,
        AGENT_STUDIO_MAX_CONSECUTIVE_AUTO_REPLIES: "9",
        AGENT_STUDIO_MAX_WAKES_PER_MINUTE_PER_MEMBER: "42",
      },
    });
    assert.equal(fromEnv.antiLoop?.maxConsecutiveAutoReplies, 9);
    assert.equal(fromEnv.antiLoop?.maxWakesPerMinutePerMember, 42);
  });
});

test("antiLoop 阈值非正整数时报错", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(loadConfig({ cwd: dir, env: { ...pgEnv, AGENT_STUDIO_MAX_CONSECUTIVE_AUTO_REPLIES: "0" } }), {
      name: "ConfigError",
      message: /maxConsecutiveAutoReplies/,
    });
  });
});

test("默认 PostgreSQL 缺少连接串时拒绝，且不创建数据目录", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(loadConfig({ cwd: dir, env: {} }), {
      name: "ConfigError", message: /AGENT_STUDIO_PG_CONNECTION_STRING/,
    });
    assert.deepEqual(await readdir(dir), []);
  });
});

test("PG 默认变更不能隐式跳过自定义目录中的既有库文件", async () => {
  await withTempDir(async (dir) => {
    const legacy = path.join(dir, "custom");
    const config = path.join(dir, "config.json");
    const reservedFile = path.join(legacy, "agent-studio.db");
    await mkdir(legacy);
    await writeFile(reservedFile, "existing file: do not open or replace");
    await writeFile(config, JSON.stringify({ dataDir: legacy }));
    await assert.rejects(loadConfig({ cwd: dir, env: { ...pgEnv, AGENT_STUDIO_CONFIG: config } }), {
      name: "ConfigError", code: "legacy_migration_required",
    });
    assert.deepEqual(await readdir(legacy), ["agent-studio.db"]);
    assert.equal(await readFile(reservedFile, "utf8"), "existing file: do not open or replace");
  });
});

test("dbDriver 与 PG 连接串可通过配置文件和环境变量配置", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      path.join(dir, "config.json"),
      JSON.stringify({ dbDriver: "postgres", pgConnectionString: "postgres://u:p@h:5432/db" }),
    );
    const fromFile = await loadConfig({ cwd: dir, env: {} });
    assert.equal(fromFile.dbDriver, "postgres");
    assert.equal(fromFile.pgConnectionString, "postgres://u:p@h:5432/db");

    const fromEnv = await loadConfig({
      cwd: dir,
      env: {
        AGENT_STUDIO_PG_CONNECTION_STRING: "postgres://env:env@127.0.0.1:5432/envdb",
      },
    });
    assert.equal(fromEnv.dbDriver, "postgres");
    assert.equal(fromEnv.pgConnectionString, "postgres://env:env@127.0.0.1:5432/envdb");
  });
});

test("dbDriver 非法值报错并给出合法取值", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(loadConfig({ cwd: dir, env: { AGENT_STUDIO_DB_DRIVER: "mysql" } }), {
      name: "ConfigError",
      message: /dbDriver.*sqlite.*postgres/,
    });
  });
});

test("dbDriver=postgres 但缺少 PG 连接串时报错并给出恢复路径", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(loadConfig({ cwd: dir, env: { AGENT_STUDIO_DB_DRIVER: "postgres" } }), {
      name: "ConfigError",
      message: /AGENT_STUDIO_PG_CONNECTION_STRING/,
    });
  });
});

test("无效配置值不回显到错误消息，保留字段与修复指引", async () => {
  await withTempDir(async (dir) => {
    const canary = "synthetic-config-secret";
    const cases = [
      { field: "pgConnectionString", value: { password: canary } },
      { field: "dbDriver", value: canary },
      { field: "dataDir", value: { token: canary } },
      { field: "port", value: canary },
    ];
    for (const { field, value } of cases) {
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ [field]: value }));
      await assert.rejects(loadConfig({ cwd: dir, env: field === "pgConnectionString" ? {} : pgEnv }), (error: Error) => {
        assert.equal(error.name, "ConfigError");
        assert.equal(error.message.includes(canary), false);
        assert.equal(error.message.includes(field), true);
        return true;
      });
    }
  });
});

test("JSON 语法错误不回显解析器附带的配置原文", async () => {
  await withTempDir(async (dir) => {
    const canary = "CONFIGCANARY";
    await writeFile(path.join(dir, "config.json"), canary);
    await assert.rejects(loadConfig({ cwd: dir, env: {} }), (error: Error) => {
      assert.equal(error.name, "ConfigError");
      assert.equal(error.message.includes(canary), false);
      assert.match(error.message, /JSON/);
      assert.match(error.message, /config\.example\.json/);
      return true;
    });
  });
});

test("PG-only admission rejects explicit legacy driver before selecting files or starting a worker", async () => {
  await withTempDir(async (dir) => {
    const homeDir = path.join(dir, "home");
    await assert.rejects(loadConfig({ cwd: dir, homeDir,
      env: { AGENT_STUDIO_DB_DRIVER: "sqlite", AGENT_STUDIO_PG_CONNECTION_STRING: pgUrl } }),
      { name: "ConfigError", message: /仅支持 PostgreSQL/ });
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ dbDriver: "sqlite" }));
    await assert.rejects(loadConfig({ cwd: dir, homeDir, env: {} }),
      { name: "ConfigError", message: /仅支持 PostgreSQL/ });
    assert.deepEqual(await readdir(dir), ["config.json"]);
    assert.equal(await readFile(path.join(dir, "config.json"), "utf8"), JSON.stringify({ dbDriver: "sqlite" }));
  });
});

test("PG-only admission rejects missing DSN and cached legacy or inconsistent descriptors", async () => {
  const { resolveStartupEnvironment } = await import("../src/server/environment.ts");
  await withTempDir(async dir => {
    const homeDir = path.join(dir, "home");
    const base = { port: 4317, dataDir: path.join(dir, "data"), heartbeat: { intervalMs: 1000, timeoutMs: 3000 }, configFile: null };
    await assert.rejects(resolveStartupEnvironment({ cwd: dir, homeDir, config: base }),
      { name: "ConfigError", message: /AGENT_STUDIO_PG_CONNECTION_STRING/ });
    const raw = { ...base, pgConnectionString: pgUrl };
    const pg = await resolveStartupEnvironment({ cwd: dir, homeDir, config: raw });
    assert.equal(pg.databaseDescriptor.kind, "postgres");
    assert.equal(pg.config.dbDriver, "postgres");
    const stale = { ...pg, databaseDescriptor: { kind: "sqlite" as const, dataDir: base.dataDir,
      sqlitePath: path.join(dir, "not-opened"), sourcePath: path.join(dir, "not-opened"), identity: null } };
    await assert.rejects(resolveStartupEnvironment({ cwd: dir, homeDir, config: { ...raw, environment: stale } }),
      { name: "ConfigError", message: /仅支持 PostgreSQL/ });
    await assert.rejects(resolveStartupEnvironment({ cwd: dir, homeDir, config: {
      ...raw, environment: { ...pg, databaseDescriptor: { kind: "postgres", connectionString: "postgres://not-the-selected-target" } },
    } }), { name: "ConfigError", message: /不一致/ });
    assert.deepEqual(await readdir(dir), []);
  });
});

test("PG-only admission memory reader rejects a legacy descriptor without spawning a subprocess", async () => {
  const { createMemoryInjectionReader } = await import("../src/server/memory/injection-reader.ts");
  const { DEFAULT_MEMORY_CONFIG } = await import("../src/server/config.ts");
  let spawned = false;
  assert.throws(() => createMemoryInjectionReader({ database: { kind: "sqlite", sqlitePath: "never-opened" },
    config: DEFAULT_MEMORY_CONFIG, spawnChild: () => { spawned = true; throw new Error("not allowed"); } }),
    { name: "ConfigError", message: /仅支持 PostgreSQL/ });
  assert.equal(spawned, false);
  assert.throws(() => createMemoryInjectionReader({ database: { kind: "postgres", connectionString: " " },
    config: DEFAULT_MEMORY_CONFIG }), { name: "ConfigError", message: /AGENT_STUDIO_PG_CONNECTION_STRING/ });
});

test("PG-only admission actual HTTP/stdio processes reject without opening files or importing old driver", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  await withTempDir(async dir => {
    const entries = ["../src/server/index.ts", "../src/server/mcp/stdio.ts"];
    for (const entry of entries) {
      for (const legacy of [false, true]) {
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          !name.startsWith("AGENT_STUDIO_") && !name.startsWith("PG") && name !== "BOARDROOM_HOME"));
        env.BOARDROOM_HOME = path.join(dir, "home");
        if (legacy) env.AGENT_STUDIO_DB_DRIVER = "sqlite";
        const result = spawnSync(process.execPath, [fileURLToPath(new URL(entry, import.meta.url))],
          { cwd: dir, env, input: "", encoding: "utf8", timeout: 12_000 });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, legacy ? /仅支持 PostgreSQL/ : /AGENT_STUDIO_PG_CONNECTION_STRING/);
        assert.deepEqual(await readdir(dir), []);
      }
    }
  });
});

test("PG-only admission direct HTTP service and raw child IPC cannot bypass the gate", async () => {
  const { startServer } = await import("../src/server/server.ts");
  const { createDbDriver } = await import("../src/server/db/driver.ts");
  const { createLogger } = await import("../src/server/logger.ts");
  const { fork } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { DEFAULT_MEMORY_CONFIG } = await import("../src/server/config.ts");
  await withTempDir(async dir => {
    const config = { port: 0, dataDir: dir, heartbeat: { intervalMs: 1000, timeoutMs: 3000 }, configFile: null };
    const logger = createLogger({ write() {} });
    assert.throws(() => createDbDriver({ dataDir: dir }), { name: "ConfigError", message: /AGENT_STUDIO_PG_CONNECTION_STRING/ });
    await assert.rejects(startServer({ config, logger }), { name: "ConfigError", message: /AGENT_STUDIO_PG_CONNECTION_STRING/ });
    await assert.rejects(startServer({ config: { ...config, dbDriver: "sqlite" }, logger }),
      { name: "ConfigError", message: /仅支持 PostgreSQL/ });
    assert.deepEqual(await readdir(dir), []);
    const child = fork(fileURLToPath(new URL("../src/server/memory/injection-reader-child.ts", import.meta.url)), [], {
      cwd: dir, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const closed = once(child, "exit");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      const response = once(child, "message");
      child.send({ type: "init", database: { kind: "sqlite", sqlitePath: path.join(dir, "never-opened") }, config: DEFAULT_MEMORY_CONFIG });
      const [message] = await Promise.race([response, closed.then(() => { throw new Error("child closed before rejection"); })]);
      assert.deepEqual(message, { type: "error", code: "memory_reader_query_failed" });
      child.disconnect();
      assert.deepEqual(await closed, [0, null]);
      assert.deepEqual(await readdir(dir), []);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await closed; }
    }
  });
});

test("PG-only admission snapshots cached descriptor and roots before caller mutation, and rechecks final driver seam", async () => {
  const { resolveStartupEnvironment } = await import("../src/server/environment.ts");
  const { storageClientDriverOptions } = await import("../src/server/storage/source-client.ts");
  await withTempDir(async dir => {
    const base = { port: 4317, dataDir: path.join(dir, "data"), heartbeat: { intervalMs: 1000, timeoutMs: 3000 },
      configFile: null, dbDriver: "postgres" as const, pgConnectionString: pgUrl };
    const cached = structuredClone(await resolveStartupEnvironment({ cwd: dir, homeDir: path.join(dir, "home"), config: base }));
    const oldRoot = cached.paths.state.path;
    const legacy = { kind: "sqlite" as const, dataDir: dir, sqlitePath: path.join(dir, "never-opened"),
      sourcePath: path.join(dir, "never-opened"), identity: null };
    const config = { ...base, port: 0, environment: cached };
    const pending = resolveStartupEnvironment({ cwd: dir, config });
    // Simulate a stale embedding caller replacing descriptor and roots between resolution and use.
    Object.assign(cached, { databaseDescriptor: legacy, stateRoot: path.join(dir, "changed") });
    Object.assign(cached.paths.state, { path: path.join(dir, "changed") });
    Object.assign(config, { pgConnectionString: "postgres://wrong@127.0.0.1:1/wrong", port: 1234 });
    const selected = await pending;
    assert.equal(selected.databaseDescriptor.kind, "postgres");
    assert.equal(selected.paths.state.path, oldRoot);
    assert.equal(selected.stateRoot, oldRoot);
    assert.equal(selected.config.port, 0, "legitimate caller port override was captured");
    assert.equal(selected.config.pgConnectionString, pgUrl);
    for (const value of [selected, selected.databaseDescriptor, selected.config, selected.config.heartbeat, selected.paths, selected.paths.state, selected.protectedPaths]) {
      assert.ok(Object.isFrozen(value), "critical startup snapshot must be immutable");
    }
    assert.throws(() => storageClientDriverOptions({ ...selected, databaseDescriptor: legacy }, "test"), /仅支持 PostgreSQL/);
    assert.throws(() => storageClientDriverOptions({ ...selected, config: {
      ...selected.config, pgConnectionString: "postgres://wrong@127.0.0.1:1/wrong",
    } }, "test"), /不一致/);
    assert.equal(storageClientDriverOptions(selected, "test").dbDriver, "postgres");
    assert.deepEqual(await readdir(dir), []);
  });
});

test("PG-only admission migration failure recovery never asks to delete old data", async () => {
  const { POSTGRES_MIGRATION_RECOVERY_MESSAGE } = await import("../src/server/server.ts");
  assert.match(POSTGRES_MIGRATION_RECOVERY_MESSAGE, /PostgreSQL/);
  assert.match(POSTGRES_MIGRATION_RECOVERY_MESSAGE, /schema/);
  assert.match(POSTGRES_MIGRATION_RECOVERY_MESSAGE, /备份/);
  assert.match(POSTGRES_MIGRATION_RECOVERY_MESSAGE, /不要删除.*旧.*数据/);
  const source = await readFile(new URL("../src/server/server.ts", import.meta.url), "utf8");
  assert.match(source, /throw new ServerStartupError\(POSTGRES_MIGRATION_RECOVERY_MESSAGE\)/);
  assert.doesNotMatch(source, /删除该目录中的 agent-studio\.db/);
});

test("PG-only admission maintenance reopen retains resolved custom roots and bound PostgreSQL target", async () => {
  const { resolveStartupEnvironment } = await import("../src/server/environment.ts");
  await withTempDir(async dir => {
    const home = path.join(dir, "custom-boardroom-home");
    const dataDir = path.join(dir, "custom-runtime-root");
    const first = await resolveStartupEnvironment({ cwd: dir, env: {
      BOARDROOM_HOME: home, AGENT_STUDIO_DATA_DIR: dataDir,
      AGENT_STUDIO_DB_DRIVER: "postgres", AGENT_STUDIO_PG_CONNECTION_STRING: pgUrl,
    } });
    const port = 49123;
    const reopened = await resolveStartupEnvironment({ config: { ...first.config, port, environment: first } });
    assert.equal(reopened.config.port, port);
    assert.equal(reopened.config.dataDir, first.config.dataDir);
    for (const key of ["homeRoot", "stateRoot", "skillsRoot", "memoryRoot", "runtimeRoot", "workspacesRoot", "artifactsRoot"] as const) {
      assert.equal(reopened[key], first[key], key);
    }
    assert.deepEqual(reopened.paths, first.paths);
    assert.deepEqual(reopened.protectedPaths, first.protectedPaths);
    assert.deepEqual(reopened.databaseDescriptor, first.databaseDescriptor);
    assert.ok(Object.isFrozen(reopened.databaseDescriptor));
    assert.deepEqual(await readdir(dir), []);
    const source = await readFile(new URL("../src/server/server.ts", import.meta.url), "utf8");
    assert.match(source, /return startServer\(\{ \.\.\.options, config: \{ \.\.\.config, port, environment \} \}\)/,
      "actual maintenance reopen must pass the frozen resolved environment");
  });
});

test("PG-only admission ordinary storage registration rejects cross-engine and different PostgreSQL targets before I/O", async () => {
  const { registerStorageSourceClient } = await import("../src/server/storage/source-client.ts");
  const { StorageMaintenanceError } = await import("../src/server/storage/admission.ts");
  const { createDbDriver } = await import("../src/server/db/driver.ts");
  const dsn = "postgres://synthetic:credential-canary@127.0.0.1:1/boardroom";
  const tagged = new URL(dsn); tagged.searchParams.set("application_name", "boardroom-source:client");
  const db = createDbDriver({ dbDriver: "postgres", pgConnectionString: tagged.toString(), pgSchema: "authorized" });
  const descriptor = { kind: "postgres" as const, connectionString: dsn, schema: "authorized" };
  const old = { kind: "sqlite" as const, dataDir: "/never-open", sourcePath: "/never-open/legacy", sqlitePath: "/never-open/legacy", identity: null };
  const mismatch = [
    old,
    { ...descriptor, connectionString: dsn.replace("/boardroom", "/other") },
    { ...descriptor, schema: "other" },
    { ...descriptor, connectionString: dsn + "?options=-csearch_path%3Dother" },
  ];
  for (const entrypoint of ["http", "stdio"] as const)
    for (const database of mismatch)
      await assert.rejects(registerStorageSourceClient({ db, database, entrypoint, clientId: "client" }),
        (error: unknown) => error instanceof StorageMaintenanceError &&
          !(error as Error).message.includes("credential-canary"));
  // A fake old business handle is never touched, and a valid PG descriptor cannot authorize it.
  const legacy = { kind: "sqlite" } as unknown as typeof db;
  await assert.rejects(registerStorageSourceClient({ db: legacy, database: descriptor, entrypoint: "http", clientId: "client" }),
    StorageMaintenanceError);
  await assert.rejects(registerStorageSourceClient({ db, database: descriptor, entrypoint: "stdio", clientId: "wrong" }),
    StorageMaintenanceError);
  await db.close();
});

test("PG-only admission PostgreSQL connect failure exposes no credential or fallback instruction", async () => {
  const { createDbDriver } = await import("../src/server/db/driver.ts");
  // Private loopback reserved port; deliberately unreachable, no DB operation.
  const db = createDbDriver({ dbDriver: "postgres", pgConnectionString: "postgres://identity-canary:secret-canary%2Fencoded@127.0.0.1:1/boardroom?password=query-canary%2Fencoded&token=token-canary%2Bsecret" });
  await assert.rejects(db.connect(), error => {
    assert.equal((error as Error).name, "DriverConnectionError");
    assert.match((error as Error).message, /PostgreSQL/);
    assert.match((error as Error).message, /不会自动切换数据源/);
    assert.doesNotMatch((error as Error).message, /postgres:\/\/|127\.0\.0\.1|identity-canary|secret-canary|query-canary|token-canary|%2F|%2B|AGENT_STUDIO_DB_DRIVER=sqlite/);
    assert.match((error as Error).message, /备份/);
    return true;
  });
  await db.close();
});

test("PG-only admission PostgreSQL connection failure rejects arbitrary driver diagnostic text", async t => {
  const { Pool } = await import("pg");
  const { createDbDriver } = await import("../src/server/db/driver.ts");
  const sentinel = "DRIVER_PRIVATE_CANARY postgres://user:decoded/secret@private-host/db?token=secret%2Fquery";
  t.mock.method(Pool.prototype, "query", async () => { throw new Error(sentinel); });
  const db = createDbDriver({ dbDriver: "postgres", pgConnectionString: "postgres://synthetic@127.0.0.1:1/boardroom" });
  await assert.rejects(db.connect(), error => {
    assert.equal((error as Error).name, "DriverConnectionError");
    assert.match((error as Error).message, /AGENT_STUDIO_PG_CONNECTION_STRING/);
    assert.doesNotMatch((error as Error).message, /DRIVER_PRIVATE_CANARY|private-host|decoded|secret%2Fquery|postgres:\/\//);
    return true;
  });
  await db.close();
});

test("PG-only admission maintenance active command rejects old source and all sealed legacy takeover commands before I/O", async () => {
  const { parseControllerCommand, encodeControllerFrame, controllerLimits } = await import("../src/server/storage/maintenance/controller-command.ts");
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { runControllerCommand } = await import("../src/server/storage/maintenance/controller-executor.ts");
  const { runMaintenanceServiceCommand } = await import("../src/server/storage/maintenance/service.ts");
  const { inspectMaintenance } = await import("../src/server/storage/maintenance/inspect.ts");
  const { createControllerOwner } = await import("../src/server/storage/maintenance/controller-owner.ts");
  const { ConfigError } = await import("../src/server/config-error.ts");
  const { resolveStartupEnvironment } = await import("../src/server/environment.ts");
  await withTempDir(async dir => {
    const originalCwd = dir, controlRoot = path.join(dir, "not-created-control"), targetRoot = path.join(dir, "not-created-target");
    const selection = { originalCwd, expectedSourceId: "not-a-real-source", controlRoot, targetRoot, knownLegacyCwds: [] };
    const digest = "a".repeat(64), pgSource = { kind: "postgres" as const, databaseInstanceId: "b".repeat(32), identityDigest: digest };
    const oldSource = { ...pgSource, kind: "sqlite" as const };
    const plan = { migrationId: "not-a-plan", planDigest: digest, immutablePlan: { ref: `plans/${digest}.json`, sha256: digest, bytes: "1" }, controlRoot };
    const base = { plan, expectedSource: pgSource, requestId: "test-request", expectedJournalDigest: digest };
    const schema = [{ table: "synthetic", artifactDigest: digest, createSqlSha256: digest }];
    const requests = [
      { operation: "inspect-migration", request: { plan, expectedSource: oldSource } },
      { operation: "commit-profile-takeover", request: { ...base, expectedPhase: "snapshot_ready", takeoverPlanDigest: digest } },
      { operation: "prepare-takeover-plan", request: { ...base, expectedPhase: "snapshot_ready", planId: "synthetic", activationId: "synthetic", snapshotReceiptDigest: digest, targetSchemaArtifacts: schema } },
      { operation: "run-v25-takeover", request: { ...base, expectedPhase: "s2_profile_committed", takeoverPlanDigest: digest, targetSchemaArtifacts: schema } },
    ].map(parseControllerCommand);
    // Historical parser remains a valid raw artifact/protocol decoder; only active execution is denied.
    const environment = await resolveStartupEnvironment({ cwd: dir, env: { BOARDROOM_HOME: path.join(dir, "home"),
      AGENT_STUDIO_DB_DRIVER: "postgres", AGENT_STUDIO_PG_CONNECTION_STRING: "postgres://synthetic@127.0.0.1:1/never-connect" } });
    const options = { environment, originalCwd, expectedSourceId: selection.expectedSourceId, controlRoot, targetRoot };
    for (const command of requests) {
      const result = await runControllerCommand({ selection, command });
      assert.equal(result.failure?.code, "config_invalid");
      assert.equal(result.result.status, "blocked");
      await assert.rejects(runMaintenanceServiceCommand(options, command), ConfigError);
      // A direct actual fixed worker cannot bypass the parent admission gate.
      const entry = fileURLToPath(new URL("../src/server/storage/maintenance/controller-worker-entry.ts", import.meta.url));
      const child = spawn(process.execPath, [entry], { cwd: dir, env: { ...process.env, BOARDROOM_HOME: path.join(dir, "home") },
        stdio: ["ignore", "pipe", "pipe", "pipe"] });
      const pipe = child.stdio[3] as import("node:stream").Duplex;
      let actual = "", stdout = "", stderr = "";
      pipe.on("data", chunk => { actual += chunk.toString(); });
      child.stdout!.on("data", chunk => { stdout += chunk.toString(); });
      child.stderr!.on("data", chunk => { stderr += chunk.toString(); });
      const closed = once(child, "close");
      pipe.write(encodeControllerFrame({ version: 1, sequence: 0, type: "command", request: { selection, command } }, controllerLimits.commandBytes));
      const [code] = await closed;
      assert.equal(code, 1); assert.equal(stdout, ""); assert.equal(stderr, "");
      const frames = actual.trim().split("\n").map(line => JSON.parse(line));
      assert.equal(frames.length, 1); assert.equal(frames[0].type, "failure"); assert.equal(frames[0].sequence, 0);
      assert.equal(frames[0].failure.code, "config_invalid");
    }
    await assert.rejects(inspectMaintenance(options, requests[0] as Parameters<typeof inspectMaintenance>[1]), ConfigError);
    await assert.rejects(createControllerOwner(options, { source: oldSource } as Parameters<typeof createControllerOwner>[1]), ConfigError);
    // An old raw descriptor cannot reach owner construction even if a caller passes a PG plan.
    const oldEnvironment = { ...environment, databaseDescriptor: { kind: "sqlite" as const, dataDir: dir,
      sqlitePath: path.join(dir, "nonexistent"), sourcePath: path.join(dir, "nonexistent"), identity: null } };
    await assert.rejects(createControllerOwner({ ...options, environment: oldEnvironment }, { source: pgSource } as Parameters<typeof createControllerOwner>[1]), ConfigError);
    assert.deepEqual(await readdir(dir), []);
  });
});

test("PG-only admission maintenance CLI old operations and config denied with actual child and no artifacts", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const cli = fileURLToPath(new URL("../scripts/storage-maintenance.ts", import.meta.url));
  await withTempDir(async dir => {
    const config = path.join(dir, "config.json"), control = path.join(dir, "control"), target = path.join(dir, "target");
    await writeFile(config, JSON.stringify({ dbDriver: "sqlite", dataDir: path.join(dir, "not-created") }));
    const env = { ...process.env, BOARDROOM_HOME: path.join(dir, "home"), AGENT_STUDIO_CONFIG: config, AGENT_STUDIO_DB_DRIVER: "sqlite" };
    for (const command of ["plan", "persist-plan", "commit-profile-takeover", "prepare-takeover-plan", "run-v25-takeover"]) {
      const result = spawnSync(process.execPath, [cli, command, "--expected-source-id", "not-real", "--control-root", control,
        "--target-root", target], { cwd: dir, env, encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, 1); assert.equal(result.stdout, "");
      assert.match(result.stderr, /\[config_invalid\].*PostgreSQL/);
      assert.doesNotMatch(result.stderr, /PG_ONLY_SQLITE_IMPORT_DENIED|not-created/);
      assert.deepEqual(await readdir(dir), ["config.json"]);
    }
  });
});
