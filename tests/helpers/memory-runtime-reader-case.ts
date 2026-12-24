import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { DbDriver } from "../../src/server/db/driver.ts";
import { createRepositories } from "../../src/server/db/repositories.ts";
import { registerMemoryRuntime, getMemoryRuntime, closeMemoryRuntime } from "../../src/server/memory/runtime.ts";
import type { MemoryDatabaseDescriptor } from "../../src/server/memory/injection-reader.ts";

export async function assertMemoryRuntimeReader(t: TestContext, db: DbDriver, database: MemoryDatabaseDescriptor, conflictingDatabase: MemoryDatabaseDescriptor) {
  const repos = createRepositories(db);
  const project = await repos.projects.create({ name: "注入资源" });
  const agent = await repos.agents.create({ displayName: "自己", hostType: "other" });
  const member = await repos.members.create({ projectId: project.id, agentId: agent.id, kind: "agent", displayName: agent.displayName });
  await repos.memory.insertHead({ id: "global-head", key: { scope: "global", projectId: null, agentId: agent.id },
    version: 1, markdown: "仅属于这个 Agent", byteLength: Buffer.byteLength("仅属于这个 Agent"), source: "agent",
    updatedAt: new Date().toISOString(), updatedBy: { kind: "agent", actorId: member.id, agentId: agent.id, displayName: agent.displayName } });
  registerMemoryRuntime(db, { database });
  const first = getMemoryRuntime(db), second = getMemoryRuntime(db);
  assert.equal(first.reader, second.reader);
  assert.throws(() => registerMemoryRuntime(db, { database: conflictingDatabase }), /already_configured/);
  const input = { memberId: member.id, projectId: project.id, membershipRevision: member.membershipRevision, bindingGeneration: "trusted-binding" };
  // 此处验装配与真实读取；500/1000ms、熔断及迟到回复由 memory-reader.test.ts 使用真实时钟验。
  // 仅冻结本次读取的父进程 timer，避免功能断言依赖 CI 冷启动速度；IPC 与子进程仍真实运行。
  const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout;
  let guard: ReturnType<typeof setTimeout> | undefined;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const result = await Promise.race([
      second.reader.readOwn(input),
      new Promise<never>((_resolve, reject) => {
        guard = schedule(() => reject(new Error("真实只读 reader 在功能测试 5 秒真实等待上限内未返回")), 5000);
      }),
    ]);
    assert.equal(result.state, "available", JSON.stringify(result.errors));
    assert.equal(result.entries[0]?.markdown, "仅属于这个 Agent");
  } finally {
    if (guard) cancel(guard);
    // 无论读取成功、报错或触及真实上限，关闭阶段都恢复生产的真实终止保护。
    t.mock.timers.reset();
  }
  await closeMemoryRuntime(db);
  const closed = await first.reader.readOwn(input);
  assert.equal(closed.state, "unavailable");
  assert.deepEqual(closed.entries, []);
  assert.deepEqual((await getMemoryRuntime(db).reader.readOwn(input)).entries, []);
  await closeMemoryRuntime(db);
}
