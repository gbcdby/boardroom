import Database from "better-sqlite3";
import { MaintenanceFailure } from "./error.ts";
import { ArtifactStore } from "./objects.ts";
import { sqliteGuardManifest } from "../schema-guards.ts";
import type { DbTransaction } from "../../db/driver.ts";
import { createControllerOwner, awaitControllerAdmission, finishControllerCommandOwner, rememberControllerStore,
  recordControllerFailure } from "./controller-owner.ts";
import { loadPersistedPlan } from "./plan.ts";
import { prepareV25Takeover } from "../../identity/v25-takeover-prepare.ts";
import { computeV25CatalogDigests } from "../../identity/v25-catalog-digests.ts";
import { applyV25TakeoverActions } from "../../identity/v25-takeover-apply.ts";
import { collectP1ViewsFromTx } from "../../identity/m2-p1-tx-collector.ts";
import { collectV25KeyObservation } from "../../identity/v25-key-views.ts";
import { assessV25TakeoverCompletion } from "../../identity/v25-takeover-completion.ts";
import { buildV25TakeoverJournal } from "../../identity/v25-takeover-journal.ts";
import { commitV25TakeoverInTx } from "./v25-takeover-commit.ts";
import { FROZEN_P1_UNIVERSE_DIGEST } from "../../identity/v25-takeover-migration.ts";
import type { RunV25TakeoverCommand } from "./controller-command.ts";
import type { MaintenanceResult, MaintenanceServiceOptions, OperationMutex, SourceLock } from "./types.ts";

function reject(subject: string): never { throw new MaintenanceFailure("request_conflict", subject); }

/**
 * 3B 受控迁移受信 service 入口。只支持 sqlite（PG fail-closed，与提交 A 一致）。
 * 所有 digest 来自真实观察/已登记 artifact，无占位。迁移完成仍 sealed+v2+terminal=null，
 * 只推进 journal 三字段，为提交 B 保留前置。
 */
export async function runV25Takeover(options: MaintenanceServiceOptions,
  command: RunV25TakeoverCommand): Promise<MaintenanceResult> {
  const request = command.request;
  if (request.expectedPhase !== "s2_profile_committed") reject("run-v25-takeover-phase");
  const plan = await loadPersistedPlan(request.plan, request.expectedSource);
  const owner = await createControllerOwner(options, plan);
  const { adapter } = owner;
  const failures: unknown[] = [];
  let heldLock: SourceLock | undefined, mutex: OperationMutex | undefined;
  try {
    await awaitControllerAdmission(owner);
    if (adapter.dialect !== "sqlite") reject("run-v25-takeover-dialect");
    const descriptor = options.environment.databaseDescriptor;
    if (descriptor.kind !== "sqlite") reject("run-v25-takeover-source");
    const store = await ArtifactStore.open(request.plan.controlRoot, request.expectedSource);
    rememberControllerStore(owner, store);

    // requestDigest 沿用提交 A：从 plan artifact body 读取，不用命令 request 重算。
    const planRef = await store.resolveJsonRef("m2-takeover-plan", request.takeoverPlanDigest);
    const planBody = await store.readJson(planRef, "m2-takeover-plan") as { requestDigest?: string };
    if (!planBody || typeof planBody.requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(planBody.requestDigest))
      throw new MaintenanceFailure("snapshot_invalid", "v25-takeover-plan");
    const requestDigest = planBody.requestDigest;

    const observed = await adapter.observe();
    if (observed.state.admission !== "sealed") reject("run-v25-takeover-window");
    mutex = await adapter.acquireMutex(store.identity, observed.state);

    return await adapter.withSourceLock("control", async lock => {
      heldLock = lock;
      await lock.assertHeld();
      const state = (await lock.observe()).state;
      // 前态：sealed + terminal null + journalDigest 匹配。COMMIT 后重入因 digest 改变被拒（fail-closed）。
      if (state.admission !== "sealed" || state.journalDigest !== request.expectedJournalDigest)
        throw new MaintenanceFailure("source_changed");
      const journalRecordRef = state.journalRecordRef, journalDigest = state.journalDigest;
      if (!journalRecordRef || !journalDigest) throw new MaintenanceFailure("source_changed");

      const db = new Database(descriptor.sqlitePath, { readonly: true, fileMustExist: true });
      try {
        const digests = computeV25CatalogDigests(db);
        const prepared = await prepareV25Takeover({
          db, store, source: request.expectedSource,
          targetSchemaArtifacts: request.targetSchemaArtifacts,
          beforeCatalogDigest: digests.beforeCatalogDigest, afterCatalogDigest: digests.afterCatalogDigest,
          guardBeforeDigest: digests.guardBeforeDigest, guardAfterDigest: digests.guardAfterDigest,
        });
        return await lock.withTrustedTransaction(async tx => {
          const controlBefore = (await tx.query<Record<string, string | number | null>>("SELECT * FROM storage_maintenance"))[0]!;
          if (Number(controlBefore.protocol_version) !== 2 || controlBefore.admission !== "sealed"
            || controlBefore.profile_takeover_terminal_json !== null
            || controlBefore.journal_digest !== request.expectedJournalDigest) throw new MaintenanceFailure("source_changed");

          // createSql 从已验证 target schema artifact 读取，按 sha256 索引；不信任命令提供正文。
          const createSqlByHash = new Map<string, string>();
          for (const declaration of request.targetSchemaArtifacts) {
            const schema = prepared.verified.get(declaration.table)!;
            const ref = await store.resolveJsonRef("v25-takeover-target-schema", declaration.artifactDigest);
            const body = await store.readJson(ref, "v25-takeover-target-schema") as { createSql?: string };
            if (typeof body.createSql !== "string") throw new MaintenanceFailure("snapshot_invalid", "v25-takeover-target-schema");
            createSqlByHash.set(schema.createSqlSha256, body.createSql);
          }
          await applyV25TakeoverActions(tx, prepared.actionPlan, createSqlByHash);

          // 迁移后完成判定 r2：列/序/类型 + uniqueKeys 包含性 + fk_check 闭环，否则回滚。
          const { expected, actual } = await collectP1ViewsFromTx(tx);
          const keys = await collectV25KeyObservation(tx);
          const completion = assessV25TakeoverCompletion(expected, actual, keys);
          if (!completion.complete) throw new Error("v25_takeover:migration_incomplete");
          // proof 用 putJson 发布，journal 只引用其真实 sha256（= digestJson(proof)）。
          const completionProofRef = await store.putJson("v25-takeover-completion-proof", completion.proof);
          await store.confirmDurable(completionProofRef);
          if (completionProofRef.sha256 !== completion.digest)
            throw new Error("v25_takeover:completion_proof_digest");

          // 新建表没有守卫触发器；按确定性 SQL 补装，保证迁移后所有非控制表受 guard 保护。
          await installMissingGuardsInTx(tx);
          // 验证 guard 完整性并取迁移后真实 manifest（用于刷新 control 的 guard_manifest_digest）。
          // 注意：CREATE TABLE 改变表集合，manifest 值必然变化，不能用迁移前的值做相等断言。
          const guardAfterManifest = await computeGuardInTx(tx);

          // archives 从真实归档 artifact 展开：额外列按表、额外表各一项，digest 为 artifact 的真实 sha256。
          const archives = prepared.archiveRef ? [
            ...prepared.archive.value.columns.map(item => ({
              ref: prepared.archiveRef!.ref, sha256: prepared.archiveRef!.sha256, digest: prepared.archiveRef!.sha256,
              table: item.table, columns: item.columns as readonly string[],
            })),
            ...prepared.archive.value.tables.map(item => ({
              ref: prepared.archiveRef!.ref, sha256: prepared.archiveRef!.sha256, digest: prepared.archiveRef!.sha256,
              table: item.table, columns: item.columns as readonly string[],
            })),
          ] : [];
          const previousArtifact = await store.readAnchoredJournal({ ref: journalRecordRef, sha256: journalDigest });
          const journal = buildV25TakeoverJournal({
            migrationId: plan.migrationId, source: request.expectedSource,
            plan: { ref: request.plan.immutablePlan.ref, sha256: request.plan.immutablePlan.sha256, bytes: request.plan.immutablePlan.bytes },
            requestId: request.requestId, requestDigest,
            predecessor: { record: { artifactId: journalRecordRef, digest: journalDigest }, sequence: state.journalSequence },
            previousArtifact,
            fenceEpoch: state.fenceEpoch, ownerGeneration: state.ownerGeneration,
            beforeCatalogDigest: digests.beforeCatalogDigest, afterCatalogDigest: digests.afterCatalogDigest,
            frozenUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST,
            contractDigest: prepared.contract.digest, planSummaryDigest: prepared.summary.digest,
            archives, targetSchemas: request.targetSchemaArtifacts, completionProofDigest: completionProofRef.sha256,
          });
          const journalRef = await store.putJson("journal", journal);
          await store.confirmDurable(journalRef);
          await commitV25TakeoverInTx(tx, { expectedControl: controlBefore,
            after: { journalRecordRef: journalRef.ref, journalDigest: journalRef.sha256,
              journalSequence: String(journal.sequence), guardManifestDigest: guardAfterManifest } });
          return { status: "s2_profile_committed" as const, phase: "s2_profile_committed" as const,
            ref: { migrationId: plan.migrationId, source: observed.source, planDigest: request.plan.planDigest,
              fenceEpoch: state.fenceEpoch, journal: journalRef, journalSequence: journal.sequence,
              ownerGeneration: state.ownerGeneration } };
        });
      } finally { db.close(); }
    });
  } catch (error) { recordControllerFailure(owner, failures, error); throw error; }
  finally { await finishControllerCommandOwner(owner, mutex, heldLock, failures, "run-v25-takeover"); }
}

async function computeGuardInTx(tx: DbTransaction): Promise<string> {
  // 与 sqliteGuardManifestFromRows 同语义：从事务内真实表/触发器算 guard manifest。
  const { sqliteGuardManifestFromRows } = await import("../schema-guards.ts");
  const tableNames = (await tx.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
    .map(r => r.name).filter(n => n !== "storage_maintenance" && n !== "storage_source_clients");
  const triggers = await tx.query<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'");
  return sqliteGuardManifestFromRows(tableNames, triggers, 2);
}

/** 为事务内新建、尚无守卫触发器的非控制表安装确定性 br_storage_ 触发器（幂等）。 */
async function installMissingGuardsInTx(tx: DbTransaction): Promise<void> {
  const { sqliteGuardTriggersForTables } = await import("../schema-guards.ts");
  const tableNames = (await tx.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
    .map(r => r.name).filter(n => n !== "storage_maintenance" && n !== "storage_source_clients");
  const installed = new Set((await tx.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%'")).map(r => r.name));
  for (const { name, sql } of sqliteGuardTriggersForTables(tableNames)) {
    if (installed.has(name)) continue;
    await tx.exec(sql);
    installed.add(name);
  }
}
