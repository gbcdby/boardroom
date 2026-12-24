import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDbDriver } from "../src/server/db/driver.ts";
import { migrations } from "../src/server/db/migrations/index.ts";
import { assertMemoryRuntimeReader } from "./helpers/memory-runtime-reader-case.ts";
import { closeMemoryRuntime, pauseMemoryRuntime, scheduleMemoryReconciliation } from "../src/server/memory/runtime.ts";
import type { DbDriver } from "../src/server/db/driver.ts";
import { setImmediate as tick } from "node:timers/promises";

test("维护停新立即撤回待办，真实关闭后旧driver不能重新创建后台队列", async () => {
  const db = {} as DbDriver;
  let executed = false;
  assert.equal(scheduleMemoryReconciliation(db, "pending", async () => { executed = true; }), true);
  pauseMemoryRuntime(db);
  assert.equal(scheduleMemoryReconciliation(db, "new", async () => { executed = true; }), false);
  await closeMemoryRuntime(db);
  assert.equal(scheduleMemoryReconciliation(db, "after-close", async () => { executed = true; }), false);
  await tick();
  assert.equal(executed, false);
});

test("自动补偿串行并合并同绑定待办，关闭等待真实在途结束且不启动剩余任务", async () => {
  const db = {} as DbDriver;
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const seen: string[] = [];
  scheduleMemoryReconciliation(db, "first", async () => { seen.push("first"); entered(); await gate; });
  await started;
  scheduleMemoryReconciliation(db, "next", async () => { seen.push("superseded"); });
  scheduleMemoryReconciliation(db, "next", async () => { seen.push("next"); });
  await tick();
  assert.deepEqual(seen, ["first"]);
  let closed = false;
  const closing = closeMemoryRuntime(db).then(() => { closed = true; });
  await tick();
  assert.equal(closed, false, "不能把超时返回或关队列冒充在途任务结束");
  release(); await closing;
  assert.deepEqual(seen, ["first"]);
  assert.equal(closed, true);
});

test("DbDriver 共用真实只读 reader，拒绝重复装配，关闭后不再暴露私有记忆", { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "boardroom-memory-runtime-"));
  const db = createDbDriver({ dataDir: dir });
  try {
    await db.connect(); await db.migrate(migrations);
    await assertMemoryRuntimeReader(t, db, { kind: "sqlite", sqlitePath: path.join(dir, "agent-studio.db") },
      { kind: "sqlite", sqlitePath: "/different-untrusted-path" });
  } finally { await closeMemoryRuntime(db); await db.close(); await rm(dir, { recursive: true, force: true }); }
});
