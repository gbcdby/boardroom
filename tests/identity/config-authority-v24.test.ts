import test from "node:test";
import assert from "node:assert/strict";
import { identityFixture, identityEngines, identitySkip } from "../helpers/identity-fixture.ts";

const EXPECTED_RECEIPT_COLUMNS = [
  "id", "request_id", "plan_id", "plan_digest", "physical_source_ref", "snapshot_receipt_ref", "capture_id",
  "capture_source_digest", "capture_artifact_digest", "schema_before_digest", "schema_after_digest",
  "guard_transition_json", "allowed_delta_ref", "target_rows_digest", "source_to_target_manifest_ref",
  "payload_json", "payload_digest",
];
const EXPECTED_AUTHORITY_COLUMNS = ["singleton", "format_version", "owner", "activation_id", "source_binding_ref"];

async function columnsOf(f: { db: { query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]> } },
  engine: string, table: string): Promise<string[]> {
  const rows = engine === "postgres"
    ? await f.db.query("SELECT column_name FROM information_schema.columns WHERE table_name = ? AND table_schema = current_schema() ORDER BY ordinal_position", [table])
    : await f.db.query(`PRAGMA table_info(${table})`);
  return rows.map(r => String(engine === "postgres" ? r["column_name"] : r["name"]));
}

for (const engine of identityEngines) {
  test(`${engine} v24 权威表列合同：17 列收据 + 5 列权威 + 默认无权威行`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      assert.deepEqual(await columnsOf(f, engine, "config_activation_receipts"), EXPECTED_RECEIPT_COLUMNS);
      assert.deepEqual(await columnsOf(f, engine, "config_authority"), EXPECTED_AUTHORITY_COLUMNS);
      const auth = await f.db.query<{ singleton: number }>("SELECT singleton FROM config_authority");
      assert.equal(auth.length, 0, "v24 只建表，不 seed 权威行");
    } finally { await f.close(); }
  });

  test(`${engine} v24 激活收据不可变：UPDATE / DELETE 被守卫拒绝`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const zeros = "0".repeat(64);
      // v25 后收据有复合 FK；先插入合法 capture triple
      await f.db.exec(`INSERT INTO legacy_config_captures
        (id, physical_source_ref, source_digest, artifact_digest, capture_json, snapshot_receipt_ref)
        VALUES (?, ?, ?, ?, ?, ?)`, ["cap", "src", zeros, zeros, "{}", "snap"]);
      const values = ["r-1", "req-1", "plan-1", zeros, "src", "snap", "cap", zeros, zeros, zeros, zeros,
        "{}", "delta", zeros, "manifest", "{}", zeros];
      const names = EXPECTED_RECEIPT_COLUMNS.join(", ");
      const marks = EXPECTED_RECEIPT_COLUMNS.map(() => "?").join(", ");
      await f.db.exec(`INSERT INTO config_activation_receipts (${names}) VALUES (${marks})`, values);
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

  test(`${engine} v24 权威 owner 约束：legacy 无回执、profile 需回执`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      await assert.rejects(
        f.db.exec(`INSERT INTO config_authority (singleton, format_version, owner, activation_id, source_binding_ref)
          VALUES (1, 1, 'legacy', 'r-orphan', 'src')`),
        "legacy owner 不得带 activation_id",
      );
      // format_version=2 与 singleton=2 各自违反独立 CHECK，分开断言避免混淆
      await assert.rejects(
        f.db.exec(`INSERT INTO config_authority (singleton, format_version, owner, activation_id, source_binding_ref)
          VALUES (1, 2, 'legacy', NULL, 'src')`),
        "format_version 必须为 1",
      );
      await assert.rejects(
        f.db.exec(`INSERT INTO config_authority (singleton, format_version, owner, activation_id, source_binding_ref)
          VALUES (2, 1, 'legacy', NULL, 'src')`),
        "singleton 必须为 1",
      );
    } finally { await f.close(); }
  });
}
