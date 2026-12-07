import assert from "node:assert/strict";
import Database from "better-sqlite3";
import test from "node:test";
import { sqliteGuardManifestForTables, sqliteGuardManifestFromRows, sqliteGuardTriggersForTables } from "../src/server/storage/schema-guards.ts";

test("V25GUARD-INST-01: 新表装确定性触发器后 guard manifest 可计算（STD-001 回归）", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE storage_maintenance (singleton INTEGER PRIMARY KEY, admission TEXT)");
  db.exec("INSERT INTO storage_maintenance VALUES (1,'sealed')");
  db.exec("CREATE TABLE existing (id TEXT)");
  db.exec("CREATE TABLE config_snapshots (id TEXT)"); // 新建表，无触发器

  const tables = ["existing", "config_snapshots"];
  const triggers = () => (db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'").all() as { name: string; sql: string }[]);
  // 未装触发器：manifest 纯计算仍可算（不检查库），但真实表集合的 manifest 应等于按集合算的值
  assert.equal(triggers().length, 0);

  // 安装确定性触发器（幂等）
  const installed = new Set(triggers().map(t => t.name));
  for (const { name, sql } of sqliteGuardTriggersForTables(tables)) {
    if (installed.has(name)) continue;
    db.exec(sql);
    installed.add(name);
  }
  assert.equal(triggers().length, tables.length * 3);

  // 装完后按纯函数算的 manifest 与按真实表集合一致
  const expected = sqliteGuardManifestForTables(tables, 2);
  const installedNames = triggers().map(t => t.name).sort();
  const expectedNames = sqliteGuardTriggersForTables(tables).map(t => t.name).sort();
  assert.deepEqual(installedNames, expectedNames);
  assert.match(expected, /^[a-f0-9]{64}$/);
  // 与 service 完全相同的验证路径：装完后按真实触发器集合算 manifest 不抛 guard_incomplete。
  const verified = sqliteGuardManifestFromRows(tables, triggers(), 2);
  assert.equal(verified, expected);
  db.close();
});
