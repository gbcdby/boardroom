import test from "node:test";
import assert from "node:assert/strict";
import { identityFixture, identityEngines, identitySkip } from "../helpers/identity-fixture.ts";
import { LegacyConfigMigrationRequiredError } from "../../src/server/db/errors.ts";

for (const engine of identityEngines) {
  test(`${engine} v24 config_authority + 激活回执：建表、守卫与默认无权威行`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      // 迁移已跑到最新（含 v24）；默认无 config_authority 行，未切 owner
      const auth = await f.db.query<{ singleton: number }>("SELECT singleton FROM config_authority");
      assert.equal(auth.length, 0, "v24 只建表，不 seed 权威行");
      // 收据不可变守卫：先插一行，再 UPDATE / DELETE 均被拒
      const at = new Date().toISOString();
      const zeros = "0".repeat(64);
      await f.db.exec(`INSERT INTO config_activation_receipts
        (id, request_id, plan_id, plan_digest, physical_source_ref, snapshot_receipt_ref,
         capture_id, capture_source_digest, capture_artifact_digest, schema_before_digest, schema_after_digest, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["r-1", "req-1", "plan-1", zeros, "src", "snap", "cap", zeros, zeros, zeros, zeros, at]);
      await assert.rejects(
        f.db.exec("UPDATE config_activation_receipts SET request_id = ? WHERE id = ?", ["req-2", "r-1"]),
        "收据 UPDATE 必须被守卫拒绝",
      );
      await assert.rejects(
        f.db.exec("DELETE FROM config_activation_receipts WHERE id = ?", ["r-1"]),
        "收据 DELETE 必须被守卫拒绝",
      );
      const rows = await f.db.query<{ id: string; request_id: string }>("SELECT id, request_id FROM config_activation_receipts");
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.request_id, "req-1", "守卫拒绝后原收据不变");
    } finally { await f.close(); }
  });
}
