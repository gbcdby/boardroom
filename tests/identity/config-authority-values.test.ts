import test from "node:test";
import assert from "node:assert/strict";
import { validateAuthorityRows, type AuthorityRowInput, type ReceiptRowInput } from "../../src/server/identity/config-authority-values.ts";
import { LegacyConfigMigrationRequiredError } from "../../src/server/db/errors.ts";
import { encodeM2RowValue } from "../../src/server/identity/m2-row-codecs.ts";
import { createHash } from "node:crypto";
import { canonicalJson } from "../../src/server/storage/maintenance/canonical.ts";

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const physical = { artifactId: "physical-1", digest: "1".repeat(64) } as never;
const snapshot = { artifactId: "snapshot-1", digest: "2".repeat(64) } as never;
const receiptBody = {
  requestId: "req-1", planRef: { planId: "plan-1", digest: "4".repeat(64) },
  physicalSourceRef: physical, snapshotReceiptRef: snapshot,
  captureRef: { captureId: "cap-1", sourceDigest: "5".repeat(64), artifactDigest: "6".repeat(64) },
  schemaBeforeDigest: "7".repeat(64), schemaAfterDigest: "8".repeat(64),
  guardTransition: { protocolBefore: 1, protocolAfter: 2, guardBeforeDigest: "9".repeat(64), guardAfterDigest: "a".repeat(64),
    schemaBeforeDigest: "7".repeat(64), schemaAfterDigest: "8".repeat(64), writerFormat: "s2-profile-config/v1",
    writerFormatDigest: "b".repeat(64), registeredUpgrade: { artifactId: "upgrade-1", digest: "c".repeat(64) } },
  allowedDeltaManifest: { artifactId: "delta-1", digest: "d".repeat(64) }, targetRowsDigest: "e".repeat(64),
  sourceToTargetManifest: { artifactId: "mapping-1", digest: "f".repeat(64) }, committedAuthority: "profile",
} as const;
const activation = { activationId: "act-1", digest: hash(canonicalJson(receiptBody)) } as const;
const localBinding = { contract: "m2-source-binding/r1", kind: "local", physicalSourceRef: physical, activation } as never;
const legacyBinding = { contract: "m2-source-binding/r1", kind: "legacy", physicalSourceRef: physical } as never;

function cells(table: string, value: unknown): Record<string, unknown> {
  const r = encodeM2RowValue({ table, value });
  assert.equal(r.ok, true, JSON.stringify(r));
  const out: Record<string, unknown> = {};
  for (const [k, c] of Object.entries((r.value as { cells: Record<string, { kind: string; value?: string; decimal?: string }> }).cells)) {
    out[k] = c.kind === "null" ? null : c.kind === "integer" ? Number(c.decimal) : c.value;
  }
  return out;
}
function authorityRow(binding: unknown, owner: "legacy" | "profile", activationId: string | null): AuthorityRowInput {
  const r = cells("config_authority", { singleton: 1, formatVersion: 1, owner, activationId, sourceBinding: binding });
  return r as unknown as AuthorityRowInput;
}
function receiptRow(): ReceiptRowInput {
  return cells("config_activation_receipts", { ref: activation, ...receiptBody }) as unknown as ReceiptRowInput;
}
function rejects(code: string, fn: () => unknown) {
  assert.throws(fn, err => err instanceof LegacyConfigMigrationRequiredError
    && (err as LegacyConfigMigrationRequiredError).message === code, `expected ${code}`);
}

test("初始无权威行 → legacy；afterA 无权威行 → 稳定拒写", () => {
  assert.deepEqual(validateAuthorityRows({ phase: "initial", authorityRows: [] }), { kind: "legacy" });
  rejects("config_authority_missing_after_a", () => validateAuthorityRows({ phase: "afterA", authorityRows: [] }));
});

test("legacy + legacy binding 通过（initial）；afterA 见 legacy 行拒写", () => {
  const state = validateAuthorityRows({ phase: "initial", authorityRows: [authorityRow(legacyBinding, "legacy", null)] });
  assert.equal(state.kind, "legacy");
  rejects("config_authority_missing_after_a", () => validateAuthorityRows({
    phase: "afterA", authorityRows: [authorityRow(legacyBinding, "legacy", null)],
  }));
});

test("legacy + local binding 被拒（§8.1 绕行修复）", () => {
  // codec 不会编码这种非法组合，手工构造坏行（模拟被篡改的 DB 行）
  const bad: AuthorityRowInput = {
    singleton: 1, format_version: 1, owner: "legacy", activation_id: null,
    source_binding_ref: canonicalJson(localBinding),
  };
  rejects("config_authority_legacy_binding_invalid",
    () => validateAuthorityRows({ phase: "initial", authorityRows: [bad] }));
});

test("profile + 合法回执 → profile；来源比对通过", () => {
  const ref = canonicalJson(localBinding);
  const state = validateAuthorityRows({
    phase: "afterA", authorityRows: [authorityRow(localBinding, "profile", "act-1")],
    receiptRow: receiptRow(), expectedSourceBindingRef: ref,
  });
  assert.equal(state.kind, "profile");
  assert.equal(state.activationId, "act-1");
});

test("来源不符 / 非法 source_binding_ref 被拒", () => {
  rejects("config_authority_source_mismatch", () => validateAuthorityRows({
    phase: "afterA", authorityRows: [authorityRow(localBinding, "profile", "act-1")],
    receiptRow: receiptRow(), expectedSourceBindingRef: "{}",
  }));
  rejects("config_authority_source_binding_invalid", () => validateAuthorityRows({
    phase: "initial", authorityRows: [{ singleton: 1, format_version: 1, owner: "legacy", activation_id: null, source_binding_ref: '{"kind":"local"}' }],
  }));
});

test("缺回执 / 回执 id 不符被拒", () => {
  rejects("config_activation_receipt_missing", () => validateAuthorityRows({
    phase: "afterA", authorityRows: [authorityRow(localBinding, "profile", "act-1")],
  }));
  rejects("config_activation_receipt_missing", () => validateAuthorityRows({
    phase: "afterA", authorityRows: [authorityRow(localBinding, "profile", "act-1")],
    receiptRow: { ...receiptRow(), id: "other" },
  }));
});

test("payload 自带 ref 被拒（§8.2 防覆盖）", () => {
  const rr = receiptRow();
  rejects("config_activation_receipt_ref_override", () => validateAuthorityRows({
    phase: "afterA", authorityRows: [authorityRow(localBinding, "profile", "act-1")],
    receiptRow: { ...rr, payload_json: canonicalJson({ ...receiptBody, ref: activation }) },
  }));
});

test("payload_digest 列错误值被拒（ref 从 DB 列推导）", () => {
  rejects("config_activation_receipt_bad_payload", () => validateAuthorityRows({
    phase: "afterA", authorityRows: [authorityRow(localBinding, "profile", "act-1")],
    receiptRow: { ...receiptRow(), payload_digest: "0".repeat(64) },
  }));
});

test("坏行 / 多行权威被拒", () => {
  rejects("config_authority_bad_row", () => validateAuthorityRows({
    phase: "initial", authorityRows: [{ singleton: 1, format_version: 2, owner: "legacy", activation_id: null, source_binding_ref: canonicalJson(legacyBinding) }],
  }));
  rejects("config_authority_ambiguous", () => validateAuthorityRows({
    phase: "initial", authorityRows: [authorityRow(legacyBinding, "legacy", null), authorityRow(legacyBinding, "legacy", null)],
  }));
});
