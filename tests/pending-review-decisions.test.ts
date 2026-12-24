import test from "node:test";
import assert from "node:assert/strict";
import { projectPendingReviewDecisions, acceptsPendingReviewSnapshot, pendingReviewDisplay,
  createPendingReviewResource } from "../src/web/src/composables/pendingReviewDecisions.ts";

const projectId = "project-a";
function decision(id = "d1", changes: Record<string, unknown> = {}) {
  return { recordKind: "live-review-decision", ref: { projectId, decisionId: id, revision: 2, actionDigest: "digest" },
    head: { projectId, taskId: `task-${id}`, roundId: `round-${id}`, currentDecisionId: id, headRevision: 3 },
    isCurrent: true, status: "pending", requiredAuthority: "human", freshness: "current", blockedReason: null,
    allowedOperations: ["refresh", "approve", "reject", "request_changes", "propose-successor"],
    actionRequest: { projectId, taskId: `task-${id}`, roundId: `round-${id}`, actionDigest: "digest",
      action: { kind: "review.decide", projectId, subjectRef: { kind: "review-round", id: `round-${id}` }, payload: { choice: "pass" } } },
    ...changes };
}
const snap = (decisions: unknown[], cursor = 4) => ({ decisions, cursor });

test("仅当前项目真实 pending/current/human 评审裁决；必须由实际 allowedOps 和 freshness 决定计数", () => {
  const result = projectPendingReviewDecisions(snap([
    decision("ok"), decision("stale", { freshness: "candidate_changed", allowedOperations: ["refresh"] }),
    decision("blocked", { blockedReason: "policy_denied", allowedOperations: [] }),
    decision("owner", { requiredAuthority: "owner" }), decision("auto", { requiredAuthority: "auto" }),
    decision("done", { status: "resolved" }),
    decision("previous", { isCurrent: false, head: { ...decision("previous").head, currentDecisionId: "new" } }),
    { recordKind: "legacy-review-fact", projectId, legacyId: "old" },
  ]), projectId);
  assert.equal(result.projectId, projectId);
  assert.equal(result.actionableCount, 1);
  assert.deepEqual(result.rows.map(row => [row.decisionId, row.state]), [["ok", "actionable"], ["stale", "stale"], ["blocked", "blocked"]]);
  assert.equal(result.rows[0]?.taskId, "task-ok");
  assert.equal(result.rows[0]?.choice, "pass");
  assert.equal(result.rows[1]?.freshness, "candidate_changed");
  assert.ok(!JSON.stringify(result).includes("owner"));
});

test("越权或冲突 scope、异常实际 DTO、重复 ID 与伪当前行拒绝整次快照", () => {
  for (const row of [
    decision("d", { ref: { ...decision("d").ref, projectId: "other-project" } }),
    decision("d", { head: { ...decision("d").head, projectId: "other-project" } }),
    decision("d", { head: { ...decision("d").head, taskId: "different-task" } }),
    decision("d", { actionRequest: { ...decision("d").actionRequest, projectId: "other" } }),
    decision("d", { actionRequest: { ...decision("d").actionRequest, actionDigest: "different" } }),
    decision("d", { isCurrent: false }), decision("d", { freshness: "unknown" }),
    decision("d", { allowedOperations: ["grant-permission"] }),
    { recordKind: "legacy-review-fact", projectId: "else", legacyId: "old" },
  ]) assert.throws(() => projectPendingReviewDecisions(snap([decision("ok"), row]), projectId), /评审裁决/);
  assert.throws(() => projectPendingReviewDecisions(snap([decision(), decision()]), projectId), /评审裁决/);
  assert.throws(() => projectPendingReviewDecisions(snap([decision()], -1), projectId), /评审裁决/);
});

test("cursor 及同一 decision/head 版本不得倒退；已消失的 pending 可移除，不显示旧数据", () => {
  const current = projectPendingReviewDecisions(snap([decision()], 4), projectId);
  assert.equal(acceptsPendingReviewSnapshot(projectPendingReviewDecisions(snap([], 5), projectId), current), true);
  assert.equal(acceptsPendingReviewSnapshot(projectPendingReviewDecisions(snap([decision()], 3), projectId), current), false);
  assert.equal(acceptsPendingReviewSnapshot(projectPendingReviewDecisions(snap([decision("d1", { ref: { ...decision().ref, revision: 1 } })], 6), projectId), current), false);
  assert.deepEqual(pendingReviewDisplay(current, projectId, false, true), { kind: "error" });
  assert.deepEqual(pendingReviewDisplay(current, projectId, true, false), { kind: "loading" });
  assert.deepEqual(pendingReviewDisplay(current, "project-b", false, false), { kind: "loading" });
  assert.deepEqual(pendingReviewDisplay(current, null, false, false), { kind: "unavailable" });
  assert.equal(pendingReviewDisplay(current, projectId, false, false).kind, "ready");
});

test("独立当前项目只读资源：切换取消迟到、失败隐藏旧计数、显式重试恢复，无 POST 或全局读取", async () => {
  const calls: { path: string; method: string; signal?: AbortSignal | null }[] = [];
  const pending: Array<(response: Response) => void> = [];
  const reader = createPendingReviewResource(async (path, init) => {
    calls.push({ path: String(path), method: init?.method ?? "GET", signal: init?.signal ?? null });
    return new Promise<Response>(resolve => pending.push(resolve));
  });
  const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const first = reader.setScope({ projectId, key: "a-1" });
  const next = reader.setScope({ projectId: "project-b", key: "b-2" });
  assert.equal(calls[0]?.signal?.aborted, true);
  pending[0]!(response(snap([decision()])));
  pending[1]!(response(snap([])));
  await Promise.all([first, next]);
  assert.equal(reader.value.value?.projectId, "project-b");
  assert.equal(reader.value.value?.actionableCount, 0);
  const failed = reader.refresh(); pending[2]!(response({ error: { code: "forbidden" } }, 403)); await failed;
  assert.equal(pendingReviewDisplay(reader.value.value, "project-b", reader.loading.value, Boolean(reader.error.value)).kind, "error");
  const retry = reader.refresh(); pending[3]!(response(snap([], 5))); await retry;
  assert.equal(pendingReviewDisplay(reader.value.value, "project-b", reader.loading.value, Boolean(reader.error.value)).kind, "ready");
  assert.deepEqual(calls.map(call => [call.path, call.method]), [
    ["/api/projects/project-a/decisions?status=pending", "GET"],
    ["/api/projects/project-b/decisions?status=pending", "GET"],
    ["/api/projects/project-b/decisions?status=pending", "GET"],
    ["/api/projects/project-b/decisions?status=pending", "GET"],
  ]);
  reader.dispose();
});

test("快照消费者没有周期读取；仅当前项目提示、聚焦、重新进入和显式刷新触发 GET", async () => {
  let focus = () => {}, requests = 0, intervals = 0;
  let handlers!: import("../src/web/src/composables/useResourceReconciliation.ts").ResourceSocketHandlers;
  const sent: string[] = [];
  const state = createPendingReviewResource(async () => {
    requests++; return new Response(JSON.stringify(snap([])));
  }, {
    isVisible: () => true, onVisibility() { return () => {}; },
    onFocus(listener) { focus = listener; return () => { focus = () => {}; }; },
    interval() { intervals++; return () => {}; }, timeout() { return () => {}; },
    connect(value) { handlers = value; return { send: raw => sent.push(raw), close() {} }; },
  });
  try {
    await state.setScope({ projectId, key: "a:1" });
    handlers.open();
    handlers.message(JSON.stringify({ type: "resource.subscribed", projectId }));
    await state.refresh();
    assert.equal(intervals, 0);
    const initial = requests;
    handlers.message(JSON.stringify({ type: "resource.changed", projectId: "other", entity: "decision", id: "d", revision: 1 }));
    handlers.message(JSON.stringify({ type: "message" }));
    assert.equal(requests, initial);
    handlers.message(JSON.stringify({ type: "resource.changed", projectId, entity: "decision", id: "d", revision: 1 }));
    await state.refresh();
    assert.equal(requests, initial + 1);
    focus(); await state.refresh();
    assert.equal(requests, initial + 2);
    await state.setScope(null);
    assert.equal(state.value.value, null);
    focus(); await state.refresh();
    assert.equal(requests, initial + 2);
    await state.setScope({ projectId, key: "a:2" });
    assert.equal(requests, initial + 3);
    assert.equal(intervals, 0);
    assert.deepEqual(sent.map(raw => JSON.parse(raw).projectId), [projectId, null, projectId]);
  } finally { state.dispose(); }
});
