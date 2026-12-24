import { computed, getCurrentInstance, getCurrentScope, inject, onScopeDispose, readonly, ref, type InjectionKey } from "vue";
import type { RouteLocationNormalized, RouteLocationRaw, Router } from "vue-router";
import { api, type ProjectDto } from "../api/client.ts";

const STORAGE_KEY = "agent-studio:lastProjectId";
interface ProjectStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
export interface ProjectDraft { isDirty(): boolean; reset(): void }
interface ContextOptions {
  loadProjects?: () => Promise<ProjectDto[]>;
  storage?: ProjectStorage | null;
  confirmDiscard?: (message: string) => boolean;
}

// Home 的单项目读视图使用独立 query；历史 /?projectId=... 仍规范化到项目概览。
function workbenchRoute(route: Pick<RouteLocationNormalized, "path" | "query">): boolean {
  return route.path === "/" && !Object.hasOwn(route.query, "projectId");
}
export function workbenchScopeMatches(route: Pick<RouteLocationNormalized, "path" | "query">, projectId: string | null): boolean {
  return route.path === "/" && (route.query["scopeProjectId"] === undefined ||
    (typeof route.query["scopeProjectId"] === "string" && route.query["scopeProjectId"] === projectId));
}

export function projectPath(projectId: string, section = "overview", itemId?: string): string {
  return `/projects/${encodeURIComponent(projectId)}/${section}${itemId ? `/${encodeURIComponent(itemId)}` : ""}`;
}

/** 唯一项目状态源。路由确认后才提交选择，取消不会提前释放旧页面的草稿与订阅。 */
export function createCurrentProjectContext(options: ContextOptions = {}) {
  const projects = ref<ProjectDto[]>([]);
  // ID 与代次一次提交，避免 sync 的读模型观察到交叉组合并发出旧项目读取。
  const selection = ref<{ id: string | null; generation: number }>({ id: null, generation: 0 });
  const currentProjectId = computed(() => selection.value.id);
  const generation = computed(() => selection.value.generation);
  const currentProject = computed(() => projects.value.find((project) => project.id === currentProjectId.value) ?? null);
  const readOnly = computed(() => currentProject.value?.archivedAt != null);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const notice = ref<string | null>(null);
  const drafts = new Set<ProjectDraft>();
  const cleanups: Array<() => void> = [];
  const redirectNotices = new Map<string, string>();
  let ready = false;
  let request = 0;
  let pending: Promise<void> | null = null;
  let router: Router | null = null;
  let storage: ProjectStorage | null = options.storage ?? null;
  if (options.storage === undefined) {
    try { if (typeof localStorage !== "undefined") storage = localStorage; } catch { /* 属性 getter 也可能被浏览器禁用；URL 导航仍可用。 */ }
  }
  let remembered: string | null = null;
  try { remembered = storage?.getItem(STORAGE_KEY) ?? null; } catch { /* 存储不是可用性的前提。 */ }
  const confirmDiscard = options.confirmDiscard ?? ((message: string) => typeof window === "undefined" || window.confirm(message));
  const loadProjects = options.loadProjects ?? (async () => (await api.listProjects({ includeArchived: true })).projects);

  function fallback(): string | null {
    return projects.value.find((project) => project.id === remembered && project.archivedAt === null)?.id
      ?? projects.value.find((project) => project.archivedAt === null)?.id ?? null;
  }

  function resolveSelection(explicit?: string): { id: string | null; warning: string | null } {
    if (explicit && projects.value.some((project) => project.id === explicit)) return { id: explicit, warning: null };
    if (!explicit && projects.value.some((project) => project.id === currentProjectId.value)) return { id: currentProjectId.value, warning: null };
    const id = fallback();
    return {
      id,
      warning: explicit ? (id ? `项目不存在或无权访问，已切换到${projects.value.find((project) => project.id === id)!.name}。` : "项目不存在或无权访问，请选择或创建项目。") : null,
    };
  }

  function resetDrafts(): void { for (const draft of drafts) draft.reset(); }
  function mayLeave(): boolean {
    return ![...drafts].some((draft) => draft.isDirty()) || confirmDiscard("当前页面有未保存的内容。离开后将丢弃这些内容，是否继续？");
  }
  function commit(id: string | null): void {
    if (id === currentProjectId.value) return;
    selection.value = { id, generation: generation.value + 1 };
    if (id) {
      remembered = id;
      try { storage?.setItem(STORAGE_KEY, id); } catch { /* 当前页状态与 URL 仍然有效。 */ }
    }
  }

  async function refreshProjects(): Promise<void> {
    const version = ++request;
    loading.value = true;
    error.value = null;
    try {
      const result = await loadProjects();
      if (version !== request) return;
      projects.value = result;
      ready = true;
      if (currentProjectId.value && !result.some((project) => project.id === currentProjectId.value)) {
        const next = fallback();
        if (router) {
          const route = router.currentRoute.value;
          if (workbenchRoute(route)) {
            const revokedId = currentProjectId.value;
            const revokedGeneration = generation.value;
            const query = { ...route.query, scopeProjectId: next ?? undefined };
            const target = { path: "/", query, hash: route.hash };
            const targetPath = router.resolve(target).fullPath;
            const failure = await router.replace(target);
            if (version !== request) return;
            const actual = router.currentRoute.value;
            if (!failure && actual.fullPath === targetPath && currentProjectId.value === next
              && generation.value === revokedGeneration + 1 && (next === null || currentProject.value?.id === next)) {
              notice.value = next ? `当前项目不再可读，已切换到${currentProject.value!.name}。` : "当前没有可选择的项目。";
            } else if (actual.fullPath === route.fullPath && currentProjectId.value === revokedId
              && generation.value === revokedGeneration && !currentProject.value) {
              notice.value = next ? "当前项目不再可读，未切换；请选择可读项目。" : "当前项目不再可读，未切换；当前没有可选择的项目。";
            }
          } else await router.replace(next ? projectPath(next) : "/projects");
        } else if (mayLeave()) { resetDrafts(); commit(next); }
      } else if (currentProjectId.value === null && router && router.currentRoute.value.matched.length > 0) {
        const route = router.currentRoute.value;
        await router.replace({ path: route.path, query: route.query, hash: route.hash, force: true });
      }
    } catch (err) {
      if (version === request) error.value = err instanceof Error ? err.message : "项目读取失败，请重试。";
    } finally {
      if (version === request) loading.value = false;
    }
  }

  async function ensureProjects(): Promise<void> {
    if (ready) return;
    if (!pending) pending = refreshProjects().finally(() => { pending = null; });
    await pending;
  }

  function requestedProject(route: RouteLocationNormalized): string | undefined {
    const value = route.params["projectId"] ?? route.query["projectId"] ?? (workbenchRoute(route) ? route.query["scopeProjectId"] : undefined);
    return typeof value === "string" && value ? value : undefined;
  }

  function installRouter(nextRouter: Router): void {
    router = nextRouter;
    cleanups.push(router.beforeEach(async (to, from) => {
      await ensureProjects();
      if (error.value) return from.matched.length === 0 || to.fullPath === from.fullPath || mayLeave();
      const explicit = requestedProject(to);
      const choice = resolveSelection(explicit);
      const home = workbenchRoute(to);
      if (home) {
        const raw = to.query["scopeProjectId"];
        const malformed = raw !== undefined && (typeof raw !== "string" || !raw);
        // Pin even the initial remembered project before entering Home so the
        // previous entry remains the previous project on browser Back/Forward.
        if (raw !== (choice.id ?? undefined)) {
          const query = { ...to.query, scopeProjectId: choice.id ?? undefined };
          const target = { path: "/", query, hash: to.hash, replace: true };
          const fullPath = nextRouter.resolve(target).fullPath;
          const warning = malformed ? "工作台项目范围无效，请选择当前可读项目。" : choice.warning;
          if (warning) {
            if (fullPath === from.fullPath) notice.value = warning;
            else redirectNotices.set(fullPath, warning);
          }
          if (fullPath !== to.fullPath) return target;
        }
      }
      const legacySection = typeof to.meta["projectSection"] === "string" ? to.meta["projectSection"] : (!home && ["/projects", "/"].includes(to.path) && explicit ? "overview" : null);
      const section = legacySection === "org" || legacySection === "status" ? "members"
        : legacySection === "audit" ? "activity" : legacySection === "memory" ? "knowledge"
        : legacySection === "groups" ? "chat" : legacySection;
      if (section) {
        const query = { ...to.query };
        delete query["projectId"];
        delete query["scopeProjectId"];
        if (legacySection === "org") query["tab"] = "organization";
        if (legacySection === "status") query["tab"] = "status";
        // 可选路径参数缺省时 Vue Router 给出空字符串，仍须兼容旧 query 深链。
        const pathGroup = to.params["groupId"];
        const group = typeof pathGroup === "string" && pathGroup.length > 0 ? pathGroup : query["groupId"];
        const item = section === "chat" ? group : to.params["taskId"];
        if (section === "chat") delete query["groupId"];
        const target = { path: choice.id ? projectPath(choice.id, section, typeof item === "string" ? item : undefined) : "/projects", query, hash: to.hash, replace: true };
        const fullPath = nextRouter.resolve(target).fullPath;
        if (choice.warning) redirectNotices.set(fullPath, choice.warning);
        if (fullPath !== to.fullPath) return target;
      } else if (choice.warning) {
        const target = { path: to.path, query: { ...to.query, projectId: choice.id ?? undefined }, hash: to.hash, replace: true };
        const fullPath = nextRouter.resolve(target).fullPath;
        redirectNotices.set(fullPath, choice.warning);
        if (fullPath !== to.fullPath) return target;
      }
      if (from.matched.length > 0 && to.fullPath !== from.fullPath && !mayLeave()) {
        redirectNotices.clear();
        return false;
      }
      return true;
    }));
    cleanups.push(router.afterEach((to, from, failure) => {
      if (failure || !ready) return;
      if (to.fullPath !== from.fullPath) resetDrafts();
      commit(resolveSelection(requestedProject(to)).id);
      const warning = redirectNotices.get(to.fullPath);
      if (warning) notice.value = warning;
      redirectNotices.clear();
    }));
  }

  async function selectProject(id: string): Promise<boolean> {
    await ensureProjects();
    if (!projects.value.some((project) => project.id === id)) return false;
    if (id === currentProjectId.value) return true;
    if (!router) {
      if (!mayLeave()) return false;
      resetDrafts(); commit(id); return true;
    }
    const current = router.currentRoute.value;
    const section = typeof current.meta["projectSection"] === "string" ? current.meta["projectSection"] : "overview";
    const query = { ...current.query };
    for (const key of ["projectId", "scopeProjectId", "groupId", "taskId", "agentId", "memberId", "conversationId", "scope"]) delete query[key];
    const target: RouteLocationRaw = ["/runtimes", "/collaboration/connections"].includes(current.path)
      ? { path: "/collaboration/connections", query: { ...query, projectId: id } }
      : { path: projectPath(id, section), query };
    await router.push(target);
    return currentProjectId.value === id;
  }

  /** Explicit workbench-only selection; existing project navigation stays unchanged. */
  async function selectWorkbenchProject(id: string): Promise<boolean> {
    await ensureProjects();
    if (!router || !workbenchRoute(router.currentRoute.value) || loading.value || error.value || !projects.value.some(project => project.id === id)) return false;
    const current = router.currentRoute.value;
    if (currentProjectId.value === id && current.query["scopeProjectId"] === id) return true;
    const query = { ...current.query };
    for (const key of ["projectId", "groupId", "taskId", "agentId", "memberId", "conversationId", "scope"]) delete query[key];
    await router.push({ path: "/", query: { ...query, scopeProjectId: id } });
    return router.currentRoute.value.path === "/" && currentProjectId.value === id && router.currentRoute.value.query["scopeProjectId"] === id;
  }

  function registerDraft(draft: ProjectDraft): () => void { drafts.add(draft); return () => drafts.delete(draft); }
  if (typeof window !== "undefined") {
    const onStorage = (event: StorageEvent) => { if (event.key === STORAGE_KEY) remembered = event.newValue; };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if ([...drafts].some((draft) => draft.isDirty())) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("beforeunload", beforeUnload);
    cleanups.push(() => { window.removeEventListener("storage", onStorage); window.removeEventListener("beforeunload", beforeUnload); });
  }

  return {
    projects: readonly(projects), currentProjectId: readonly(currentProjectId), currentProject,
    readonly: readOnly, loading: readonly(loading), error: readonly(error), notice: readonly(notice), generation: readonly(generation),
    ensureProjects, refreshProjects, selectProject, selectWorkbenchProject, registerDraft, installRouter,
    dismissNotice: () => { notice.value = null; },
    announce: (message: string) => { notice.value = message; },
    dispose: () => { request++; for (const cleanup of cleanups) cleanup(); drafts.clear(); },
  };
}

const currentProject = createCurrentProjectContext();
export type CurrentProjectContext = ReturnType<typeof createCurrentProjectContext>;
export const currentProjectKey: InjectionKey<CurrentProjectContext> = Symbol("current-project");
export function useCurrentProject() { return getCurrentInstance() ? inject(currentProjectKey, currentProject) : currentProject; }
export function useProjectDraft(isDirty: ProjectDraft["isDirty"], reset: ProjectDraft["reset"]): void {
  const unregister = useCurrentProject().registerDraft({ isDirty, reset });
  if (getCurrentScope()) onScopeDispose(unregister);
}
