import { computed, inject, provide, watch, type InjectionKey, type Ref } from "vue";
import { createResourceReconciliation, useResourceReconciliation, type ResourceBrowser, type ResourceScope } from "./useResourceReconciliation.ts";
import type { LiveDecisionView } from "../../../shared/decisions.ts";

export interface PendingReviewRow {
  decisionId: string; taskId: string; revision: number; headRevision: number;
  choice: "pass" | "changes_requested";
  freshness: LiveDecisionView["freshness"];
  state: "actionable" | "stale" | "blocked";
}
export interface PendingReviewSnapshot {
  projectId: string; cursor: number; rows: PendingReviewRow[]; actionableCount: number;
}
type Display = { kind: "unavailable" } | { kind: "loading" } | { kind: "error" } | { kind: "ready"; snapshot: PendingReviewSnapshot };
const statuses = ["pending", "resolved", "superseded", "cancelled", "expired"];
const freshnesses = ["current", "policy_changed", "candidate_changed", "lifecycle_changed"] as const;
const operations = ["refresh", "approve", "reject", "request_changes", "propose-successor"];
function invalid(): never { throw new Error("评审裁决快照格式或项目范围不一致，请重新读取。"); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) invalid();
  return value;
}
function revision(value: unknown, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) invalid();
  return value;
}

/** Never derive authority from a proposal or policy text; the API's allowed operations are display-only observations. */
export function projectPendingReviewDecisions(value: unknown, projectId: string): PendingReviewSnapshot {
  const snapshot = object(value), cursor = revision(snapshot.cursor, 0);
  if (!Array.isArray(snapshot.decisions)) invalid();
  const rows: PendingReviewRow[] = [], seen = new Set<string>();
  for (const item of snapshot.decisions) {
    const row = object(item);
    if (row.recordKind === "legacy-review-fact") { if (row.projectId !== projectId) invalid(); continue; }
    if (row.recordKind !== "live-review-decision") invalid();
    const ref = object(row.ref), head = object(row.head), request = object(row.actionRequest);
    const action = object(request.action), subject = object(action.subjectRef), payload = object(action.payload);
    const decisionId = id(ref.decisionId), taskId = id(head.taskId), roundId = id(head.roundId),
      currentDecisionId = id(head.currentDecisionId), refRevision = revision(ref.revision), headRevision = revision(head.headRevision);
    if (seen.has(decisionId)) invalid();
    seen.add(decisionId);
    if ([ref.projectId, head.projectId, request.projectId, action.projectId].some(p => p !== projectId)
      || request.taskId !== taskId || request.roundId !== roundId || subject.kind !== "review-round" || subject.id !== roundId
      || action.kind !== "review.decide" || id(ref.actionDigest) !== request.actionDigest
      || row.isCurrent !== (currentDecisionId === decisionId) || typeof row.status !== "string" || !statuses.includes(row.status)
      || !freshnesses.includes(row.freshness as LiveDecisionView["freshness"])
      || !(row.requiredAuthority === null || typeof row.requiredAuthority === "string" && ["human", "owner", "auto"].includes(row.requiredAuthority))
      || !(row.blockedReason === null || typeof row.blockedReason === "string")
      || !Array.isArray(row.allowedOperations) || row.allowedOperations.some(op => typeof op !== "string" || !operations.includes(op))
      || new Set(row.allowedOperations).size !== row.allowedOperations.length
      || !(payload.choice === "pass" || payload.choice === "changes_requested")) invalid();
    if (!row.isCurrent || row.status !== "pending" || row.requiredAuthority !== "human") continue;
    const freshness = row.freshness as LiveDecisionView["freshness"];
    const actionable = row.blockedReason === null && row.allowedOperations.some(op => ["approve", "reject", "request_changes"].includes(op));
    rows.push({ decisionId, taskId, revision: refRevision, headRevision, choice: payload.choice, freshness,
      state: freshness !== "current" ? "stale" : actionable ? "actionable" : "blocked" });
  }
  return { projectId, cursor, rows, actionableCount: rows.filter(row => row.state === "actionable").length };
}

export function acceptsPendingReviewSnapshot(incoming: PendingReviewSnapshot, current: PendingReviewSnapshot | null): boolean {
  if (!current) return true;
  if (incoming.projectId !== current.projectId || incoming.cursor < current.cursor) return false;
  const previous = new Map(current.rows.map(row => [row.decisionId, row]));
  return incoming.rows.every(row => {
    const old = previous.get(row.decisionId);
    return !old || (row.taskId === old.taskId && row.revision >= old.revision && row.headRevision >= old.headRevision);
  });
}
export function pendingReviewDisplay(snapshot: PendingReviewSnapshot | null, projectId: string | null, loading: boolean, error: boolean): Display {
  if (!projectId) return { kind: "unavailable" };
  if (error) return { kind: "error" };
  if (loading || !snapshot || snapshot.projectId !== projectId) return { kind: "loading" };
  return { kind: "ready", snapshot };
}

function options(): Parameters<typeof createResourceReconciliation<PendingReviewSnapshot>>[0] {
  return {
    read: async (scope, reader) => projectPendingReviewDecisions(
      await reader.get<unknown>(`/api/projects/${encodeURIComponent(scope.projectId)}/decisions?status=pending`), scope.projectId),
    accepts: acceptsPendingReviewSnapshot,
    // Task changes can invalidate review freshness without changing its Decision revision.
    relevant: change => change.entity === "decision" || change.entity === "task",
    pollIntervalMs: 0,
  };
}
export function createPendingReviewResource(fetch?: typeof globalThis.fetch, browser?: ResourceBrowser | null) {
  return createResourceReconciliation<PendingReviewSnapshot>({ ...options(), ...(fetch ? { fetch } : {}), ...(browser !== undefined ? { browser } : {}) });
}
interface PendingReviewContext { display: Readonly<Ref<Display>>; refresh(): void }
const pendingReviewKey: InjectionKey<PendingReviewContext> = Symbol("pending-review-decisions");

interface PendingProjectContext {
  currentProjectId: Readonly<Ref<string | null>>; currentProject: Readonly<Ref<unknown>>;
  loading: Readonly<Ref<boolean>>; error: Readonly<Ref<string | null>>; readonly: Readonly<Ref<boolean>>; generation: Readonly<Ref<number>>;
}
export function providePendingReviewDecisions(context: PendingProjectContext, active: Readonly<Ref<boolean>>): void {
  const resource = useResourceReconciliation<PendingReviewSnapshot>(options());
  const projectId = computed(() => active.value && !context.loading.value && !context.error.value && context.currentProject.value
    && !context.readonly.value ? context.currentProjectId.value : null);
  watch([projectId, context.generation], ([id, generation]) => {
    const scope: ResourceScope | null = id ? { projectId: id, key: JSON.stringify([id, generation]) } : null;
    void resource.setScope(scope);
  }, { immediate: true, flush: "sync" });
  const display = computed(() => pendingReviewDisplay(resource.value.value, projectId.value, resource.loading.value, Boolean(resource.error.value)));
  provide(pendingReviewKey, { display, refresh: () => { void resource.refresh(true); } });
}

export function usePendingReviewDecisions(): PendingReviewContext {
  return inject(pendingReviewKey, { display: computed(() => ({ kind: "unavailable" } as const)), refresh() {} });
}
