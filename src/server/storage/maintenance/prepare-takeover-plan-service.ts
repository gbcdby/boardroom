import { ArtifactStore } from "./objects.ts";
import { loadPersistedPlan } from "./plan.ts";
import { createControllerOwner, awaitControllerAdmission, finishControllerCommandOwner, rememberControllerStore,
  recordControllerFailure } from "./controller-owner.ts";
import { MaintenanceFailure } from "./error.ts";
import { sqliteDialect } from "../../db/dialect.ts";
import { prepareTakeoverPlan } from "../../identity/maintenance-takeover-plan.ts";
import type { PrepareTakeoverPlanCommand } from "./controller-command.ts";
import type { ArtifactRef, MaintenanceResult, MaintenanceServiceOptions, OperationMutex, SourceLock } from "./types.ts";

function reject(subject: string): never { throw new MaintenanceFailure("request_conflict", subject); }

/** T-EV3b：sealed 源上准备 takeover plan；不推进 journal、不提交 A、不开放写入。 */
export async function prepareTakeoverPlanService(options: MaintenanceServiceOptions,
  command: PrepareTakeoverPlanCommand): Promise<MaintenanceResult> {
  const request = command.request;
  if (request.expectedPhase !== "snapshot_ready") reject("prepare-takeover-plan-phase");
  const plan = await loadPersistedPlan(request.plan, request.expectedSource);
  const owner = await createControllerOwner(options, plan);
  const { adapter } = owner;
  const failures: unknown[] = [];
  let heldLock: SourceLock | undefined, mutex: OperationMutex | undefined;
  try {
    await awaitControllerAdmission(owner);
    if (adapter.dialect !== "sqlite") reject("prepare-takeover-plan-dialect");
    const store = await ArtifactStore.open(request.plan.controlRoot, request.expectedSource);
    const observed = await adapter.observe();
    if (observed.state.admission !== "sealed") reject("prepare-takeover-plan-window");
    rememberControllerStore(owner, store);
    mutex = await adapter.acquireMutex(store.identity, observed.state);
    return await adapter.withSourceLock("control", async lock => {
      heldLock = lock;
      await lock.assertHeld();
      const state = (await lock.observe()).state;
      if (state.admission !== "sealed" || state.journalDigest !== request.expectedJournalDigest)
        throw new MaintenanceFailure("source_changed");
      if (!state.journalRecordRef || !state.journalDigest) throw new MaintenanceFailure("source_changed");
      const snapshotReceipt = await store.resolveJsonRef("receipt", request.snapshotReceiptDigest);
      const targets: ArtifactRef[] = [];
      for (const declaration of request.targetSchemaArtifacts) {
        const ref = await store.resolveJsonRef("v25-takeover-target-schema", declaration.artifactDigest);
        const body = await store.readJson(ref, "v25-takeover-target-schema") as { table?: unknown; createSqlSha256?: unknown };
        if (body.table !== declaration.table || body.createSqlSha256 !== declaration.createSqlSha256)
          throw new MaintenanceFailure("snapshot_invalid", "target-schema");
        targets.push(ref);
      }
      return await lock.withTrustedTransaction(async tx => {
        const prepared = await prepareTakeoverPlan({
          tx, lock, db: { kind: "sqlite", dialect: sqliteDialect }, store, source: observed.source,
          plan: { migrationId: plan.migrationId, immutablePlan: request.plan.immutablePlan },
          targetSchemaRefs: targets, requestId: request.requestId, planId: request.planId,
          activationId: request.activationId,
          snapshotReceiptRef: { artifactId: snapshotReceipt.ref, digest: snapshotReceipt.sha256 },
          s4PlanDigest: request.plan.planDigest,
        });
        return { status: "takeover_plan_ready" as const, phase: "snapshot_ready" as const,
          ref: { migrationId: plan.migrationId, source: observed.source, planDigest: request.plan.planDigest,
            fenceEpoch: state.fenceEpoch,
            journal: await store.resolveArtifactRef(state.journalRecordRef!, state.journalDigest!),
            journalSequence: state.journalSequence, ownerGeneration: state.ownerGeneration },
          plan: prepared.plan, targetRows: prepared.targetRows, allowedDelta: prepared.allowedDelta };
      });
    });
  } catch (error) { recordControllerFailure(owner, failures, error); throw error; }
  finally { await finishControllerCommandOwner(owner, mutex, heldLock, failures, "prepare-takeover-plan"); }
}
