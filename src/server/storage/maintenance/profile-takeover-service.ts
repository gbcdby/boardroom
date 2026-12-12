import { ArtifactStore } from "./objects.ts";
import { readM2RewriteFootprint } from "../../identity/m2-rewrite-footprint.ts";
import { buildM2ControlSchemaSql } from "../../identity/m2-control-schema-sql.ts";
import { applyM2ControlSchemaSql } from "../../identity/m2-control-schema-apply.ts";
import { buildCommitAInputFromTakeoverPlan } from "../../identity/takeover-plan-artifact.ts";
import { buildProfileCommitJournal, profileCommitJournalTakeoverRefs } from "../../identity/profile-commit-journal.ts";
import { collectP1ViewsFromTx } from "../../identity/m2-p1-tx-collector.ts";
import { projectedAfterViews, takeoverSchemaDigest, verifyTakeoverEvidenceBeforeCommit, type GuardEvidenceLike } from "../../identity/m2-takeover-evidence-verifier.ts";
import { MAINTENANCE_EVIDENCE_CONTRACTS } from "../../identity/m2-maintenance-evidence.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "../../identity/internal/m2-profile-writer-contract.ts";
import { sqliteGuardManifestFromRows, sqliteGuardManifestForTables, STORAGE_CONTROL_TABLES } from "../schema-guards.ts";
import { COMMIT_A_DDL, COMMIT_A_TABLES } from "../../identity/m2-takeover-a-ddl.ts";
import { commitProfileTakeoverInTx } from "./profile-takeover-commit.ts";
import { loadPersistedPlan } from "./plan.ts";
import { createControllerOwner, awaitControllerAdmission, finishControllerCommandOwner, rememberControllerStore,
  recordControllerFailure } from "./controller-owner.ts";
import { MaintenanceFailure } from "./error.ts";
import type { CommitProfileTakeoverCommand } from "./controller-command.ts";
import type { MaintenanceResult, MaintenanceServiceOptions, OperationMutex, SourceLock } from "./types.ts";

function reject(subject: string): never { throw new MaintenanceFailure("request_conflict", subject); }

/** 只认同一 activation 且仍 sealed+v2+terminal 为空的已提交态。 */
export function alreadyCommitted(authority: readonly { owner: string; activation_id: string }[],
  control: Readonly<Record<string, unknown>>, activationId: string): boolean {
  return authority.length === 1 && authority[0]!.owner === "profile"
    && authority[0]!.activation_id === activationId
    && Number(control.protocol_version) === 2
    && control.admission === "sealed"
    && control.profile_takeover_terminal_json === null;
}

/**
 * 提交 A 的受信入口：先耐久发布 J_A，再在同一 control 事务完成 DDL、协议激活与提交 A。
 * 只支持 SQLite；PostgreSQL 的完整双库证据链尚未落地，直接 fail-closed。
 */
export async function commitProfileTakeover(options: MaintenanceServiceOptions,
  command: CommitProfileTakeoverCommand): Promise<MaintenanceResult> {
  const request = command.request;
  if (request.expectedPhase !== "snapshot_ready") reject("commit-profile-takeover-phase");
  const plan = await loadPersistedPlan(request.plan, request.expectedSource);
  const owner = await createControllerOwner(options, plan);
  const { adapter } = owner;
  const failures: unknown[] = [];
  let heldLock: SourceLock | undefined;
  let mutex: OperationMutex | undefined;
  try {
    await awaitControllerAdmission(owner);
    if (adapter.dialect !== "sqlite") reject("commit-profile-takeover-dialect");
    const store = await ArtifactStore.open(request.plan.controlRoot, request.expectedSource);
    const digest = request.takeoverPlanDigest;
    const planRef = await store.resolveJsonRef("m2-takeover-plan", digest);
    const planBody = await store.readJson(planRef, "m2-takeover-plan");
    const input = buildCommitAInputFromTakeoverPlan(planBody);
    const observed = await adapter.observe();
    if (observed.state.admission !== "sealed") reject("commit-profile-takeover-window");
    rememberControllerStore(owner, store);
    mutex = await adapter.acquireMutex(store.identity, observed.state);
    return await adapter.withSourceLock("control", async lock => {
        heldLock = lock;
        await lock.assertHeld();
        const state = (await lock.observe()).state;
        if (state.admission !== "sealed") throw new MaintenanceFailure("source_changed");
        const planArtifact = planBody as { s4PlanDigest: string; requestDigest: string; predecessor: { record: { artifactId: string; digest: string }; sequence: number };
          previousArtifact: { ref: string; sha256: string; bytes: string };
          guardTransition: Parameters<typeof buildProfileCommitJournal>[0]["guardTransition"];
          exactAllowedDelta: { artifactId: string; digest: string }; plannedTargetManifest: { artifactId: string; digest: string };
          afterEvidenceRef: { artifactId: string; digest: string } };
        const receiptBody = { ...input.receiptBody,
          ref: { activationId: input.activationId, digest: input.payloadDigest },
          planRef: { planId: input.planId, digest: input.planDigest } };
        const receiptArtifact = await store.putJson("m2-activation-receipt", { formatVersion: 1,
          kind: "m2-activation-receipt", ...receiptBody });
        await store.confirmDurable(receiptArtifact);
        // 逻辑 plan digest（body.takeoverPlan / receipt.planRef）与 artifact 字节 sha（bindings）必须分离。
        const takeoverRefs = profileCommitJournalTakeoverRefs(input, planRef);
        const ja = await store.putJson("journal", buildProfileCommitJournal({
          activation: { activationId: input.activationId, digest: input.payloadDigest },
          takeoverPlan: takeoverRefs.takeoverPlan,
          physicalSource: input.physicalSourceRef, migrationId: plan.migrationId,
          s4PlanDigest: planArtifact.s4PlanDigest, requestId: request.requestId, requestDigest: planArtifact.requestDigest,
          predecessor: planArtifact.predecessor, previousArtifact: planArtifact.previousArtifact,
          ownerGeneration: state.ownerGeneration,
          fenceEpoch: state.fenceEpoch, guardTransition: planArtifact.guardTransition,
          source: observed.source, plan: request.plan.immutablePlan,
          activationReceipt: receiptArtifact,
          takeoverPlanArtifact: takeoverRefs.takeoverPlanArtifact,
          exactAllowedDelta: planArtifact.exactAllowedDelta, plannedTargetManifest: planArtifact.plannedTargetManifest,
        }));
        await store.confirmDurable(ja);
        return lock.withTrustedTransaction(async tx => {
        const currentControl = (await tx.query<Record<string, unknown>>("SELECT * FROM storage_maintenance"))[0]!;
        const hasAuthority = await tx.query<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='config_authority'");
        const authority = hasAuthority.length
          ? await tx.query<{ owner: string; activation_id: string }>("SELECT owner, activation_id FROM config_authority") : [];
        if (alreadyCommitted(authority, currentControl, input.activationId)) {
          // COMMIT 已返回但响应丢失：只认同一 activation 与 sealed+v2，不重复整批写入。
          return { status: "s2_profile_committed" as const, phase: "s2_profile_committed" as const,
            ref: { migrationId: plan.migrationId, source: observed.source, planDigest: request.plan.planDigest,
              fenceEpoch: state.fenceEpoch,
              journal: await store.resolveArtifactRef(String(currentControl.journal_record_ref), String(currentControl.journal_digest)),
              journalSequence: Number(currentControl.journal_sequence), ownerGeneration: state.ownerGeneration } };
        }
        if (planArtifact.predecessor.record.digest !== request.expectedJournalDigest
          || planArtifact.predecessor.sequence !== state.journalSequence
          || planArtifact.previousArtifact.sha256 !== request.expectedJournalDigest
          || planArtifact.previousArtifact.ref !== state.journalRecordRef) throw new MaintenanceFailure("source_changed");
        if ((await lock.observe()).state.journalDigest !== request.expectedJournalDigest)
          throw new MaintenanceFailure("source_changed");
          const beforeViews = await collectP1ViewsFromTx(tx);
          const beforeDigest = takeoverSchemaDigest(beforeViews.actual);
          const tablesBefore = beforeViews.actual.map(view => view.table)
            .filter(name => !STORAGE_CONTROL_TABLES.includes(name as typeof STORAGE_CONTROL_TABLES[number]));
          const triggersBefore = await tx.query<{ name: string; sql: string }>(
            "SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name LIKE 'br_storage_%' ORDER BY name");
          const guardBefore = sqliteGuardManifestFromRows(tablesBefore, triggersBefore, 1);
          const guardRef = await store.resolveJsonRef("m2-maintenance-guard-transition-evidence", planArtifact.afterEvidenceRef.digest);
          const guardEvidence = await store.readJson(guardRef, "m2-maintenance-guard-transition-evidence") as GuardEvidenceLike;
          const deltaRef = await store.resolveJsonRef("m2-maintenance-allowed-delta", planArtifact.exactAllowedDelta.digest);
          const delta = await store.readJson(deltaRef, "m2-maintenance-allowed-delta") as {
            controlRule?: { coordinatorClientId?: string; before?: { digest?: string } };
          };
          if (!delta.controlRule?.coordinatorClientId || !delta.controlRule.before?.digest)
            throw new MaintenanceFailure("source_changed");
          const controlObsRef = await store.resolveJsonRef("m2-maintenance-control-observation", delta.controlRule.before.digest);
          const controlObs = await store.readJson(controlObsRef, "m2-maintenance-control-observation") as {
            state?: Record<string, unknown>;
          };
          if (!controlObs.state) throw new MaintenanceFailure("source_changed");
          // DR-27：client 前态观察必须在 A-DDL 之前完成；DDL 后表集变化会让 observeSourceClients 的 guard 复核失效。
          const clientsBefore = (await lock.observeSourceClients()).rows;
          const footprint = await readM2RewriteFootprint(tx, "sqlite");
          const ddlPlan = buildM2ControlSchemaSql(footprint);
          await applyM2ControlSchemaSql(tx, ddlPlan, footprint.digest);
          // DR-23：footprint 校验之后才在受信事务内补建 A 所需表，源库快照仍保持冻结基线。
          const existingTables = new Set((await tx.query<{ name: string }>(
            "SELECT name FROM sqlite_schema WHERE type='table'")).map(row => row.name));
          for (const [index, statement] of COMMIT_A_DDL.entries()) {
            if (!existingTables.has(COMMIT_A_TABLES[index]!)) await tx.exec(statement);
          }
          const afterViews = await collectP1ViewsFromTx(tx);
          const afterDigest = takeoverSchemaDigest(projectedAfterViews(
            afterViews.actual, afterViews.expected, STORAGE_CONTROL_TABLES));
          const tables = (await tx.query<{ name: string }>(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
            .map(item => item.name).filter(name => !STORAGE_CONTROL_TABLES.includes(name as typeof STORAGE_CONTROL_TABLES[number]));
          const guardAfter = sqliteGuardManifestForTables(tables, 2);
          // A-DDL 改变了表全集；client 观察前同步 control 行到协议 1 manifest（DR-27）。
          const guardCurrent = sqliteGuardManifestForTables(tables, 1);
          await tx.exec("UPDATE storage_maintenance SET guard_manifest_digest = ? WHERE singleton = 1", [guardCurrent]);
          const controlBefore = (await tx.query<Record<string, string | number | null>>("SELECT * FROM storage_maintenance"))[0]!;
          const coordinator = clientsBefore.find(row => row.client_id[0] === "text"
            && row.entrypoint[0] === "text"
            && Buffer.from(row.entrypoint[1], "hex").toString("utf8") === "maintenance-controller");
          if (!coordinator) throw new MaintenanceFailure("source_changed");
          try {
            verifyTakeoverEvidenceBeforeCommit({
              guardEvidence, planGuardTransition: planArtifact.guardTransition as GuardEvidenceLike,
              actualBeforeDigest: beforeDigest, actualAfterDigest: afterDigest,
              actualGuardBeforeDigest: guardBefore, actualGuardAfterDigest: guardAfter,
              expectedCoordinatorClientId: delta.controlRule.coordinatorClientId,
              actualCoordinatorHex: coordinator.client_id[1],
              controlObservationState: controlObs.state, actualControl: controlBefore,
            });
          } catch (error) { throw new MaintenanceFailure("source_changed", String(error)); }
          const postEvidence = await store.putJson(MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.kind, {
            contract: MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.contract,
            schemaBeforeDigest: beforeDigest, schemaAfterDigest: afterDigest,
            guardBeforeDigest: guardBefore, guardAfterDigest: guardAfter,
          });
          await store.confirmDurable(postEvidence);
          if (postEvidence.sha256 !== planArtifact.afterEvidenceRef.digest)
            throw new MaintenanceFailure("source_changed");
          await commitProfileTakeoverInTx(tx, "sqlite", { controlBefore, clientsBefore,
            activation: { guardManifestDigest: guardAfter, journalRecordRef: ja.ref, journalDigest: ja.sha256,
              journalSequence: String(state.journalSequence + 1),
              coordinator: { clientIdHex: coordinator.client_id[1], writerFormatDigest: M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest } },
            commitA: input }, () => new Date().toISOString());
          return { status: "s2_profile_committed" as const, phase: "s2_profile_committed" as const,
            ref: { migrationId: plan.migrationId, source: observed.source, planDigest: request.plan.planDigest,
              fenceEpoch: state.fenceEpoch, journal: ja, journalSequence: state.journalSequence + 1,
              ownerGeneration: state.ownerGeneration } };
        });
      });
    } catch (error) { recordControllerFailure(owner, failures, error); throw error; }
    finally { await finishControllerCommandOwner(owner, mutex, heldLock, failures, "commit-profile-takeover"); }
}
