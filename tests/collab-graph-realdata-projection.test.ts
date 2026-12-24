import assert from "node:assert/strict";
import test from "node:test";
import type { GroupDto, MemberDto, MemberStatusDto, MessageDto, OrgNodeDto, ProjectDto } from "../src/web/src/api/client.ts";
import type { RuntimeViewDto } from "../src/web/src/api/runtimes.ts";
import { buildCollabGraphSnapshot, toGraphCanvasData, filterGraphCanvasGroup, searchGraphMembers, filterOutsideGroupMembers } from "../src/web/src/composables/collabGraphProjection.ts";

function member(id: string, name: string, projectId = "p1"): MemberDto {
  return {
    id, projectId, agentId: `agent-${id}`, kind: "agent", displayName: name,
    role: "normal", nodeId: null, status: "active", createdAt: "2026-11-22T01:00:00.000Z", updatedAt: "2026-11-22T01:00:00.000Z",
  };
}
function group(id: string, name: string, projectId = "p1"): GroupDto {
  return { id, projectId, name, createdAt: "2026-11-22T01:00:00.000Z", updatedAt: "2026-11-22T01:00:00.000Z", archivedAt: null };
}
function orgNode(id: string, memberId: string): OrgNodeDto {
  return {
    id, projectId: "p1", parentId: null, name: "顶级主管", role: "top_manager",
    sortOrder: 0, createdAt: "2026-11-22T01:00:00.000Z", updatedAt: "2026-11-22T01:00:00.000Z",
    memberId, memberDisplayName: null,
  };
}
function message(id: string, groupId: string, senderMemberId: string, text: string, createdAt: string): MessageDto {
  return {
    id, groupId, seq: 1, senderMemberId, senderDisplayName: null, text, mentions: [],
    wakeMemberIds: [], visibleMemberIds: [], createdAt,
  };
}
function status(memberId: string): MemberStatusDto {
  return {
    memberId, projectId: "p1", displayName: null, kind: null, agentId: null, hostType: null,
    connection: "connected", state: "working", stale: false, disconnected: false,
    heartbeatTimedOut: false, heartbeatStale: false, lastHeartbeatAt: null,
    connectedAt: null, disconnectedAt: null, updatedAt: null,
  };
}

test("空项目/空群/无消息得到空图，不注入示例节点", () => {
  const graph = buildCollabGraphSnapshot({
    project: null,
    org: { nodes: [], roles: [] },
    groups: [],
    members: [],
    participantsByGroup: new Map(),
    memberStatuses: [],
    messagesByGroup: new Map(),
    tasks: [],
    runtimeViews: [] as RuntimeViewDto[],
  });
  assert.equal(graph.root, null);
  assert.equal(graph.lead, null);
  assert.deepEqual(graph.groups, []);
  assert.equal(graph.memberCount, 0);
  assert.equal(graph.messageCount, 0);
  assert.deepEqual(graph.recent, []);
  assert.deepEqual(graph.messageEdges, []);
  const canvas = toGraphCanvasData(graph);
  assert.equal(canvas.root, null);
  assert.equal(canvas.lead, null);
  assert.deepEqual(canvas.groups, []);
  assert.deepEqual(canvas.collaborations ?? [], []);
});

test("同名 Agent 在不同群保留两个真实节点，不按姓名合并", () => {
  const manager = member("manager-1", "项目负责人");
  const agentA = member("agent-same", "同名代理 Agent");
  const agentB = member("agent-other", "同名代理 Agent");
  const project: ProjectDto = {
    id: "p1", name: "项目一", createdAt: "2026-11-22T01:00:00.000Z", updatedAt: "2026-11-22T01:00:00.000Z",
    archivedAt: null, manager,
  };
  const graph = buildCollabGraphSnapshot({
    project,
    org: { nodes: [orgNode("node-1", manager.id)], roles: [] },
    groups: [group("g1", "甲群"), group("g2", "乙群")],
    members: [manager, agentA, agentB],
    participantsByGroup: new Map([["g1", [agentA]], ["g2", [agentB]]]),
    memberStatuses: [],
    messagesByGroup: new Map([["g1", []], ["g2", []]]),
    tasks: [],
    runtimeViews: [] as RuntimeViewDto[],
  });
  assert.equal(graph.root?.id, manager.id);
  assert.equal(graph.lead?.id, manager.id);
  assert.equal(graph.memberCount, 2);
  const canvas = toGraphCanvasData(graph);
  assert.equal(canvas.root?.name, "项目负责人");
  assert.match(canvas.root?.role ?? "", /项目负责人.*顶级主管岗位/);
  assert.equal(canvas.lead, null);
  const ids = canvas.groups.flatMap(g => g.members.map(m => m.id));
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.includes("g1:agent-same"));
  assert.ok(ids.includes("g2:agent-other"));
  assert.notEqual(canvas.groups[0]!.members[0]!.name, undefined);
  // A view filter must keep real group/member identity, not merge names or
  // modify the source snapshot. A missing/revoked ID never produces a node.
  const before = structuredClone(canvas);
  const filtered = filterGraphCanvasGroup(canvas, "g2");
  assert.deepEqual(filtered.groups.map(g => g.id), ["g2"]);
  assert.equal(filtered.groups[0]!.members[0]!.id, "g2:agent-other");
  assert.strictEqual(filtered.groups[0], canvas.groups[1]);
  assert.deepEqual(filterGraphCanvasGroup(canvas, "not-authorized").groups, []);
  assert.strictEqual(filterGraphCanvasGroup(canvas, null), canvas);
  assert.deepEqual(canvas, before);
  const found = searchGraphMembers(canvas, "  ＡＧＥＮＴ ");
  assert.deepEqual(found.map(item => [item.id, item.groupName]), [
    ["g1:agent-same", "甲群"], ["g2:agent-other", "乙群"],
  ]);
  assert.deepEqual(searchGraphMembers(filtered, "同名").map(item => item.id), ["g2:agent-other"]);
  assert.deepEqual(searchGraphMembers(filterGraphCanvasGroup(canvas, "not-authorized"), "同名"), []);
  assert.deepEqual(searchGraphMembers(canvas, "无权可见"), []);
  assert.deepEqual(searchGraphMembers(canvas, "  "), []);
  assert.deepEqual(canvas, before);
});

test("只列已授权项目中不出现在当前可读群的成员，不创建群节点或关系", () => {
  const inGroup = member("inside", "同名 Agent");
  const outside = member("outside", "同名 Agent");
  const human = { ...member("outside-human", "人工成员"), kind: "human" as const, agentId: null };
  const other = member("other", "同名 Agent", "p2");
  const project: ProjectDto = { id: "p1", name: "项目", createdAt: "", updatedAt: "", archivedAt: null, manager: null };
  const base = { project, org: { nodes: [], roles: [] }, members: [inGroup, outside, human, other, { ...outside, projectId: "p2" }],
    groups: [group("g1", "甲群")], participantsByGroup: new Map([["g1", [inGroup]]]),
    memberStatuses: [status(outside.id), { ...status(human.id), projectId: "p2" }],
    messagesByGroup: new Map(), tasks: [], runtimeViews: [] };
  const graph = buildCollabGraphSnapshot(base);
  assert.deepEqual(graph.outsideGroupMembers.map(item => item.id), ["outside", "outside-human"]);
  assert.equal(graph.outsideGroupMembers[0]?.status, "执行中");
  assert.equal(graph.outsideGroupMembers[1]?.status, "状态未观测");
  assert.equal(graph.outsideGroupMembers[1]?.connectionLabel, "人工无需 MCP");
  const before = structuredClone(graph.outsideGroupMembers);
  assert.deepEqual(filterOutsideGroupMembers(graph.outsideGroupMembers, "  ＡＧＥＮＴ ", null).map(item => item.id), ["outside"]);
  assert.deepEqual(filterOutsideGroupMembers(graph.outsideGroupMembers, "", "g1"), []);
  assert.deepEqual(filterOutsideGroupMembers(graph.outsideGroupMembers, "无权可见", null), []);
  assert.deepEqual(filterOutsideGroupMembers(graph.outsideGroupMembers, "  ", null), before);
  assert.deepEqual(graph.outsideGroupMembers, before);
  assert.equal(graph.memberCount, 1);
  assert.equal(graph.messageCount, 0);
  const canvas = toGraphCanvasData(graph);
  assert.deepEqual(canvas.groups.flatMap(g => g.members.map(m => m.id)), ["g1:inside"]);
  assert.deepEqual(canvas.collaborations ?? [], []);
  const noGroups = buildCollabGraphSnapshot({ ...base, groups: [], participantsByGroup: new Map() });
  assert.deepEqual(noGroups.outsideGroupMembers.map(item => item.id), ["inside", "outside", "outside-human"]);
  assert.equal(noGroups.memberCount, 0);
  assert.deepEqual(toGraphCanvasData(noGroups).groups, []);
  assert.deepEqual(buildCollabGraphSnapshot({ ...base, project: null }).outsideGroupMembers, []);
});

test("负责人和顶级主管状态在去重、独立岗位与缺失观察时均保留", () => {
  const manager = member("manager", "负责人");
  const lead = member("lead", "顶级主管");
  const project: ProjectDto = { id: "p1", name: "项目", createdAt: "", updatedAt: "", archivedAt: null, manager };
  const base = { project, groups: [], members: [manager, lead],
    participantsByGroup: new Map(), messagesByGroup: new Map(), tasks: [], runtimeViews: [],
    memberStatuses: [status(manager.id), { ...status(lead.id), connection: "none" as const, state: "offline" as const }] };
  const same = toGraphCanvasData(buildCollabGraphSnapshot({ ...base, org: { nodes: [orgNode("n", manager.id)], roles: [] } }));
  assert.equal(same.root?.status, "执行中");
  assert.equal(same.root?.connectionLabel, "连接正常");
  assert.equal(same.root?.connectionHealthy, true);
  assert.equal(same.lead, null);
  const distinct = toGraphCanvasData(buildCollabGraphSnapshot({ ...base, org: { nodes: [orgNode("n", lead.id)], roles: [] } }));
  assert.equal(distinct.root?.status, "执行中");
  assert.equal(distinct.lead?.status, "离线");
  assert.equal(distinct.lead?.connectionLabel, "未连接");
  assert.equal(distinct.lead?.connectionHealthy, false);
  const unobserved = toGraphCanvasData(buildCollabGraphSnapshot({ ...base, memberStatuses: [], org: { nodes: [], roles: [] } }));
  assert.equal(unobserved.root?.status, "状态未观测");
  assert.equal(unobserved.root?.connectionLabel, "连接未观测");
  assert.equal(unobserved.root?.connectionHealthy, false);
});

test("消息边保留真实逻辑 ID、时间与 sender→群方向，不生成私聊边", () => {
  const sender = member("m1", "真实发送者");
  const other = member("m2", "另一位成员");
  const project: ProjectDto = {
    id: "p1", name: "项目一", createdAt: "2026-11-22T01:00:00.000Z", updatedAt: "2026-11-22T01:00:00.000Z",
    archivedAt: null, manager: null,
  };
  const first = message("msg-real-1", "g1", sender.id, "真实的群消息内容", "2026-11-22T02:00:00.000Z");
  const second = message("msg-real-2", "g2", other.id, "另一群的群消息", "2026-11-22T03:00:00.000Z");
  const graph = buildCollabGraphSnapshot({
    project,
    org: { nodes: [], roles: [] },
    groups: [group("g1", "甲群"), group("g2", "乙群")],
    members: [sender, other],
    participantsByGroup: new Map([["g1", [sender]], ["g2", [other]]]),
    memberStatuses: [status(sender.id), status(other.id)],
    messagesByGroup: new Map([["g1", [first]], ["g2", [second]]]),
    tasks: [],
    runtimeViews: [] as RuntimeViewDto[],
  });
  assert.equal(graph.root, null);
  assert.equal(graph.lead, null);
  assert.equal(graph.messageCount, 2);
  assert.deepEqual(graph.messageEdges.map(e => ({ id: e.id, groupId: e.groupId, senderMemberId: e.senderMemberId, createdAt: e.createdAt })), [
    { id: "msg-real-2", groupId: "g2", senderMemberId: "m2", createdAt: "2026-11-22T03:00:00.000Z" },
    { id: "msg-real-1", groupId: "g1", senderMemberId: "m1", createdAt: "2026-11-22T02:00:00.000Z" },
  ]);
  assert.deepEqual(graph.recent.map(e => e.id), ["msg-real-2", "msg-real-1"]);
  assert.deepEqual(graph.conversations.map(c => c.messages[0]?.id), ["msg-real-1", "msg-real-2"]);
  assert.ok(graph.messageEdges.every(e => e.groupId !== e.senderMemberId));
  const canvas = toGraphCanvasData(graph);
  assert.deepEqual(canvas.collaborations ?? [], []);
  assert.match(canvas.groups[0]!.flowMessage ?? "", /真实的群消息内容/);
  assert.match(canvas.groups[0]!.flowLabel, /1/);
  assert.equal(canvas.groups[0]!.flowEmphasis, false);
  assert.equal(canvas.groups[1]!.flowEmphasis, true);
});

test("成员运行状态与 MCP 连接独立，陈旧/断线/缺失及人工不误报连接正常", () => {
  const ids = ["healthy", "offline", "disconnect", "timeout", "stale", "slow", "none", "never", "missing", "disabled", "human"];
  const members = ids.map(id => ({ ...member(id,id),
    ...(id === "human" ? { kind: "human" as const, agentId: null } : {}),
    ...(id === "disabled" ? { status: "disabled" as const } : {}),
  }));
  const statuses: MemberStatusDto[] = [
    status("healthy"), { ...status("offline"), state: "offline" },
    { ...status("disconnect"), connection: "disconnected", disconnected: true },
    { ...status("timeout"), state: "waiting", heartbeatTimedOut: true },
    { ...status("stale"), stale: true }, { ...status("slow"), heartbeatStale: true },
    { ...status("none"), connection: "none", state: "online" },
    { ...status("never"), connection: "none", state: "offline", heartbeatTimedOut: true, heartbeatStale: true },
    status("disabled"),
    { ...status("human"), state: "online" },
  ];
  const snapshot = buildCollabGraphSnapshot({ project: { id: "p1", name: "真实形态", createdAt: "", updatedAt: "", archivedAt: null, manager: null },
    org: { nodes: [], roles: [] }, groups: [group("g1","甲群")], members,
    participantsByGroup: new Map([["g1", members]]), memberStatuses: statuses,
    messagesByGroup: new Map([["g1", []]]), tasks: [], runtimeViews: [],
  });
  const nodes = toGraphCanvasData(snapshot).groups[0]!.members;
  const byId = Object.fromEntries(nodes.map(node => [node.memberId!, node]));
  const triples = ids.map(id => [id, byId[id]!.status, byId[id]!.connectionLabel, byId[id]!.connectionHealthy]);
  assert.deepEqual(triples, [
    ["healthy", "执行中", "连接正常", true],
    ["offline", "离线", "连接正常", true],
    ["disconnect", "报告执行中", "已断开", false],
    ["timeout", "报告等待中", "心跳超时", false],
    ["stale", "报告执行中", "状态陈旧", false],
    ["slow", "报告执行中", "心跳变慢", false],
    ["none", "报告在线", "未连接", false],
    ["never", "离线", "未连接", false],
    ["missing", "状态未观测", "连接未观测", false],
    ["disabled", "已停用", "连接未评估", false],
    ["human", "在线", "人工无需 MCP", false],
  ]);
  assert.equal(byId.healthy!.tone, "active");
  assert.equal(byId.offline!.tone, "idle");
  assert.equal(byId.disconnect!.tone, "idle");
  assert.equal(byId.stale!.tone, "idle");
});
