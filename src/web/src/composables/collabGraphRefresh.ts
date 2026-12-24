/** Stage 1: best-effort invalidation of a current authorized snapshot, not a message stream. */
export interface GraphRefreshScope { projectId: string; key: string }
export const GRAPH_REFRESH_COALESCE_MS = 200;
export const GRAPH_REFRESH_DEADLINE_MS = 10_000;
export interface GraphRefreshClock { timeout(callback: () => void, ms: number): () => void }
const clock: GraphRefreshClock = { timeout(callback, ms) {
  const timer = setTimeout(callback, ms); return () => clearTimeout(timer);
} };

/** Never use message content or hint-supplied IDs to build domain data or URLs. */
export function graphMessageHint(raw: unknown, groupIds: ReadonlySet<string>): boolean {
  if (typeof raw !== "string") return false;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return false; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as { type?: unknown; message?: unknown };
  if (event.type !== "message" || !event.message || typeof event.message !== "object" || Array.isArray(event.message)) return false;
  const message = event.message as { id?: unknown; groupId?: unknown };
  return typeof message.id === "string" && message.id.length > 0
    && typeof message.groupId === "string" && groupIds.has(message.groupId);
}

/** A single logical flight per scope; a dirty flight receives one trailing bounded refresh.
 * Every flight owns one AbortSignal for all HTTP requests; cancel before another throttled flight.
 * The reader also checks current() before each next phase/commit, even if a transport ignores abort.
 */
export function createGraphRefreshCoordinator(options: {
  read(scope: GraphRefreshScope, current: () => boolean, signal: AbortSignal): Promise<void>;
  reset(): void;
  failed(): void;
  pending(value: boolean): void;
  clock?: GraphRefreshClock;
  visible?: boolean;
}) {
  const timer = options.clock ?? clock;
  let scope: GraphRefreshScope | null = null;
  let visible = options.visible ?? true, disposed = false;
  let epoch = 0, stopTimer: (() => void) | null = null, stopDeadline: (() => void) | null = null;
  let flight: AbortController | null = null, dirty = false;

  function invalidate(): void {
    epoch++; stopTimer?.(); stopTimer = null; stopDeadline?.(); stopDeadline = null;
    const cancelled = flight; flight = null; cancelled?.abort(); dirty = false;
    options.pending(false);
  }
  function request(): void {
    if (disposed || !visible || !scope) return;
    if (flight) { dirty = true; return; }
    if (stopTimer) return;
    options.pending(true);
    const selected = scope, version = epoch;
    stopTimer = timer.timeout(() => {
      stopTimer = null;
      if (disposed || !visible || version !== epoch || selected !== scope) return;
      const token = new AbortController(); flight = token;
      const current = () => !disposed && visible && version === epoch && scope === selected && flight === token && !token.signal.aborted;
      function complete(failed: boolean): void {
        if (!current()) return;
        stopDeadline?.(); stopDeadline = null;
        flight = null;
        if (failed) token.abort(); // Also abort siblings if one member of Promise.all fails.
        const again = dirty; dirty = false;
        if (failed) options.failed();
        if (again) request();
        else options.pending(false);
      }
      stopDeadline = timer.timeout(() => complete(true), GRAPH_REFRESH_DEADLINE_MS);
      void options.read(selected, current, token.signal).then(() => complete(false), () => complete(true));
    }, GRAPH_REFRESH_COALESCE_MS);
  }
  function setScope(next: GraphRefreshScope | null): void {
    if (disposed || (scope?.key === next?.key && scope?.projectId === next?.projectId)) return;
    invalidate(); scope = next; options.reset(); request();
  }
  function setVisible(next: boolean): void {
    if (disposed || visible === next) return;
    visible = next; invalidate();
    if (visible) request();
  }
  function disconnect(): void {
    if (!disposed) invalidate();
  }
  function reconnect(): void {
    // An open after a disconnect or a first open concurrent with initial read may signal missed data.
    request();
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true; invalidate(); scope = null; options.reset();
  }
  return { request, setScope, setVisible, disconnect, reconnect, dispose };
}
