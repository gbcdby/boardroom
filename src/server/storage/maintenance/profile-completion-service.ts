import { ArtifactStore } from "./objects.ts";
import { buildProfileCompletionBinding, buildProfileCompletionJournal } from "../../identity/profile-completion-artifacts.ts";
import { commitProfileCompletionInTx } from "./profile-completion-commit.ts";
import { loadPersistedPlan } from "./plan.ts";
import { createControllerOwner, awaitControllerAdmission, finishControllerCommandOwner,
  rememberControllerStore, recordControllerFailure } from "./controller-owner.ts";
import { MaintenanceFailure } from "./error.ts";
import { canonicalJson, digestJson } from "./canonical.ts";
import type { FinishProfileTakeoverCommand } from "./controller-command.ts";
import type { MaintenanceResult, MaintenanceServiceOptions, OperationMutex, SourceLock } from "./types.ts";

function reject(subject: string): never { throw new MaintenanceFailure("request_conflict", subject); }

/** 只认已开放且 terminal 非空、迁移字段清空的 B 后态；用于 COMMIT 响应丢失后的重放。 */
export function alreadyCompletedB(control: Readonly<Record<string, unknown>>): boolean {
  return control.admission === "open" && Number(control.protocol_version) === 2
    && control.active_migration_id === null && control.plan_digest === null
    && typeof control.profile_takeover_terminal_json === "string"
    && control.profile_takeover_terminal_json.length > 0;
}

/** 与 M2 固定域一致的 finish 请求摘要。 */
export function finishRequestDigest(input: {
  readonly source: { readonly kind: "sqlite" | "postgres"; readonly databaseInstanceId: string; readonly identityDigest: string };
  readonly activation: { readonly activationId: string; readonly digest: string };
  readonly takeoverPlan: { readonly planId: string; readonly digest: string };
  readonly migrationId: string; readonly s4PlanDigest: string;
}): string {
  return digestJson({ operation: "finish-profile-takeover", source: input.source, activation: input.activation,
    takeoverPlan: input.takeoverPlan, migrationId: input.migrationId, s4PlanDigest: input.s4PlanDigest });
}

/** 提交 B：只认已提交的 A、同一 sealedProof 与 sealed+v2 前态；成功后开放写入。 */
export async function finishProfileTakeover(options: MaintenanceServiceOptions,
  command: FinishProfileTakeoverCommand): Promise<MaintenanceResult> {
  const request = command.request;
  if (request.expectedPhase !== "s2_profile_committed") reject("finish-profile-takeover-phase");
  const plan = await loadPersistedPlan(request.plan, request.expectedSource);
  const owner = await createControllerOwner(options, plan);
  const { adapter } = owner;
  const failures: unknown[] = [];
  let heldLock: SourceLock | undefined, mutex: OperationMutex | undefined;
  try {
    await awaitControllerAdmission(owner);
    if (adapter.dialect !== "sqlite") reject("finish-profile-takeover-dialect");
    const store = await ArtifactStore.open(request.plan.controlRoot, request.expectedSource);
    rememberControllerStore(owner, store);
    const sealedProofRef = await store.resolveJsonRef("m2-post-a-proof", request.sealedProofDigest);
    const sealedProof = await store.readJson(sealedProofRef, "m2-post-a-proof") as {
      activation: { activationId: string; digest: string };
      takeoverPlan: { planId: string; digest: string };
      migrationId: string; s4PlanDigest: string;
      sourceFilesManifest: { artifactId: string; digest: string };
      guardDigest: string; schemaDigest: string;
    };
    const observed = await adapter.observe();
    mutex = await adapter.acquireMutex(store.identity, observed.state);
    return await adapter.withSourceLock("control", async lock => {
      heldLock = lock;
      await lock.assertHeld();
      const state = (await lock.observe()).state;
      return lock.withTrustedTransaction(async tx => {
      const current = (await tx.query<Record<string, unknown>>("SELECT * FROM storage_maintenance"))[0]!;
      if (alreadyCompletedB(current)) {
        return { status: "s2_profile_completed" as const, phase: "s2_profile_completed" as const,
          ref: { migrationId: plan.migrationId, source: observed.source, planDigest: request.plan.planDigest,
            fenceEpoch: state.fenceEpoch,
            journal: await store.resolveArtifactRef(String(current.journal_record_ref), String(current.journal_digest)),
            journalSequence: Number(current.journal_sequence), ownerGeneration: state.ownerGeneration } };
      }
      if (state.admission !== "sealed" || state.journalDigest !== request.expectedJournalDigest)
        throw new MaintenanceFailure("source_changed");
      if (Number(current.protocol_version) !== 2 || current.profile_takeover_terminal_json !== null)
        throw new MaintenanceFailure("source_changed");
      const terminal = { record: { artifactId: String(current.journal_record_ref), digest: String(current.journal_digest) },
        sequence: Number(current.journal_sequence) };
      const record = buildProfileCompletionJournal({
        activation: sealedProof.activation, takeoverPlan: sealedProof.takeoverPlan,
        migrationId: sealedProof.migrationId, s4PlanDigest: sealedProof.s4PlanDigest,
        sourceIdentityDigest: request.expectedSource.identityDigest,
        epochBefore: state.fenceEpoch, epochAfter: state.fenceEpoch + 1, terminal,
        physicalSource: { artifactId: request.expectedSource.databaseInstanceId, digest: request.expectedSource.identityDigest },
        requestId: request.requestId,
        requestDigest: finishRequestDigest({ source: request.expectedSource, activation: sealedProof.activation,
          takeoverPlan: sealedProof.takeoverPlan, migrationId: sealedProof.migrationId,
          s4PlanDigest: sealedProof.s4PlanDigest }),
        predecessor: { record: { artifactId: String(current.journal_record_ref), digest: String(current.journal_digest) }, sequence: Number(current.journal_sequence) },
        previousArtifact: await store.resolveArtifactRef(String(current.journal_record_ref), String(current.journal_digest)),
        ownerGeneration: state.ownerGeneration,
        sealedProof: { artifactId: sealedProofRef.ref, digest: sealedProofRef.sha256 },
        guardDigest: sealedProof.guardDigest, schemaDigest: sealedProof.schemaDigest,
        source: observed.source, plan: request.plan.immutablePlan,
        sealedProofArtifact: sealedProofRef,
        activationReceiptArtifact: await (async () => {
          const previousRef = await store.resolveArtifactRef(String(current.journal_record_ref), String(current.journal_digest));
          const previous = await store.readJson(previousRef, "journal") as {
            bindings?: { activationReceipt?: { ref: string; sha256: string; bytes: string } } };
          const ref = previous.bindings?.activationReceipt;
          if (!ref) throw new MaintenanceFailure("source_changed");
          return ref;
        })(),
        takeoverPlanArtifact: await store.resolveJsonRef("m2-takeover-plan", sealedProof.takeoverPlan.digest),
      });
      const journalB = await store.putJson("journal", record.journal);
      await store.confirmDurable(journalB);
      const binding = buildProfileCompletionBinding({
        activation: sealedProof.activation, takeoverPlan: sealedProof.takeoverPlan,
        migrationId: sealedProof.migrationId, s4PlanDigest: sealedProof.s4PlanDigest,
        sourceIdentityDigest: request.expectedSource.identityDigest,
        epochBefore: state.fenceEpoch, epochAfter: state.fenceEpoch + 1,
        terminal: { record: { artifactId: journalB.ref, digest: journalB.sha256 }, sequence: record.journal.sequence },
      });
        const controlBefore = (await tx.query<Record<string, string | number | null>>("SELECT * FROM storage_maintenance"))[0]!;
        const clientsBefore = (await lock.observeSourceClients()).rows;
        await commitProfileCompletionInTx(tx, "sqlite", { expectedControl: controlBefore,
          after: { fenceEpoch: state.fenceEpoch + 1, journalRecordRef: journalB.ref, journalDigest: journalB.sha256,
            journalSequence: Number(current.journal_sequence) + 1, terminalJson: canonicalJson(binding) },
          expectedClients: clientsBefore as unknown as readonly Record<string, unknown>[] });
        return { status: "s2_profile_completed" as const, phase: "s2_profile_completed" as const,
          ref: { migrationId: plan.migrationId, source: observed.source, planDigest: request.plan.planDigest,
            fenceEpoch: state.fenceEpoch + 1, journal: journalB, journalSequence: Number(current.journal_sequence) + 1,
            ownerGeneration: state.ownerGeneration } };
      });
    });
  } catch (error) { recordControllerFailure(owner, failures, error); throw error; }
  finally { await finishControllerCommandOwner(owner, mutex, heldLock, failures, "finish-profile-takeover"); }
}

