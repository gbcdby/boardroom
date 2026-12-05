import assert from "node:assert/strict";
import test from "node:test";
import { buildV25AddColumnDdl, V25_ADD_COLUMN_TYPES } from "../src/server/identity/v25-add-column-ddl.ts";

test("V25DDL-01: 冻结契约列生成确定性单条 ALTER TABLE，digest 稳定", () => {
  const input = { table: "agent_profiles", name: "new_col", declaredType: "TEXT" };
  const built = buildV25AddColumnDdl(input);
  assert.equal(built.body.sql, 'ALTER TABLE "agent_profiles" ADD COLUMN "new_col" TEXT');
  assert.match(built.digest, /^[a-f0-9]{64}$/);
  assert.equal(buildV25AddColumnDdl(input).digest, built.digest);
  assert.deepEqual([...V25_ADD_COLUMN_TYPES], ["BIGINT", "INTEGER", "TEXT"]);
});

test("V25DDL-02: 拒绝非白名单类型与注入型标识符", () => {
  const base = { table: "t", name: "c", declaredType: "TEXT" };
  assert.throws(() => buildV25AddColumnDdl({ ...base, declaredType: "TEXT DROP TABLE t" }), /invalid_declared_type/);
  assert.throws(() => buildV25AddColumnDdl({ ...base, declaredType: "BLOB" }), /invalid_declared_type/);
  assert.throws(() => buildV25AddColumnDdl({ ...base, name: "c; DROP" }), /invalid_column/);
  assert.throws(() => buildV25AddColumnDdl({ ...base, name: "c--x" }), /invalid_column/);
  assert.throws(() => buildV25AddColumnDdl({ ...base, table: 't";--' }), /invalid_table/);
  assert.throws(() => buildV25AddColumnDdl({ ...base, name: "" }), /invalid_column/);
  assert.throws(() => buildV25AddColumnDdl({ ...base, table: "a\nb" }), /invalid_table/);
});

test("V25DDL-03: 全部 835 个冻结标识符都能生成合法 DDL", async () => {
  const { buildAllP1SqliteColumnContracts } = await import("../src/server/identity/m2-history-column-contracts.ts");
  for (const table of buildAllP1SqliteColumnContracts()) {
    for (const column of table.value.columns) {
      const built = buildV25AddColumnDdl({ table: table.table, name: column.name, declaredType: column.declaredType });
      assert.ok(built.body.sql.startsWith("ALTER TABLE "));
      assert.ok(!/[;\n]/.test(built.body.sql));
    }
  }
});
