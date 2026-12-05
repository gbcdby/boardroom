import type Database from "better-sqlite3";
import { parseProfileCompletionBinding } from "./profile-terminal-values.ts";
import { z } from "zod";
import { parseCanonical } from "../storage/maintenance/canonical.ts";
import { readSqliteMaintenanceState } from "../storage/admission.ts";
import { decideBindingWriteRoute, type BindingWriteRouteDecision } from "./binding-write-route.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceRef = z.object({ artifactId: z.string().min(1), digest }).strict();
const sourceBindingSchema = z.discriminatedUnion("kind", [
  z.object({ contract: z.literal("m2-source-binding/r1"), kind: z.literal("legacy"), physicalSourceRef: evidenceRef }).strict(),
  z.object({ contract: z.literal("m2-source-binding/r1"), kind: z.literal("local"), physicalSourceRef: evidenceRef,
    activation: z.object({ activationId: z.string().min(1), digest }).strict() }).strict(),
  z.object({ contract: z.literal("m2-source-binding/r1"), kind: z.literal("imported"),
    importArtifact: z.object({ ref: z.string().min(1), sha256: digest, bytes: z.string() }).strict(),
    importValueDigest: digest }).strict(),
]);

function sourceBindingFromText(text: string) {
  let parsed: unknown;
  try { parsed = parseCanonical(Buffer.from(text, "utf8")); } catch { return null; }
  const result = sourceBindingSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/**
 * 从同一 SQLite 只读连接采集权威行、维护状态与 terminal，交给纯路由判定。
 * 任一步解析失败都返回 reject，不猜测 legacy，也不开口写入。
 */
export function readSqliteBindingWriteRoute(db: Database.Database): BindingWriteRouteDecision {
  const rows = db.prepare("SELECT singleton, format_version, owner, activation_id, source_binding_ref FROM config_authority").all() as Record<string, unknown>[];
  const binding = rows.length === 1 ? sourceBindingFromText(String(rows[0]!.source_binding_ref ?? "")) : null;
  if (!binding) return decideBindingWriteRoute({ authority: null, admission: "sealed", protocolVersion: 1, completion: null });
  const rawAuthority = rows[0]!;
  const joined = {
    singleton: Number(rawAuthority.singleton), formatVersion: Number(rawAuthority.format_version),
    owner: rawAuthority.owner, activationId: rawAuthority.activation_id, sourceBinding: binding,
  };
  const state = readSqliteMaintenanceState(db, true);
  if (!state) return decideBindingWriteRoute({ authority: joined as never, admission: "sealed", protocolVersion: 1, completion: null });
  let completion: import("./profile-terminal-contracts.ts").ProfileCompletionBinding | null = null;
  if (state.admission === "open" && typeof state.controlRootJson === "string") {
    const terminal = db.prepare("SELECT profile_takeover_terminal_json FROM storage_maintenance WHERE singleton=1").get() as
      { profile_takeover_terminal_json: string | null } | undefined;
    if (terminal?.profile_takeover_terminal_json) {
      const parsed = parseProfileCompletionBinding(terminal.profile_takeover_terminal_json);
      if (parsed.ok) completion = parsed.value;
    }
  }
  return decideBindingWriteRoute({ authority: joined as never, admission: state.admission,
    protocolVersion: state.protocolVersion, completion });
}
