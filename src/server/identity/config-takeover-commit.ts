import type { DbDriver, DbTransaction } from "../db/driver.ts";
import { LegacyConfigMigrationRequiredError, ConflictError } from "../db/errors.ts";
import { encodeM2RowValue } from "./m2-row-codecs.ts";
import { canonicalJson, digestJson } from "../storage/maintenance/canonical.ts";

/**
 * #153 A/B 提交 A：在同一物理事务内写齐「激活证据 + 整批配置映射 + 权威切换」。
 *
 * 边界（严格遵守 A/B 设计）：
 * - 本服务只做提交 A 的原子写入；独占证明、在线写者收敛与一致快照由调用方
 *   （受信维护入口，后续切片）在锁内完成并作为参数传入的 prepared 值体现。
 * - 提交 A 后 owner=profile，但仍封写；开放写入属提交 B。
 * - 幂等：同 activationId 已提交时重新持锁读回，已是 profile+sealed 则只向前，
 *   不重复整批映射、不回退已提交权威。
 * - 不 seed 权威行、不放宽 activationScope、不伪造 S4 证据。
 */
export interface CommitAInput {
  readonly activationId: string;
  readonly requestId: string;
  readonly planId: string;
  readonly planDigest: string;
  readonly physicalSourceRef: { artifactId: string; digest: string };
  readonly snapshotReceiptRef: { artifactId: string; digest: string };
  readonly capture: {
    readonly captureId: string;
    readonly sourceDigest: string;
    readonly artifactDigest: string;
    readonly captureJson: string;
  };
  /** 激活回执 body（不含 ref）；ref 由 activationId + payloadDigest 在写入时合成校验。 */
  readonly receiptBody: Record<string, unknown>;
  readonly payloadDigest: string;
  /** 整批 legacy→v22 映射；每个 runtime/binding 的普通内容。 */
  readonly profiles: readonly { agentId: string; legacyRuntimeId: string; content: unknown }[];
  readonly bindings: readonly {
    bindingId: string; agentId: string; projectId: string; groupId: string; memberId: string;
    originalLegacyBindingId: string; content: unknown;
  }[];
}

function reject(code: string): never { throw new LegacyConfigMigrationRequiredError(code); }

function projection(table: string, value: unknown): Record<string, string | number | null> {
  const r = encodeM2RowValue({ table, value });
  if (!r.ok) reject(`commit_a_${table}_encode_failed`);
  const out: Record<string, string | number | null> = {};
  for (const [k, c] of Object.entries((r.value as { cells: Record<string, { kind: string; value?: string; decimal?: string }> }).cells)) {
    out[k] = c.kind === "null" ? null : c.kind === "integer" ? Number(c.decimal) : c.value ?? "";
  }
  return out;
}

function insertProjection(tx: DbTransaction, table: string, row: Record<string, string | number | null>, columns: readonly string[]) {
  const names = columns.join(", ");
  const marks = columns.map(() => "?").join(", ");
  return tx.exec(`INSERT INTO ${table} (${names}) VALUES (${marks})`, columns.map(c => row[c] ?? null));
}

const RECEIPT_COLUMNS = [
  "id", "request_id", "plan_id", "plan_digest", "physical_source_ref", "snapshot_receipt_ref", "capture_id",
  "capture_source_digest", "capture_artifact_digest", "schema_before_digest", "schema_after_digest",
  "guard_transition_json", "allowed_delta_ref", "target_rows_digest", "source_to_target_manifest_ref",
  "payload_json", "payload_digest",
] as const;
const AUTHORITY_COLUMNS = ["singleton", "format_version", "owner", "activation_id", "source_binding_ref"] as const;

export function createCommitAService(options: { db: DbDriver; now?: () => string }) {
  const { db } = options;
  const now = options.now ?? (() => new Date().toISOString());

  return {
    /** 提交 A：全部写入在单一物理事务内；任何失败整批回滚，不产生半接管。 */
    async commit(input: CommitAInput): Promise<{ activationId: string; profiles: number; bindings: number }> {
      return db.transaction(async tx => {
        // 幂等前置：已有权威行时只允许「已是本 activationId 的 profile 权威」向前，不重复整批
        const existing = await tx.query<Record<string, unknown>>("SELECT * FROM config_authority");
        if (existing.length > 1) reject("config_authority_ambiguous");
        if (existing.length === 1) {
          const row = existing[0]!;
          if (row["owner"] !== "profile" || row["activation_id"] !== input.activationId) {
            throw new ConflictError("config_authority_already_taken_over");
          }
          return { activationId: input.activationId, profiles: 0, bindings: 0 };
        }

        // 1) 捕获行（v25 复合 FK 的父行）
        await tx.exec(`INSERT INTO legacy_config_captures
          (id, physical_source_ref, source_digest, artifact_digest, capture_json, snapshot_receipt_ref)
          VALUES (?, ?, ?, ?, ?, ?)`,
          [input.capture.captureId, canonicalJson(input.physicalSourceRef), input.capture.sourceDigest,
           input.capture.artifactDigest, input.capture.captureJson, canonicalJson(input.snapshotReceiptRef)]);

        // 2) 激活回执行：body + DB 推导 ref。payload 自带 ref 必须显式拒绝——
        // encodeM2RowValue 只校验 ref.digest==hash(body)，不能证明 ref 来自 DB 列。
        if (Object.hasOwn(input.receiptBody, "ref")) reject("config_activation_receipt_ref_override");
        const receiptValue = {
          ...input.receiptBody,
          ref: { activationId: input.activationId, digest: input.payloadDigest },
          planRef: { planId: input.planId, digest: input.planDigest },
          physicalSourceRef: input.physicalSourceRef,
          snapshotReceiptRef: input.snapshotReceiptRef,
          captureRef: { captureId: input.capture.captureId, sourceDigest: input.capture.sourceDigest,
            artifactDigest: input.capture.artifactDigest },
        };
        const receiptRow = projection("config_activation_receipts", receiptValue);
        await insertProjection(tx, "config_activation_receipts", receiptRow, RECEIPT_COLUMNS);

        // 3) 整批 profile/binding 映射（v22 头 + 版本 + compat）
        for (const p of input.profiles) {
          const head = await tx.query("SELECT agent_id FROM agent_profiles WHERE agent_id = ?", [p.agentId]);
          if (head.length > 0) throw new ConflictError("profile_already_exists");
          const digest = stableDigest(p.content);
          const at = now();
          await tx.exec(`INSERT INTO agent_profiles (agent_id, current_revision, legacy_runtime_id,
            compat_runtime_revision, created_at, updated_at) VALUES (?, 1, ?, 1, ?, ?)`,
            [p.agentId, p.legacyRuntimeId, at, at]);
          await tx.exec(`INSERT INTO agent_profile_versions (agent_id, revision, content_json, content_digest,
            default_role_id, default_role_revision, compat_runtime_revision, created_at)
            VALUES (?, 1, ?, ?, NULL, NULL, 1, ?)`, [p.agentId, canonical(p.content), digest, at]);
          await tx.exec(`INSERT INTO config_compat_revisions (scope, subject_id, revision, compat_revision, created_at)
            VALUES ('profile', ?, 1, 1, ?)`, [p.agentId, at]);
        }
        for (const b of input.bindings) {
          const head = await tx.query("SELECT id FROM group_bindings WHERE id = ?", [b.bindingId]);
          if (head.length > 0) throw new ConflictError("binding_already_exists");
          const digest = stableDigest(b.content);
          const at = now();
          // v22 CHECK：current_attachment_id/state/current_compat_binding_revision 必须全 NULL 或全非 NULL。
          // 本片尚未接 attachment（属提交 B/激活），故三者全 NULL。
          await tx.exec(`INSERT INTO group_bindings (id, project_id, group_id, member_id, agent_id,
            current_revision, original_legacy_binding_id, current_attachment_id, current_attachment_state,
            current_compat_binding_revision, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 1, ?, NULL, NULL, NULL, ?, ?)`,
            [b.bindingId, b.projectId, b.groupId, b.memberId, b.agentId, b.originalLegacyBindingId, at, at]);
          await tx.exec(`INSERT INTO group_binding_config_versions (binding_id, revision, content_json,
            content_digest, role_id, role_revision, compat_execution_binding_id, compat_binding_revision, created_at)
            VALUES (?, 1, ?, ?, NULL, NULL, NULL, NULL, ?)`, [b.bindingId, canonical(b.content), digest, at]);
          // 头/版本 compat 列为 NULL（未激活 attachment 时无旧 execution binding 映射）；compat_revisions 表仍记 1/1。
          await tx.exec(`INSERT INTO config_compat_revisions (scope, subject_id, revision, compat_revision, created_at)
            VALUES ('binding', ?, 1, 1, ?)`, [b.bindingId, at]);
        }

        // 4) 权威行：owner=profile + activation_id，提交 A 后封写由 reader 阶段语义保证
        const sourceBindingValue = { contract: "m2-source-binding/r1", kind: "local",
          physicalSourceRef: input.physicalSourceRef,
          activation: { activationId: input.activationId, digest: input.payloadDigest } };
        const authorityRow = projection("config_authority", {
          singleton: 1, formatVersion: 1, owner: "profile",
          activationId: input.activationId, sourceBinding: sourceBindingValue,
        });
        await insertProjection(tx, "config_authority", authorityRow, AUTHORITY_COLUMNS);

        return { activationId: input.activationId, profiles: input.profiles.length, bindings: input.bindings.length };
      });
    },
  };
}

function canonical(value: unknown): string { return canonicalJson(value); }
function stableDigest(value: unknown): string { return digestJson(value); }
