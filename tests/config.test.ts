import test from "node:test";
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
