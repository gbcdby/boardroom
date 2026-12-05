import type { AuthorityRowValue } from "./m2-value-contracts.ts";
import type { ProfileCompletionBinding } from "./profile-terminal-contracts.ts";

export type BindingWriteRoute = "legacy-repo" | "profile-facade" | "reject";

export interface BindingWriteRouteInput {
  readonly authority: AuthorityRowValue | null;
  readonly admission: "open" | "draining" | "sealed";
  readonly protocolVersion: 1 | 2;
  /** 必须由已验证的 terminal journal 派生，不接受调用方自报布尔。 */
  readonly completion: ProfileCompletionBinding | null;
}

export interface BindingWriteRouteDecision {
  readonly route: BindingWriteRoute;
  readonly code: string | null;
}

function reject(code: string): BindingWriteRouteDecision {
  return Object.freeze({ route: "reject" as const, code });
}

/**
 * binding PUT 的纯路由判定：不读数据库、不写数据、不授予许可。
 * legacy 未接管且 open 才可走旧 repo；profile 且 B 已完成、仍 sealed 之外必须走 facade。
 */
export function decideBindingWriteRoute(input: BindingWriteRouteInput): BindingWriteRouteDecision {
  if (!input || input.admission !== "open") return reject("maintenance_write_closed");
  const authority = input.authority;
  if (!authority || authority.singleton !== 1 || authority.formatVersion !== 1) return reject("config_authority_invalid");

  if (authority.owner === "legacy") {
    if (authority.activationId !== null) return reject("legacy_activation_invalid");
    if (authority.sourceBinding.kind !== "legacy") return reject("legacy_source_binding_invalid");
    if (input.completion !== null || input.protocolVersion !== 1) return reject("legacy_terminal_invalid");
    return Object.freeze({ route: "legacy-repo" as const, code: null });
  }

  if (authority.owner !== "profile" || authority.activationId === null) return reject("profile_authority_invalid");
  if (authority.sourceBinding.kind !== "local" || authority.sourceBinding.activation.activationId !== authority.activationId)
    return reject("profile_source_binding_invalid");
  if (input.protocolVersion !== 2) return reject("profile_protocol_invalid");
  const completion = input.completion;
  if (!completion || completion.activation.activationId !== authority.activationId) return reject("profile_completion_missing");
  if (completion.epochAfter !== completion.epochBefore + 1) return reject("profile_completion_epoch_invalid");
  if (completion.terminal.sequence < 1) return reject("profile_completion_anchor_invalid");
  return Object.freeze({ route: "profile-facade" as const, code: null });
}
