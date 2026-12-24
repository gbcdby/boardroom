<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { RouterLink, RouterView, useRoute, useRouter } from "vue-router";
import AppIcon from "./components/AppIcon.vue";
import ToastHost from "./components/ToastHost.vue";
import SidebarNavigation from "./components/SidebarNavigation.vue";
import { projectPath, useCurrentProject, workbenchScopeMatches } from "./composables/useCurrentProject.ts";
import { providePendingReviewDecisions } from "./composables/pendingReviewDecisions.ts";
const route = useRoute();
const router = useRouter();
const context = useCurrentProject();
providePendingReviewDecisions(context, computed(() => route.name === "home" && workbenchScopeMatches(route, context.currentProjectId.value)));
const { projects, currentProjectId, currentProject, loading: projectsLoading, error: projectError, notice: projectNotice } = context;
const menuOpen = ref(false);
const menuButton = ref<HTMLButtonElement | null>(null);
const projectContextVisible = computed(() => typeof route.params["projectId"] === "string" && typeof route.meta["projectSection"] === "string");
const sections = [
  { key: "overview", label: "概览", icon: "grid" }, { key: "tasks", label: "任务与评审", icon: "grid" },
  { key: "chat", label: "讨论", icon: "message" }, { key: "members", label: "成员", icon: "people" },
  { key: "knowledge", label: "知识", icon: "layers" }, { key: "settings", label: "设置", icon: "settings" },
];
const currentPage = computed(() => typeof route.meta["title"] === "string" ? route.meta["title"] : "协作总览");
const designChrome = computed<{ trail: [string, string]; marker: string; markerShort: string } | null>(() => {
  const marker = "原型 v2 · 示例数据";
  switch (String(route.name ?? "")) {
    case "home": return { trail: ["工作台", "Boardroom"], marker: "真实数据 · 当前项目", markerShort: "真实数据" };
    case "demo-p04": return { trail: ["Boardroom", "界面升级小组"], marker, markerShort: "示例数据" };
    case "demo-p05": return { trail: ["协作配置", "MCP"], marker, markerShort: "示例数据" };
    case "prototype-index": return { trail: ["工作台", "原型浏览"], marker, markerShort: "示例数据" };
    default: return null;
  }
});
async function selectProject(event: Event): Promise<void> {
  const control = event.target as HTMLSelectElement;
  await context.selectProject(control.value);
  control.value = currentProjectId.value ?? "";
}
async function retryProjects(): Promise<void> {
  await context.refreshProjects();
  if (!projectError.value) await router.replace({ path: route.path, query: route.query, hash: route.hash, force: true });
}
function closeMenu(): void {
  if (!menuOpen.value) return;
  menuOpen.value = false;
  void nextTick(() => menuButton.value?.focus());
}
watch(currentPage, (title) => { document.title = `${title} · Agent Studio`; }, { immediate: true });
watch(() => route.path, async () => {
  menuOpen.value = false;
  await nextTick();
  const heading = document.querySelector<HTMLElement>("main h1");
  if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
});
</script>

<template>
  <a class="skip-link" href="#main-content">跳到主要内容</a>
  <div class="layout collab-layout" :class="{ 'design-demo': designChrome }" @keydown.esc="closeMenu">
    <header class="workspace-topbar" :class="{ 'global-page': !projectContextVisible, 'design-topbar': designChrome }"><button ref="menuButton" type="button" class="menu-toggle" :aria-expanded="menuOpen" aria-controls="main-navigation" :aria-label="menuOpen ? '收起导航' : '展开导航'" @click="menuOpen = !menuOpen"><AppIcon :name="menuOpen ? 'close' : 'menu'" :size="21" /></button><nav v-if="designChrome" class="demo-breadcrumb" aria-label="当前位置"><span>{{ designChrome.trail[0] }}</span><span aria-hidden="true"> / </span><strong>{{ designChrome.trail[1] }}</strong></nav><span v-else class="current-page">{{ currentPage }}</span><label v-if="projectContextVisible" class="workspace-project"><span>当前项目</span><select :value="currentProjectId ?? ''" :disabled="projectsLoading || projects.length === 0" data-testid="current-project" @change="selectProject"><option v-if="currentProjectId === null" value="" disabled>{{ projectsLoading ? '正在加载…' : '选择项目' }}</option><option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}{{ project.archivedAt ? ' · 已归档' : '' }}</option></select></label><span v-if="designChrome" class="demo-marker">{{ designChrome.marker }}</span><span v-if="designChrome" class="demo-marker-short">{{ designChrome.markerShort }}</span><span v-else class="local-label"><AppIcon name="server" :size="15" />本地运行</span></header>
    <aside class="sidebar" :class="{ 'is-open': menuOpen }" aria-label="工作空间导航"><SidebarNavigation /></aside>
    <div class="workspace">
      <main id="main-content" class="content" tabindex="-1"><div v-if="projectContextVisible && projectError" class="error" role="alert">{{ projectError }} <button type="button" class="text-button" :disabled="projectsLoading" @click="retryProjects">重新加载项目</button></div><div v-if="projectContextVisible && projectNotice" class="notice" role="status" data-testid="context-notice">{{ projectNotice }} <button type="button" class="text-button" @click="context.dismissNotice">知道了</button></div><p v-if="projectContextVisible && !projectsLoading && !projectError && !currentProject" class="muted small">暂无当前项目。可在顶栏选择项目，或<RouterLink to="/projects?archived=1">查看归档项目</RouterLink>。</p><nav v-if="projectContextVisible && currentProjectId" class="project-section-nav" aria-label="项目功能"><RouterLink v-for="section in sections" :key="section.key" :to="projectPath(currentProjectId, section.key)" :class="{ selected: route.meta['projectSection'] === section.key }" :aria-current="route.meta['projectSection'] === section.key ? 'page' : undefined">{{ section.label }}</RouterLink><RouterLink class="activity-link" :to="projectPath(currentProjectId, 'activity')" :class="{ selected: route.meta['projectSection'] === 'activity' }">活动与审计</RouterLink></nav><RouterView /></main>
      <footer v-if="!designChrome" class="footer">Agent Studio<span aria-hidden="true"> · </span>让协作井然有序</footer>
    </div>
  </div>
  <ToastHost />
</template>

<style>
.layout.collab-layout { grid-template-columns: 290px minmax(0, 1fr); }
.layout.collab-layout .sidebar { padding: 22px 8px 8px; }.collab-layout .content { max-width: 1440px; padding-top: 28px; }.collab-layout .workspace-topbar { min-height: 64px; }
.collab-layout.design-demo .content { padding-top: 14px; }
.collab-layout.design-demo .workspace-topbar { min-height: 50px; padding: 8px 28px; border-bottom: 0; background: var(--bg); font-size: 1rem; }
.collab-layout.design-demo .real-data-fold, .collab-layout.design-demo .service-details { display: none; }
.demo-breadcrumb { display: flex; align-items: center; gap: 8px; color: var(--muted); white-space: nowrap; font-size: 1rem; }.demo-breadcrumb strong { color: var(--fg); font-weight: 600; }
.demo-marker { margin-left: auto; color: var(--muted); white-space: nowrap; font-size: .9rem; }.demo-marker-short { display: none; margin-left: auto; color: var(--muted); white-space: nowrap; font-size: .78rem; }
.project-section-nav { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: -4px 0 28px; padding-bottom: 14px; border-bottom: 1px solid var(--border); }.project-section-nav a { display: inline-flex; align-items: center; min-height: 38px; padding: 7px 13px; border-radius: 8px; color: var(--muted); font-size: .86rem; }.project-section-nav a.selected { color: var(--accent); background: var(--accent-soft); font-weight: 600; box-shadow: inset 0 -2px var(--accent); }.project-section-nav .activity-link { margin-left: auto; font-size: .8rem; }
@media (max-width: 1050px) { .layout.collab-layout { grid-template-columns: 250px minmax(0, 1fr); }.collab-layout .content { padding-inline: 24px; } }
@media (max-width: 760px) { .layout.collab-layout { display: flex; }.collab-layout .sidebar { display: none; padding: 20px 12px; }.collab-layout .sidebar.is-open { display: flex; border-bottom: 1px solid var(--border); }.collab-layout .sidebar.is-open .nav { display: flex; padding: 0; border: 0; }.collab-layout .content { padding: 20px 16px 32px; }.collab-layout.design-demo .content { padding-top: 12px; }.collab-layout.design-demo .workspace-topbar { padding-inline: 16px; }.project-section-nav { gap: 3px; margin-bottom: 22px; }.project-section-nav a { min-height: 44px; padding-inline: 10px; }.project-section-nav .activity-link { margin-left: 0; }.collab-layout .sidebar-search { display: block; } }
@media (max-width: 500px) { .demo-breadcrumb { min-width: 0; overflow: hidden; text-overflow: ellipsis; }.demo-marker { display: none; }.demo-marker-short { display: inline; } }
</style>
