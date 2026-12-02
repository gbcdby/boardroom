import test from "node:test";
import assert from "node:assert/strict";
import { identityFixture, identityEngines, identitySkip } from "../helpers/identity-fixture.ts";

const RECEIPT_COLUMNS = [
  "id", "request_id", "plan_id", "plan_digest", "physical_source_ref", "snapshot_receipt_ref", "capture_id",
  "capture_source_digest", "capture_artifact_digest", "schema_before_digest", "schema_after_digest",
  "guard_transition_json", "allowed_delta_ref", "target_rows_digest", "source_to_target_manifest_ref",
  "payload_json", "payload_digest",
];
const CAPTURE_COLUMNS = ["id", "physical_source_ref", "source_digest", "artifact_digest", "capture_json", "snapshot_receipt_ref"];

for (const engine of identityEngines) {
  test(`${engine} v25 legacy_config_captures 合同 + 收据表重建保留列/守卫/FK`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const cols = async (table: string) => {
        const rows = engine === "postgres"
          ? await f.db.query("SELECT column_name FROM information_schema.columns WHERE table_name = ? AND table_schema = current_schema() ORDER BY ordinal_position", [table])
          : await f.db.query(`PRAGMA table_info(${table})`);
        return rows.map(r => String(engine === "postgres" ? r["column_name"] : r["name"]));
      };
      assert.deepEqual(await cols("legacy_config_captures"), CAPTURE_COLUMNS);
      assert.deepEqual(await cols("config_activation_receipts"), RECEIPT_COLUMNS, "重建后收据仍为 17 列");

      // 合法 capture triple → 收据可插入
      const zeros = "0".repeat(64);
      await f.db.exec(`INSERT INTO legacy_config_captures
        (id, physical_source_ref, source_digest, artifact_digest, capture_json, snapshot_receipt_ref)
        VALUES (?, ?, ?, ?, ?, ?)`, ["cap-1", "src", zeros, zeros, "{}", "snap"]);
      const receiptValues = ["r-1", "req-1", "plan-1", zeros, "src", "snap", "cap-1", zeros, zeros, zeros, zeros,
        "{}", "delta", zeros, "manifest", "{}", zeros];
      const names = RECEIPT_COLUMNS.join(", ");
      const marks = RECEIPT_COLUMNS.map(() => "?").join(", ");
      await f.db.exec(`INSERT INTO config_activation_receipts (${names}) VALUES (${marks})`, receiptValues);

      // 悬空 capture triple 被拒
      await assert.rejects(
        f.db.exec(`INSERT INTO config_activation_receipts (${names}) VALUES (${marks})`,
          receiptValues.map((v, i) => i === 6 ? "cap-missing" : i === 0 ? "r-2" : i === 1 ? "req-2" : v)),
        "悬空 capture triple 必须被 FK 拒绝",
      );
      // 守卫仍在：UPDATE 与 DELETE 均被拒
      await assert.rejects(
        f.db.exec("UPDATE config_activation_receipts SET request_id = ? WHERE id = ?", ["req-3", "r-1"]),
        "重建后 UPDATE 守卫仍生效",
      );
      await assert.rejects(
        f.db.exec("DELETE FROM config_activation_receipts WHERE id = ?", ["r-1"]),
        "重建后 DELETE 守卫仍生效",
      );
      // config_authority.activation_id 的 FK 在重建后仍指向收据表
      await assert.rejects(
        f.db.exec(`INSERT INTO config_authority (singleton, format_version, owner, activation_id, source_binding_ref)
          VALUES (1, 1, 'profile', 'missing-receipt', 'src')`),
        "重建后 activation_id FK 仍生效",
      );
    } finally { await f.close(); }
  });
}
