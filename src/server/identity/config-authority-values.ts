import { LegacyConfigMigrationRequiredError } from "../db/errors.ts";
import { parseCanonical, canonicalJson } from "../storage/maintenance/canonical.ts";
import { parseM2Value, checkM2AuthorityValues } from "./m2-value-codecs.ts";

/**
 * #153 配置权威「纯值」校验（无 DB I/O）。
 *
 * 供 A/B 服务与写权适配器共用：把从 config_authority / config_activation_receipts
 * 读出的原始 DB 行值，按 M2 已接受的值合同校验为可用的权威状态。
 *
 * 这是 A/B 设计 §8（撤回的 DB reader 双轴复审发现）落成的纯值层：
 * - legacy 也校验 sourceBinding.kind=legacy、activationId=null；
 * - receipt ref 从 DB 列（id + payload_digest）推导，payload 自带 ref 一律拒绝；
 * - 显式阶段（initial / afterA）区分「初始未接管」与「A 后权威丢失」；
 * - 任何坏行/缺回执/合同不符都稳定拒写，不返回「未接管」放行旧 repo。
 *
 * 纯函数：不查库、不 seed、不切 owner。
 */
export type AuthorityPhase = "initial" | "afterA";

export interface AuthorityRowInput {
  readonly singleton: number | string;
  readonly format_version: number | string;
  readonly owner: unknown;
  readonly activation_id: string | null | undefined;
  readonly source_binding_ref: unknown;
}

export interface ReceiptRowInput {
  readonly id: string;
  readonly payload_json: unknown;
  readonly payload_digest: unknown;
}

export type ValidatedAuthority =
  | { readonly kind: "legacy" }
  | { readonly kind: "profile"; readonly activationId: string; readonly receipt: unknown };

function reject(code: string): never { throw new LegacyConfigMigrationRequiredError(code); }

function canonicalObject(text: unknown, code: string): Record<string, unknown> {
  if (typeof text !== "string") reject(code);
  let decoded: unknown;
  try { decoded = parseCanonical(new TextEncoder().encode(text as string)); }
  catch { reject(code); }
  if (canonicalJson(decoded) !== text) reject(code);
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) reject(code);
  return decoded as Record<string, unknown>;
}

function parseAuthorityValue(row: AuthorityRowInput): { owner: "legacy" | "profile"; activationId: string | null; sourceBindingRef: string } {
  if (row.singleton !== 1 && row.singleton !== "1") reject("config_authority_bad_row");
  const version = Number(row.format_version);
  if (!Number.isInteger(version) || version !== 1) reject("config_authority_bad_row");
  if (row.owner !== "legacy" && row.owner !== "profile") reject("config_authority_bad_row");
  if (row.activation_id !== null && row.activation_id !== undefined && typeof row.activation_id !== "string") {
    reject("config_authority_bad_row");
  }
  const activationId = row.activation_id == null ? null : row.activation_id as string;
  if (row.owner === "legacy" && activationId !== null) reject("config_authority_bad_row");
  if (row.owner === "profile" && (activationId === null || activationId.length === 0)) reject("config_authority_bad_row");
  if (typeof row.source_binding_ref !== "string") reject("config_authority_bad_row");
  return { owner: row.owner, activationId, sourceBindingRef: row.source_binding_ref };
}

/**
 * 校验权威行（及 profile 时的回执行）为合法状态。
 * phase=afterA 时权威行缺失由调用方传 null → 直接拒写（不得当未接管）。
 */
export function validateAuthorityRows(input: {
  readonly phase: AuthorityPhase;
  readonly authorityRows: readonly AuthorityRowInput[];
  readonly receiptRow?: ReceiptRowInput | null;
  readonly expectedSourceBindingRef?: string;
}): ValidatedAuthority {
  const { phase, authorityRows } = input;
  if (authorityRows.length === 0) {
    if (phase === "afterA") reject("config_authority_missing_after_a");
    return { kind: "legacy" };
  }
  if (authorityRows.length !== 1) reject("config_authority_ambiguous");

  const a = parseAuthorityValue(authorityRows[0]!);
  if (input.expectedSourceBindingRef !== undefined && a.sourceBindingRef !== input.expectedSourceBindingRef) {
    reject("config_authority_source_mismatch");
  }
  // source_binding_ref 必须 canonical 且符合 M2 值合同
  const bindingDoc = canonicalObject(a.sourceBindingRef, "config_authority_source_binding_invalid");
  const binding = parseM2Value({ kind: "source-binding", value: bindingDoc });
  if (!binding.ok) reject("config_authority_source_binding_invalid");
  const sourceBinding = (binding.value as { value: unknown }).value;

  if (a.owner === "legacy") {
    // §8.3：afterA 阶段出现 legacy 行 = 权威丢失/回滚，必须拒写，不得当未接管放行旧 repo
    if (phase === "afterA") reject("config_authority_missing_after_a");
    // §8.1：initial 阶段 legacy 也跑 join/合同校验（receipt=null），确保 kind=legacy + activationId=null
    const joined = checkM2AuthorityValues({ authority: {
      singleton: 1, formatVersion: 1, owner: "legacy", activationId: null, sourceBinding,
    }, receipt: null, receiptArtifact: null, sourceHistory: null, importSelection: null });
    if (!joined.ok) reject("config_authority_legacy_binding_invalid");
    return { kind: "legacy" };
  }

  // profile：回执必须存在，且 ref 从 DB 列推导、payload 不得自带 ref
  const rr = input.receiptRow;
  if (!rr || typeof rr.id !== "string" || rr.id !== a.activationId) reject("config_activation_receipt_missing");
  const body = canonicalObject(rr.payload_json, "config_activation_receipt_bad_payload");
  if (Object.hasOwn(body, "ref")) reject("config_activation_receipt_ref_override");
  if (typeof rr.payload_digest !== "string" || !/^[0-9a-f]{64}$/.test(rr.payload_digest)) {
    reject("config_activation_receipt_bad_payload");
  }
  // §8.2：DB 列推导的 ref 放在最后，禁止 payload 覆盖
  const fullReceipt = { ...body, ref: { activationId: rr.id, digest: rr.payload_digest } };
  const receipt = parseM2Value({ kind: "activation-receipt", value: fullReceipt });
  if (!receipt.ok) reject("config_activation_receipt_bad_payload");

  const joined = checkM2AuthorityValues({ authority: {
    singleton: 1, formatVersion: 1, owner: "profile", activationId: a.activationId, sourceBinding,
  }, receipt: (receipt.value as { value: unknown }).value,
    receiptArtifact: null, sourceHistory: null, importSelection: null });
  if (!joined.ok) reject("config_authority_join_invalid");

  return { kind: "profile", activationId: a.activationId, receipt: (receipt.value as { value: unknown }).value };
}
