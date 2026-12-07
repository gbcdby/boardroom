import assert from "node:assert/strict";
import test from "node:test";
import type { DbRow, DbTransaction } from "../src/server/db/driver.ts";
import { commitV25TakeoverInTx } from "../src/server/storage/maintenance/v25-takeover-commit.ts";

function v2Row(overrides: Record<string, string | number | null> = {}): Record<string, string | number | null> {
  return {
    singleton: 1, database_instance_id: "d".repeat(32), control_root_json: null, mutex_identity_json: null,
    fence_epoch: 0, admission: "sealed", active_migration_id: null, plan_digest: null,
    owner_generation: 1, journal_record_ref: `journals/x/1-${"a".repeat(64)}.json`,
    journal_digest: "a".repeat(64), journal_sequence: 1, protocol_version: 2,
    guard_manifest_digest: "b".repeat(64), profile_takeover_terminal_json: null, ...overrides,
  };
}
function mockTx(row: Record<string, string | number | null>) {
  let current = { ...row };
  let lastUpdate = "";
  const tx: DbTransaction = {
    async query<T extends DbRow>(sql: string) {
      if (sql.startsWith("SELECT * FROM storage_maintenance")) return [{ ...current }] as T[];
      return [] as T[];
    },
    async exec(sql: string, params: readonly unknown[] = []) {
      lastUpdate = sql;
      // 模拟 CAS：按 WHERE 的 expected 值判断（取 params 后半段）
      const setMatch = /SET journal_record_ref=\?,journal_digest=\?,journal_sequence=\?,guard_manifest_digest=\?/.test(sql);
      if (setMatch && params.length === 19) {
        const expected = params.slice(4) as (string | number | null)[];
        const keys = Object.keys(current);
        const ok = keys.every((k, i) => expected[i] === null ? current[k] === null : String(expected[i]) === String(current[k]));
        if (!ok) return 0;
        current = { ...current, journal_record_ref: params[0] as string, journal_digest: params[1] as string,
          journal_sequence: params[2] as number | string, guard_manifest_digest: params[3] as string };
        return 1;
      }
      return 0;
    },
  };
  return { tx, get current() { return current; }, get lastUpdate() { return lastUpdate; } };
}

test("V25COMMIT-01: 合法 CAS 推进 journal 三字段+guard digest，terminal/protocol/admission 不变", async () => {
  const row = v2Row();
  const m = mockTx(row);
  const after = { journalRecordRef: "journals/x/2", journalDigest: "c".repeat(64), journalSequence: "2", guardManifestDigest: "d".repeat(64) };
  await commitV25TakeoverInTx(m.tx, { expectedControl: row, after });
  assert.equal(Number(m.current.journal_sequence), 2);
  assert.equal(m.current.journal_digest, after.journalDigest);
  assert.equal(m.current.guard_manifest_digest, after.guardManifestDigest);
  assert.equal(m.current.protocol_version, 2);
  assert.equal(m.current.admission, "sealed");
  assert.equal(m.current.profile_takeover_terminal_json, null);
});

test("V25COMMIT-02: expected 不符（并发改动）或非前态一律拒绝", async () => {
  const row = v2Row();
  const m = mockTx(row);
  const after = { journalRecordRef: "journals/x/2", journalDigest: "c".repeat(64), journalSequence: "2", guardManifestDigest: "d".repeat(64) };
  await assert.rejects(commitV25TakeoverInTx(m.tx, { expectedControl: v2Row({ journal_sequence: 999 }), after }), /source_changed/);
  const m2 = mockTx(v2Row({ admission: "open" }));
  await assert.rejects(commitV25TakeoverInTx(m2.tx, { expectedControl: v2Row({ admission: "open" }), after }), /source_changed/);
  const m3 = mockTx(v2Row({ profile_takeover_terminal_json: "{}" }));
  await assert.rejects(commitV25TakeoverInTx(m3.tx, { expectedControl: v2Row({ profile_takeover_terminal_json: "{}" }), after }), /source_changed/);
});
