import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryHistory, createRouter } from "vue-router";

const moduleUrl = new URL("../src/web/src/composables/useCurrentProject.ts", import.meta.url).href;
const projects = [
  { id: "alpha", name: "项目甲", archivedAt: null },
  { id: "beta", name: "项目乙", archivedAt: null },
  { id: "archive", name: "已归档项目", archivedAt: "2026-11-10T10:00:00Z" },
];

async function context(options: Record<string, unknown> = {}) {
  const { createCurrentProjectContext } = await import(moduleUrl);
  return createCurrentProjectContext({ loadProjects: async () => projects, ...options });
}

function navigation(store: any) {
  const component = { render: () => null };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", component },
    { path: "/projects", component },
    { path: "/runtimes", component },
    ...["overview", "org", "status", "audit", "members", "tasks", "memory", "knowledge", "activity", "settings"].map((section) => ({
      path: `/projects/:projectId/${section}`, component, meta: { projectSection: section },
    })),
    { path: "/projects/:projectId/chat/:groupId?", component, meta: { projectSection: "chat" } },
    { path: "/projects/:projectId/tasks/:taskId", component, meta: { projectSection: "tasks" } },
    ...["chat", "status", "org", "audit", "members", "tasks", "memory", "groups"].map((section) => ({
      path: `/${section}`, component, meta: { projectSection: section },
    })),
  ] });
  store.installRouter(router);
  return router;
}

test("共享项目：显式 URL 优先于记忆，并将旧群聊深链 replace 为规范路由", async () => {
  const storage = new Map([["agent-studio:lastProjectId", "alpha"]]);
  const store = await context({ storage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  const router = navigation(store);
  await router.push("/chat?projectId=beta&groupId=group-b&focus=latest");
  assert.equal(router.currentRoute.value.path, "/projects/beta/chat/group-b");
  assert.equal(router.currentRoute.value.query.focus, "latest");
  assert.equal(router.currentRoute.value.query.projectId, undefined);
  assert.equal(store.currentProjectId.value, "beta");
  assert.equal(storage.get("agent-studio:lastProjectId"), "beta");
  await router.push("/org");
  assert.equal(router.currentRoute.value.path, "/projects/beta/members");
  assert.equal(router.currentRoute.value.query.tab, "organization");
  store.dispose();
});

test("共享项目：取消切换不修改 URL、项目代次或草稿，确认后恰好重置一次", async () => {
  let confirmed = false;
  let draft = "尚未保存的内容";
  let resets = 0;
  const store = await context({ confirmDiscard: () => confirmed });
  const router = navigation(store);
  await router.push("/projects/alpha/tasks");
  store.registerDraft({ isDirty: () => draft !== "", reset: () => { draft = ""; resets++; } });
  const generation = store.generation.value;
  assert.equal(await store.selectProject("beta"), false);
  assert.equal(store.currentProjectId.value, "alpha");
  assert.equal(router.currentRoute.value.path, "/projects/alpha/tasks");
  assert.equal(store.generation.value, generation);
  assert.equal(draft, "尚未保存的内容");
  assert.equal(resets, 0);
  confirmed = true;
  assert.equal(await store.selectProject("beta"), true);
  assert.equal(router.currentRoute.value.path, "/projects/beta/tasks");
  assert.equal(store.currentProjectId.value, "beta");
  assert.equal(store.generation.value, generation + 1);
  assert.equal(resets, 1);
  store.dispose();
});

test("共享项目：无效 URL 有回退提示，归档显式链接只读，全归档不自动选中", async () => {
  const store = await context();
  const router = navigation(store);
  await router.push("/projects/missing/status");
  assert.equal(router.currentRoute.value.path, "/projects/alpha/members");
  assert.equal(router.currentRoute.value.query.tab, "status");
  assert.match(store.notice.value, /项目不存在或无权访问，已切换到项目甲/);
  await router.push("/projects/archive/tasks");
  assert.equal(store.readonly.value, true);
  assert.equal(store.currentProjectId.value, "archive");
  store.dispose();
  const archived = await context({ loadProjects: async () => [projects[2]], storage: { getItem: () => "archive", setItem() {} } });
  const emptyRouter = navigation(archived);
  await emptyRouter.push("/tasks");
  assert.equal(archived.currentProjectId.value, null);
  assert.equal(emptyRouter.currentRoute.value.path, "/projects");
  archived.dispose();
});

test("共享项目：路由前进后退也受草稿保护，任务详情切项目返回目标任务板", async () => {
  let confirmed = true;
  let dirty = false;
  const store = await context({ confirmDiscard: () => confirmed });
  const router = navigation(store);
  await router.push("/projects/alpha/tasks/task-a");
  store.registerDraft({ isDirty: () => dirty, reset: () => { dirty = false; } });
  dirty = true;
  confirmed = false;
  await router.push("/projects/beta/tasks");
  assert.equal(router.currentRoute.value.path, "/projects/alpha/tasks/task-a");
  assert.equal(store.currentProjectId.value, "alpha");
  confirmed = true;
  await store.selectProject("beta");
  assert.equal(router.currentRoute.value.path, "/projects/beta/tasks");
  store.dispose();
});

test("共享项目：浏览器 localStorage 属性读取抛错时仍可进入全局页并切换项目", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let reads = 0;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { reads++; throw new Error("SecurityError: storage is unavailable"); } });
  let store: any;
  try {
    store = await context();
    const router = navigation(store);
    await router.push("/projects");
    assert.equal(router.currentRoute.value.path, "/projects");
    assert.equal(store.error.value, null);
    assert.equal(await store.selectProject("beta"), true);
    assert.equal(router.currentRoute.value.path, "/projects/beta/overview");
    assert.equal(store.currentProjectId.value, "beta");
    assert.ok(reads > 0, "必须实际覆盖会抛错的浏览器属性 getter");
  } finally {
    store?.dispose();
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("工作台单项目范围保留可回退/前进深链、旧 projectId 路由兼容和原子项目代次", async () => {
  const { watch } = await import("vue");
  const store = await context();
  const router = navigation(store);
  await router.push("/?view=tasks");
  assert.equal(router.currentRoute.value.path, "/");
  assert.equal(router.currentRoute.value.query.scopeProjectId, "alpha");
  assert.equal(router.currentRoute.value.query.view, "tasks");
  assert.equal(store.currentProjectId.value, "alpha");
  const start = store.generation.value;
  const observed: [string | null, number][] = [];
  const stop = watch([store.currentProjectId, store.generation], ([id, generation]) => observed.push([id, generation]), { flush: "sync" });
  assert.equal(await store.selectWorkbenchProject("beta"), true);
  assert.equal(router.currentRoute.value.path, "/");
  assert.equal(router.currentRoute.value.query.scopeProjectId, "beta");
  assert.equal(router.currentRoute.value.query.view, "tasks");
  assert.deepEqual(observed, [["beta", start + 1]], "不向同步消费者发出旧项目+新代次或新项目+旧代次的瞬态");
  const navigateHistory = (action: () => void) => new Promise<void>(resolve => {
    const off = router.afterEach(() => { off(); resolve(); }); action();
  });
  await navigateHistory(() => router.back());
  assert.equal(store.currentProjectId.value, "alpha");
  assert.equal(router.currentRoute.value.query.scopeProjectId, "alpha");
  await navigateHistory(() => router.forward());
  assert.equal(store.currentProjectId.value, "beta");
  assert.equal(router.currentRoute.value.query.scopeProjectId, "beta");
  await router.push("/?projectId=alpha&view=tasks");
  assert.equal(router.currentRoute.value.path, "/projects/alpha/overview");
  assert.equal(router.currentRoute.value.query.projectId, undefined);
  assert.equal(router.currentRoute.value.query.view, "tasks");
  assert.equal(await store.selectProject("beta"), true);
  assert.equal(router.currentRoute.value.path, "/projects/beta/overview");
  stop(); store.dispose();
});

test("工作台无权/失效/归档显式范围和取消确认均由已有项目上下文处理", async () => {
  let available = [...projects], confirmed = false, draft = false;
  const store = await context({ loadProjects: async () => available, confirmDiscard: () => confirmed });
  const router = navigation(store);
  await router.push("/?scopeProjectId=unknown");
  assert.equal(router.currentRoute.value.path, "/");
  assert.equal(router.currentRoute.value.query.scopeProjectId, "alpha");
  assert.match(store.notice.value, /不存在或无权访问/);
  await router.push("/?scopeProjectId=alpha&scopeProjectId=beta");
  assert.equal(router.currentRoute.value.query.scopeProjectId, "alpha");
  assert.match(store.notice.value, /范围无效/);
  store.registerDraft({ isDirty: () => draft, reset: () => { draft = false; } });
  draft = true; const generation = store.generation.value;
  assert.equal(await store.selectWorkbenchProject("beta"), false);
  assert.equal(store.currentProjectId.value, "alpha"); assert.equal(store.generation.value, generation); assert.equal(draft, true);
  assert.equal(await store.selectWorkbenchProject("unknown"), false);
  confirmed = true;
  assert.equal(await store.selectWorkbenchProject("beta"), true);
  assert.equal(draft, false);
  available = available.filter(project => project.id !== "beta");
  await store.refreshProjects();
  assert.equal(router.currentRoute.value.path, "/");
  assert.equal(router.currentRoute.value.query.scopeProjectId, "alpha");
  assert.equal(store.currentProjectId.value, "alpha");
  assert.equal(await store.selectWorkbenchProject("beta"), false);
  await router.push("/?scopeProjectId=archive");
  assert.equal(store.currentProjectId.value, "archive"); assert.equal(store.readonly.value, true);
  available = [];
  await store.refreshProjects();
  assert.equal(router.currentRoute.value.path, "/");
  assert.equal(router.currentRoute.value.query.scopeProjectId, undefined);
  assert.equal(store.currentProjectId.value, null);
  store.dispose();
});

test("工作台当前项目不可读且草稿拒绝离开时不谎报切换、不发起不可读项目请求", async () => {
  const { watch } = await import("vue");
  const { workbenchScopeMatches } = await import(moduleUrl);
  let available = [...projects], confirmed = false, dirty = true, resets = 0;
  const store = await context({ loadProjects: async () => available, confirmDiscard: () => confirmed });
  const router = navigation(store);
  await router.push("/?scopeProjectId=alpha");
  store.registerDraft({ isDirty: () => dirty, reset: () => { resets++; dirty = false; } });
  const start = store.generation.value;
  // Same admitted scope predicate as Home's real graph reads.
  const reads: string[] = [];
  const stop = watch(() => store.currentProject.value && workbenchScopeMatches(router.currentRoute.value, store.currentProjectId.value)
    ? store.currentProjectId.value : null, id => { if (id) reads.push(id); }, { flush: "sync" });
  available = [projects[1]!, projects[2]!];
  await store.refreshProjects();
  assert.equal(router.currentRoute.value.query.scopeProjectId, "alpha");
  assert.equal(store.currentProjectId.value, "alpha");
  assert.equal(store.currentProject.value, null);
  assert.equal(store.generation.value, start);
  assert.equal(dirty, true);
  assert.equal(resets, 0);
  assert.deepEqual(reads, []);
  assert.match(store.notice.value, /不再可读.*未切换/);
  assert.doesNotMatch(store.notice.value, /已切换/);
  confirmed = true;
  await store.refreshProjects();
  assert.equal(router.currentRoute.value.query.scopeProjectId, "beta");
  assert.equal(store.currentProjectId.value, "beta");
  assert.equal(store.currentProject.value.id, "beta");
  assert.equal(store.generation.value, start + 1);
  assert.equal(resets, 1);
  assert.equal(dirty, false);
  assert.deepEqual(reads, ["beta"]);
  assert.match(store.notice.value, /已切换到项目乙/);
  stop(); store.dispose();
});

test("工作台被撤销范围的迟到替换不能覆盖已确认的新导航提示", async () => {
  let available = [...projects];
  const store = await context({ loadProjects: async () => available });
  const router = navigation(store);
  await router.push("/?scopeProjectId=alpha");
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const deferred = new Promise<void>(resolve => { release = resolve; });
  const unregister = router.beforeResolve(async to => {
    if (to.query.scopeProjectId === "beta") { entered(); await deferred; }
  });
  available = [projects[1]!, projects[2]!];
  const refresh = store.refreshProjects();
  await blocked;
  await router.push("/?scopeProjectId=archive");
  store.announce("新导航提示");
  release();
  await refresh;
  assert.equal(router.currentRoute.value.query.scopeProjectId, "archive");
  assert.equal(store.currentProjectId.value, "archive");
  assert.equal(store.notice.value, "新导航提示");
  unregister(); store.dispose();
});
