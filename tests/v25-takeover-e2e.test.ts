import assert from "node:assert/strict";
import test from "node:test";
import { serviceFixture } from "./fixtures/maintenance-service.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import { materializeAllV25TargetDdl } from "../src/server/identity/v25-target-ddl-materializer.ts";
import { publishVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-publisher.ts";
import Database from "better-sqlite3";

const sourceFileTest = process.platform === "linux" ? test : test.skip;

/** 读取真实库内可满足外键父键的唯一键（unique、非 partial、origin u/c），按 seqno 还原列序。 */
function readUniqueKeyTuples(db: Database.Database, table: string): string[][] {
  const list = db.prepare(`PRAGMA index_list(${JSON.stringify(table)})`).all() as
    { readonly name: string; readonly unique: number; readonly origin: string; readonly partial: number }[];
  return list
    .filter(row => row.unique === 1 && row.partial === 0 && (row.origin === "u" || row.origin === "c"))
    .map(row => (db.prepare(`PRAGMA index_xinfo(${JSON.stringify(row.name)})`).all() as
      { readonly seqno: number; readonly key: number; readonly name: string | null }[])
      .filter(item => item.key === 1)
      .sort((a, b) => a.seqno - b.seqno)
      .map(item => item.name ?? ""));
}

// 真实 sealed C3 链：prepare-takeover-plan → commit-profile-takeover → run-v25-takeover。
// 仍保持裁决 A：terminal 为空，不开放写入，不执行提交 B。
sourceFileTest("V25-E2E-01: producer 到 3B 的完整受控迁移链在真实 sealed SQLite 上跑通", async () => {
  const f = await serviceFixture("sqlite", { sessions: false, validLegacyConfig: true, legacyBaseline: true });
  try {
    const ready = await f.service.runMaintenanceServiceCommand(f.options, {
      operation: "resume-migration", request: { ...f.request, requestId: "e2e-ready" },
    });
    assert.equal(ready.status, "snapshot_ready");
    if (ready.status !== "snapshot_ready") throw new Error("snapshot_ready required");

    const store = await ArtifactStore.open(f.reference.controlRoot, f.plan.source);
    const catalogDigest = "3".repeat(64);
    const ddl = materializeAllV25TargetDdl({ source: f.reference.immutablePlan, sourceCatalogDigest: catalogDigest });
    const published = await publishVerifiedTargetSchemas(store, f.reference.immutablePlan, catalogDigest,
      ddl.map(item => ({ table: item.table, createSql: item.createSql })));
    const targetSchemaArtifacts = published.map(item => ({
      table: item.table, artifactDigest: item.artifactDigest, createSqlSha256: item.createSqlSha256,
    }));

    const prepared = await f.service.runMaintenanceServiceCommand(f.options, {
      operation: "prepare-takeover-plan",
      request: { plan: f.reference, expectedSource: f.plan.source, requestId: "e2e-prepare",
        planId: "plan-e2e", activationId: "activation-e2e", expectedPhase: "snapshot_ready",
        expectedJournalDigest: ready.ref.journal.sha256, snapshotReceiptDigest: ready.snapshot.sha256,
        targetSchemaArtifacts },
    });
    assert.equal(prepared.status, "takeover_plan_ready");
    if (prepared.status !== "takeover_plan_ready") throw new Error("takeover_plan_ready required");

    const committed = await f.service.runMaintenanceServiceCommand(f.options, {
      operation: "commit-profile-takeover",
      request: { plan: f.reference, expectedSource: f.plan.source, requestId: "e2e-commit",
        expectedPhase: "snapshot_ready", expectedJournalDigest: ready.ref.journal.sha256,
        takeoverPlanDigest: prepared.plan.sha256 },
    });
    assert.equal(committed.status, "s2_profile_committed");
    if (committed.status !== "s2_profile_committed") throw new Error("commit A required");

    const migrated = await f.service.runMaintenanceServiceCommand(f.options, {
      operation: "run-v25-takeover",
      request: { plan: f.reference, expectedSource: f.plan.source, requestId: "e2e-v25",
        expectedPhase: "s2_profile_committed", expectedJournalDigest: committed.ref.journal.sha256,
        takeoverPlanDigest: prepared.plan.sha256, targetSchemaArtifacts },
    });
    assert.equal(migrated.status, "s2_profile_committed");
    if (migrated.status !== "s2_profile_committed") throw new Error("3B completion required");

    const observed = await f.observe();
    assert.equal(observed.state.admission, "sealed");
    assert.equal(observed.state.protocolVersion, 2);

    // completion proof r2：journal 引用真实发布的 proof，豁免按冻结 catalog 机械派生。
    const journal = await store.readJson(migrated.ref.journal, "journal") as
      { readonly body?: { readonly evidence?: { readonly completionProofDigest?: string } } };
    const proofDigest = journal.body?.evidence?.completionProofDigest;
    assert.match(proofDigest ?? "", /^[a-f0-9]{64}$/);
    const proofRef = await store.resolveJsonRef("v25-takeover-completion-proof", proofDigest!);
    assert.equal(proofRef.sha256, proofDigest);
    const proof = await store.readJson(proofRef, "v25-takeover-completion-proof") as {
      readonly contract: string; readonly complete: boolean; readonly p1ForeignKeyComplete: boolean;
      readonly uniqueKeys: { readonly complete: boolean; readonly missingCount: number };
      readonly fkCheck: { readonly complete: boolean; readonly violationCount: number };
      readonly exemptIndexes: readonly unknown[]; readonly exemptionsDigest: string;
    };
    assert.equal(proof.contract, "m2-v25-takeover-completion/r2");
    assert.equal(proof.complete, true);
    assert.equal(proof.uniqueKeys.complete, true);
    assert.equal(proof.uniqueKeys.missingCount, 0);
    assert.equal(proof.fkCheck.complete, true);
    assert.equal(proof.fkCheck.violationCount, 0);
    assert.equal(proof.p1ForeignKeyComplete, false);
    assert.equal(proof.exemptIndexes.length, 3);
    assert.match(proof.exemptionsDigest, /^[a-f0-9]{64}$/);

    const descriptor = f.options.environment.databaseDescriptor;
    assert.equal(descriptor.kind, "sqlite");
    if (descriptor.kind !== "sqlite") throw new Error("sqlite descriptor required");
    const raw = new Database(descriptor.sqlitePath, { readonly: true, fileMustExist: true });
    try {
      const terminal = raw.prepare("SELECT profile_takeover_terminal_json FROM storage_maintenance WHERE singleton = 1")
        .get() as { profile_takeover_terminal_json: string | null };
      assert.equal(terminal.profile_takeover_terminal_json, null);

      // 3B create-index 的真实结果：三条冻结父键在库内存在，且可满足引用它们的外键。
      const keys = readUniqueKeyTuples(raw, "agent_runtime_bindings");
      for (const expected of [
        ["id", "group_binding_id"],
        ["id", "group_binding_id", "runtime_id"],
        ["id", "group_binding_id", "attachment_state"],
      ]) {
        assert.ok(keys.some(key => key.length === expected.length && key.every((name, index) => name === expected[index])),
          `missing unique key ${expected.join(",")}; observed ${JSON.stringify(keys)}`);
      }
      for (const table of ["agent_runtime_bindings", "config_detach_snapshots", "config_snapshots"]) {
        assert.deepEqual(raw.pragma(`foreign_key_check(${JSON.stringify(table)})`), [], `fk_check failed on ${table}`);
      }
    } finally { raw.close(); }
  } finally { await f.close(); }
});
