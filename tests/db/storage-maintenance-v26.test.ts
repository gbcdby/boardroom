import test from "node:test";
import assert from "node:assert/strict";
import { identityFixture, identityEngines, identitySkip } from "../helpers/identity-fixture.ts";

for (const engine of identityEngines) {
  test(`${engine} v26 预备列：两列添加、旧行保留、列初值 NULL、协议仍为 v1`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      const cols = async (table: string) => {
        const rows = engine === "postgres"
          ? await f.db.query("SELECT column_name FROM information_schema.columns WHERE table_name = ? AND table_schema = current_schema() ORDER BY ordinal_position", [table])
          : await f.db.query(`PRAGMA table_info(${table})`);
        return rows.map(r => String(engine === "postgres" ? r["column_name"] : r["name"]));
      };
      assert.ok((await cols("storage_maintenance")).includes("profile_takeover_terminal_json"));
      const clientCols = await cols("storage_source_clients");
      assert.ok(clientCols.includes("writer_format_digest"));

      const m = await f.db.query<Record<string, unknown>>("SELECT * FROM storage_maintenance WHERE singleton = 1");
      assert.equal(m.length, 1);
      assert.equal(m[0]!["protocol_version"], 1);
      assert.equal(m[0]!["profile_takeover_terminal_json"], null, "初值 NULL，不写 terminal");
      const clients = await f.db.query<Record<string, unknown>>("SELECT * FROM storage_source_clients LIMIT 1");
      if (clients.length > 0) {
        assert.equal(clients[0]!["writer_format_digest"], null, "writer_format_digest 初值 NULL");
        assert.equal(clients[0]!["protocol_version"], 1);
      }
      // 旧行关键字段保留
      assert.ok(typeof m[0]!["database_instance_id"] === "string" && String(m[0]!["database_instance_id"]).length > 0);
      assert.ok(typeof m[0]!["guard_manifest_digest"] === "string");
    } finally { await f.close(); }
  });

  test(`${engine} v26 后协议 CHECK 仍拒绝 protocol_version=2（协议升级属后续切片）`, { skip: identitySkip(engine) }, async () => {
    const f = await identityFixture(engine);
    try {
      await assert.rejects(
        f.db.exec("UPDATE storage_maintenance SET protocol_version = 2 WHERE singleton = 1"),
        /CHECK|check constraint/i,
        "协议 CHECK 仍为 v1，必须拒绝 v2",
      );
    } finally { await f.close(); }
  });
}
