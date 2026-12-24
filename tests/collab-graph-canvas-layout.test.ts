import assert from "node:assert/strict";
import test from "node:test";
import { hitTestMember, hitTestGroup, layoutGraph, rowTrunkSpan, nextGraphZoom, graphDisplaySize, graphPointFromClient, toggleCollapsedGroup, pruneCollapsedGroups, expandGroupForMember, type GraphCanvasData } from "../src/web/src/components/collabGraphLayout.ts";

const data: GraphCanvasData = {
  root: { id: "root", name: "总管", role: "协调中枢", avatar: 0, initials: "总", status: "状态未观测", tone: "idle" },
  lead: { id: "lead", name: "项目负责人", initials: "负", role: "协调中", status: "协调中", tone: "active", avatar: 6 },
  groups: [
    {
      name: "界面升级小组", icon: "grid", flowLabel: "设计协作", flowMessage: "方案 · 已送达", flowEmphasis: true,
      members: [
        { id: "product", name: "产品设计师", initials: "产", status: "方案已提交", tone: "active", avatar: 1 },
        { id: "frontend", name: "前端工程师", initials: "前", status: "执行中", tone: "active", avatar: 2 },
      ],
    },
    {
      name: "MCP 能力接入", icon: "layers", flowLabel: "接口协作", flowMessage: "权限复核",
      members: [
        { id: "backend", name: "后端工程师", initials: "后", status: "执行中", tone: "active", avatar: 3 },
        { id: "security", name: "安全审查员", initials: "安", status: "等待材料", tone: "wait", avatar: 4 },
      ],
    },
    {
      name: "质量保障", icon: "check", flowLabel: "验证协作",
      members: [
        { id: "verify", name: "验证工程师", initials: "验", status: "等待版本", tone: "wait", avatar: 5 },
      ],
    },
  ],
};

function assertInside(layout: ReturnType<typeof layoutGraph>): void {
  for (const header of [layout.root, layout.lead]) {
    if (!header) continue;
    assert.ok(header.x >= 0 && header.x + header.w <= layout.width);
    assert.ok(header.y >= 0 && header.y + header.h <= layout.height);
  }
  for (const group of layout.groups) {
    assert.ok(group.x >= 0 && group.x + group.w <= layout.width);
    assert.ok(group.y >= 0 && group.y + group.h <= layout.height);
    for (const member of group.members) {
      assert.ok(member.x >= group.x && member.x + member.w <= group.x + group.w);
      assert.ok(member.y >= group.y && member.y + member.h <= group.y + group.h);
    }
  }
}

test("宽屏三列，布局宽度等于容器宽度且所有节点在画布内", () => {
  const layout = layoutGraph(data, 760);
  assert.equal(layout.width, 760);
  assert.equal(layout.columns, 3);
  assert.equal(layout.groups.length, 3);
  assert.ok(layout.groups.every(group => group.row === 0));
  assertInside(layout);
});

test("中屏两列，第三群换行且画布高度随内容增长", () => {
  const wide = layoutGraph(data, 760);
  const medium = layoutGraph(data, 600);
  assert.equal(medium.width, 600);
  assert.equal(medium.columns, 2);
  assert.equal(medium.groups[2]!.row, 1);
  assert.ok(medium.height > wide.height);
  assertInside(medium);
});

test("窄屏单列，三群纵向排列且无横向溢出", () => {
  const narrow = layoutGraph(data, 390);
  assert.equal(narrow.width, 390);
  assert.equal(narrow.columns, 1);
  assert.deepEqual(narrow.groups.map(group => group.row), [0, 1, 2]);
  assert.ok(narrow.groups.every(group => group.x >= 0 && group.x + group.w <= 390));
  assert.ok(narrow.height > 900);
  assertInside(narrow);
});

test("命中使用 CSS 像素坐标，成员行与空白均正确", () => {
  for (const width of [760, 600, 390]) {
    const layout = layoutGraph(data, width);
    const first = layout.groups[0]!.members[0]!;
    assert.equal(hitTestMember(layout, first.x + first.w / 2, first.y + first.h / 2), first.member.id);
    assert.equal(hitTestMember(layout, 2, 2), null);
  }
});

test("无负责人岗位时不画占位节点，群组仍从顶部排列且不溢出", () => {
  const headerless: GraphCanvasData = { root: null, lead: null, groups: data.groups };
  const layout = layoutGraph(headerless, 390);
  assert.equal(layout.root, null);
  assert.equal(layout.lead, null);
  assert.equal(layout.groupsTop, 16);
  assert.equal(layout.groups[0]!.y, 16);
  assert.equal(layout.columns, 1);
  assertInside(layout);
});

test("空图高度有限且没有成员命中区域", () => {
  const empty = layoutGraph({ root: null, lead: null, groups: [] }, 390);
  assert.deepEqual(empty.groups, []);
  assert.ok(empty.height < 100);
  assert.equal(hitTestMember(empty, 10, 10), null);
});

test("多成员群组卡片随成员数长高，最后一名成员仍在容器内", () => {
  const three: GraphCanvasData = {
    root: null, lead: null,
    groups: [{
      name: "三人真实群", icon: "grid", flowLabel: "群消息 1",
      members: ["a", "b", "c"].map(id => ({ id, name: id, initials: id, status: "在线", tone: "ok" as const, avatar: 0 })),
    }],
  };
  const layout = layoutGraph(three, 760);
  const group = layout.groups[0]!;
  assert.equal(group.members.length, 3);
  assert.ok(group.h > 230);
  const last = group.members[2]!;
  assert.ok(last.y + last.h <= group.y + group.h);
  assertInside(layout);
});

test("群入口命中真实群 ID，成员区域仍由成员命中优先，不返回合成 ID", () => {
  const withIds: GraphCanvasData = {
    root: null, lead: null,
    groups: [{
      id: "g-real", name: "真实群", icon: "grid", flowLabel: "群消息 1",
      members: [{ id: "g-real:m-1", memberId: "m-1", groupId: "g-real", name: "成员", initials: "成", status: "在线", tone: "ok", avatar: 1 }],
    }],
  };
  const layout = layoutGraph(withIds, 760);
  const group = layout.groups[0]!;
  assert.equal(hitTestGroup(layout, group.x + 20, group.y + 20), "g-real");
  assert.equal(hitTestGroup(layout, group.x + 20, group.y + group.h + 20), null);
  assert.equal(hitTestMember(layout, group.x + 20, group.y + 20), null);
  assert.equal(hitTestGroup(layout, 5, 5), null);
});

test("筛选单群与不满行保持父节点到真实群中心的连续水平连接", () => {
  const one = layoutGraph({ ...data, groups: [data.groups[0]!] }, 760);
  const groupCenter = one.groups[0]!.x + one.groups[0]!.w / 2;
  const parentCenter = one.lead!.x + one.lead!.w / 2;
  assert.deepEqual(rowTrunkSpan(one, 0), { left: groupCenter, right: parentCenter });
  const partial = layoutGraph(data, 600);
  const lastCenter = partial.groups[2]!.x + partial.groups[2]!.w / 2;
  assert.deepEqual(rowTrunkSpan(partial, 1), { left: lastCenter, right: 300 });
  const narrow = layoutGraph({ ...data, groups: [data.groups[0]!] }, 390);
  assert.deepEqual(rowTrunkSpan(narrow, 0), { left: 195, right: 195 });
  const rootOnly = layoutGraph({ ...data, lead: null, groups: [data.groups[0]!] }, 760);
  assert.deepEqual(rowTrunkSpan(rootOnly, 0), { left: groupCenter, right: 380 });
  const noParent = layoutGraph({ ...data, lead: null, root: null, groups: [data.groups[0]!] }, 760);
  assert.deepEqual(rowTrunkSpan(noParent, 0), { left: groupCenter, right: groupCenter });
  assert.equal(rowTrunkSpan(one, 1), null);
});

test("显式缩放有界，适应宽度维持布局，指针坐标按实际显示比例反算", () => {
  assert.equal(nextGraphZoom(100, -1), 75);
  assert.equal(nextGraphZoom(50, -1), 50);
  assert.equal(nextGraphZoom(150, 1), 150);
  const graph = layoutGraph(data, 600);
  assert.deepEqual(graphDisplaySize(graph, 600, 100), { width: 600, height: graph.height });
  assert.deepEqual(graphDisplaySize(graph, 600, 150), { width: 900, height: Math.round(graph.height * 1.5) });
  const compact = layoutGraph(data, 250);
  assert.equal(graphDisplaySize(compact, 250, 100).width, 250);
  const member = graph.groups[0]!.members[0]!;
  const size = graphDisplaySize(graph, 600, 150);
  // Rect origin already includes native viewport scrolling, including negative left.
  const rect = { left: -137, top: 42, ...size };
  const x = member.x + member.w / 2, y = member.y + member.h / 2;
  const point = graphPointFromClient(graph, rect, rect.left + x * size.width / graph.width, rect.top + y * size.height / graph.height);
  assert.ok(point);
  assert.equal(hitTestMember(graph, point.x, point.y), member.member.id);
  assert.equal(graphPointFromClient(graph, { ...rect, width: 0 }, 0, 0), null);
});

test("按真实群折叠仅压缩布局成员行，保留身份、群命中、权限及显式成员恢复", () => {
  const real = { ...data, groups: data.groups.map((group, i) => ({ ...group, id: "g" + i })) };
  const before = structuredClone(real);
  const expanded = layoutGraph(real, 390);
  const selected = expanded.groups[0]!.members[0]!;
  const folded = toggleCollapsedGroup(real, new Set(), "g0");
  assert.deepEqual([...folded], ["g0"]);
  const compact = layoutGraph(real, 390, folded);
  assert.equal(compact.groups[0]!.hiddenMemberCount, 2);
  assert.strictEqual(compact.groups[0]!.group, real.groups[0]);
  assert.equal(compact.groups[0]!.members.length, 0);
  assert.equal(compact.groups[0]!.group.members[0]!.id, selected.member.id);
  assert.ok(compact.groups[0]!.h < expanded.groups[0]!.h);
  assert.ok(compact.height < expanded.height);
  assert.equal(hitTestMember(compact, selected.x+1, selected.y+1), null);
  assert.equal(hitTestGroup(compact, compact.groups[0]!.x+5, compact.groups[0]!.y+5), "g0");
  // Toggle and intentional hidden-member entry both restore exact baseline positions.
  assert.deepEqual(layoutGraph(real, 390, toggleCollapsedGroup(real, folded, "g0")), expanded);
  assert.deepEqual(layoutGraph(real, 390, expandGroupForMember(real, folded, selected.member.id)), expanded);
  assert.strictEqual(expandGroupForMember(real, folded, "missing"), folded);
  assert.strictEqual(toggleCollapsedGroup(real, folded, "unknown"), folded);
  const without = { ...real, groups: real.groups.slice(1) };
  assert.deepEqual([...pruneCollapsedGroups(without, folded)], []);
  const empty = { ...real, groups: [{ ...real.groups[0]!, members: [] }] };
  assert.deepEqual([...pruneCollapsedGroups(empty, folded)], []);
  assert.strictEqual(toggleCollapsedGroup(empty, new Set(), "g0").size, 0);
  assert.deepEqual(real, before);
});
