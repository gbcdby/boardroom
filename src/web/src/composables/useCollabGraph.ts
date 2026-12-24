/**
 * 协作关系图读模型（#177 S6-T6 的本机真实数据最小切片）。
 *
 * 只消费 main 已有的真实只读 API：projects / org / members / groups /
 * participants / member-statuses / messages。不写业务状态、不伪造关系、
 * 不引入示例节点。空数据就是空图——任何边都来自真实来源。
 * 纯投影逻辑见 collabGraphProjection.ts，便于脱离 Vue 做定向测试。
 */
import { computed, ref } from "vue";
import { createGraphRefreshCoordinator, graphMessageHint, type GraphRefreshClock } from "./collabGraphRefresh.ts";
import { api } from "../api/client.ts";
import { tasksApi } from "../api/tasks.ts";
import { runtimeApi } from "../api/runtimes.ts";
import {
  buildCollabGraphSnapshot, emptyCollabGraph,
  type CollabGraph, type GraphNode, type GraphGroup, type MessageEdge,
  type ConversationMessage, type GroupConversation, type TaskFlowItem,
  type RoleCapability, type RuntimeCapability, type RecentActivity,
} from "./collabGraphProjection.ts";

export type {
  CollabGraph, GraphNode, GraphGroup, MessageEdge, ConversationMessage,
  GroupConversation, TaskFlowItem, RoleCapability, RuntimeCapability, RecentActivity,
};

/** The only source of graph facts remains the existing authorized HTTP snapshot. */
export function useCollabGraph(options: { clock?: GraphRefreshClock; visible?: boolean } = {}) {
  const graph = ref<CollabGraph>(emptyCollabGraph());
  const pending = ref(false), accepted = ref(false);
  const loading = computed(() => pending.value && !accepted.value);
  const refreshing = computed(() => pending.value && accepted.value);
  const error = ref<string | null>(null);
  const lastSuccessAt = ref<number | null>(null);
  let groupIds = new Set<string>();

  function reset(): void {
    accepted.value = false; groupIds = new Set(); error.value = null; lastSuccessAt.value = null;
    graph.value = emptyCollabGraph();
  }
  function failed(): void {
    reset(); error.value = "当前项目关系图暂不可读，请重试。";
  }
  const refresh = createGraphRefreshCoordinator({
    ...options, reset, failed, pending: value => { pending.value = value; },
    async read({ projectId: id }, current, signal) {
      const [projectResult, orgResult, groupsResult, membersResult, statusesResult, tasksResult, runtimeResult] = await Promise.all([
        api.listProjects({ includeArchived: true }, signal),
        api.getOrg(id, signal),
        api.listGroups(id, { includeArchived: false }, signal),
        api.listMembers(id, signal),
        api.listMemberStatuses(id, signal),
        tasksApi.list(id, signal),
        runtimeApi.list(signal),
      ]);
      if (!current()) return;
      const project = projectResult.projects.find(item => item.id === id);
      const groups = groupsResult.groups;
      if (!project || groups.some(group => group.projectId !== id || group.archivedAt !== null)
        || new Set(groups.map(group => group.id)).size !== groups.length
        || (project.manager && project.manager.projectId !== id)
        || orgResult.nodes.some(node => node.projectId !== id)
        || membersResult.members.some(member => member.projectId !== id)
        || statusesResult.memberStatuses.some(status => status.projectId !== id)
        || tasksResult.tasks.some(task => task.projectId !== id)) throw new Error("当前项目快照范围不一致。");
      // No request uses a WebSocket-supplied ID. Only authorized, current project groups returned by GET.
      const groupData = await Promise.all(groups.map(async group => {
        const { participants } = await api.listParticipants(group.id, signal);
        if (!current()) return null;
        const { messages } = await api.listMessages(group.id, signal);
        if (participants.some(member => member.projectId !== id) || messages.some(message => message.groupId !== group.id)) {
          throw new Error("当前群快照范围不一致。");
        }
        return { group, participants, messages };
      }));
      if (!current()) return;
      const complete = groupData.filter(item => item !== null);
      if (complete.length !== groups.length) return;
      const next = buildCollabGraphSnapshot({
        project, org: orgResult, groups, members: membersResult.members,
        participantsByGroup: new Map(complete.map(({ group, participants }) => [group.id, participants])),
        memberStatuses: statusesResult.memberStatuses,
        messagesByGroup: new Map(complete.map(({ group, messages }) => [group.id, messages])),
        tasks: tasksResult.tasks, runtimeViews: runtimeResult.runtimes,
      });
      groupIds = new Set(groups.map(group => group.id));
      graph.value = next; accepted.value = true; error.value = null; lastSuccessAt.value = Date.now();
    },
  });
  function hint(raw: unknown): void {
    if (accepted.value && graphMessageHint(raw, groupIds)) refresh.request();
  }
  return { graph, loading, refreshing, error, accepted, lastSuccessAt, load: refresh.request,
    setScope: refresh.setScope, setVisible: refresh.setVisible, reconnect: refresh.reconnect,
    disconnect: () => { refresh.disconnect(); if (!accepted.value && !error.value) refresh.request(); },
    dispose: refresh.dispose, hint };
}
