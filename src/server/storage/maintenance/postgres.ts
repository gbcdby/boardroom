import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { constants, fstatSync, type BigIntStats } from "node:fs";
import { lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Client } from "../../db/pg-client.ts";
import type { DbTransaction, DbRow } from "../../db/driver.ts";
import { renderPlaceholders } from "../../db/dialect.ts";
import { assertOrdinaryPostgresDatabase, assertOrdinaryPostgresSchema, parseStorageMaintenanceState, readPostgresMaintenanceState, StorageMaintenanceError, type StorageMaintenanceState } from "../admission.ts";
import { canonicalJson, digestJson, sha256 } from "./canonical.ts";
import { MaintenanceFailure } from "./error.ts";
import { compatibleSourceClientWindow } from "./source-client-window.ts";
import { maintenanceHostIdentityDigest } from "./host.ts";
import { buildDatabaseManifests } from "./manifests.ts";
import { listPostgresTables, quotePostgresIdentifier as quote, readPostgresCatalog, readPostgresEnvironment, readPostgresManifests,
  readPostgresRoles, type PostgresReader, type PostgresTable } from "./postgres-manifests.ts";
import { assertPostgresServerCapability, stablePostgresSourceIdentity, type PostgresDatabaseIdentity } from "./postgres-identity.ts";
import { parsePostgresConnection, postgresDatabaseArgument, postgresToolVersions, runPostgresTool, waitForPostgresTools,
  type PostgresConnection, type PostgresDescriptor } from "./postgres-tools.ts";
import { postgresFileDigest, restorePostgresPublic } from "./postgres-public-restore.ts";
import { readPublicRestoreCatalogBinding, type PublicRestoreCatalogBinding } from "./postgres-public-toc.ts";
import { decodePostgresSourceRows, readPostgresSourceClients } from "./postgres-source-clients.ts";
import { readSourceClientAudit, withCancellationSourceClientFacts, withControllerSourceClientFacts, withSourceClientFacts, type SourceFactsAccess } from "./source-writers.ts";
import { inspectSourceFileWriters } from "./source-file-writers.ts";
import { readAnchoredControllerArchive, type ControllerSourceAccess } from "./controller-write.ts";
import { finishControllerRestoreCallback, retainPendingControllerRestoreFailures } from "./restore-authorization.ts";
import { BootstrapAuditFactory, type SessionAuditCollection } from "./native-audit.ts";
import type { EventFacts } from "./control-candidate/schema.ts";
import { assertControlSqlAnchorAllowed, assertControlSqlCommit, bindControlSql, finishControlSqlCallback, noteControlSql, retainPendingControlSqlFailure, validateControlSqlCommit } from "./control-sql.ts";
import { writePostgresControlSql } from "./control-sql-write.ts";
type PostgresAudit = Extract<EventFacts["sessions"], { kind: "postgres-session-audit-v1" }>;
import type { AnchorChange, Blocker, BlockerCode, ControlRootIdentity, DatabaseManifests, Json,
  MaintenanceAdapter, OperationMutex, SourceClientsObservation, SourceLock, SourceObservation } from "./types.ts";

interface Session {
  readonly client: Client;
  readonly source: boolean;
  readonly critical: boolean;
  readonly role: PostgresAudit["ownedSessions"][number]["role"];
  pid: number;
  backendStart: string;
  ending: boolean;
  ended: boolean;
  endAttempt?: Promise<{ failed: boolean; error?: unknown }> | undefined;
}
const writerObservation = channel("boardroom.maintenance.postgres.writer-observation");
const observationRows = 32;
let writerObservationAdapterSequence = 0;
type WriterPhase = "external" | "backup-before" | "backup-after" | "snapshot-final";
interface HeldMutex {
  readonly session: Session;
  readonly root: ControlRootIdentity;
  readonly identity: Json;
  readonly sourceIdentity: PostgresDatabaseIdentity;
  readonly marker: string;
  readonly high: number;
  readonly low: number;
  released: boolean;
  retiring: boolean;
  heartbeat?: Promise<MaintenanceFailure | undefined> | undefined;
  releaseAttempt?: Promise<void> | undefined;
}
const controllerSources = new WeakMap<SourceLock, { adapter: MaintenanceAdapter; mutex: OperationMutex;
  select(): void; access: ControllerSourceAccess }>();
/** Only this adapter's actual original lock installs an entry. */
export async function postgresControllerSourceAccess(adapter: MaintenanceAdapter, mutex: OperationMutex, lock: SourceLock): Promise<ControllerSourceAccess> {
  const binding = controllerSources.get(lock);
  if (binding?.adapter !== adapter || binding.mutex !== mutex) throw new MaintenanceFailure("maintenance_lost");
  await binding.access.assertHeld(); binding.select(); return binding.access;
}
const stateColumns: Readonly<Record<keyof StorageMaintenanceState, string>> = {
  databaseInstanceId: "database_instance_id", admission: "admission", fenceEpoch: "fence_epoch",
  ownerGeneration: "owner_generation", activeMigrationId: "active_migration_id", planDigest: "plan_digest",
  controlRootJson: "control_root_json", mutexIdentityJson: "mutex_identity_json", journalRecordRef: "journal_record_ref",
  journalDigest: "journal_digest", journalSequence: "journal_sequence", protocolVersion: "protocol_version",
  guardManifestDigest: "guard_manifest_digest",
};
function object(value: Json): Readonly<Record<string, Json>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new MaintenanceFailure("snapshot_invalid");
  return value as Readonly<Record<string, Json>>;
}
function same(a: unknown, b: unknown): boolean { return canonicalJson(a) === canonicalJson(b); }
function safeError(error: unknown, fallback: BlockerCode, subjectRef = "source"): MaintenanceFailure {
  if (error instanceof MaintenanceFailure) return error;
  if (error instanceof StorageMaintenanceError && error.reason === "fresh_managed")
    return new MaintenanceFailure("schema_guard_incomplete", "fresh-managed-source");
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  return new MaintenanceFailure(code === "55P03" ? "maintenance_busy" : ["40001", "40P01"].includes(code) ? "source_changed" : fallback, subjectRef);
}
function throwResourceFailures(errors: readonly unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "maintenance resource cleanup failed", { cause: errors[0] });
}
interface BackupFileOwner {
  readonly handle: FileHandle;
  readonly fd: number;
  identity?: string;
  nativeCloseAttempt?: Promise<void>;
  closeAttempt?: Promise<void>;
  closed: boolean;
}
interface BackupPassfileOwner { readonly path: string; readonly file: BackupFileOwner; cleanupAttempted: boolean }
function archiveIdentity(value: BigIntStats): string {
  if (!value.isFile() || value.nlink !== 1n || (value.mode & 0o7777n) !== 0o600n || value.size <= 5n || value.size > BigInt(Number.MAX_SAFE_INTEGER)
    || typeof process.getuid === "function" && value.uid !== BigInt(process.getuid())) throw new MaintenanceFailure("snapshot_invalid");
  return canonicalJson({ device: String(value.dev), inode: String(value.ino), size: String(value.size), mode: String(value.mode),
    uid: String(value.uid), links: String(value.nlink), mtime: String(value.mtimeNs), ctime: String(value.ctimeNs) });
}
function checkedCounter(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
/** Internal readers use promise queries. Bound every actual query dispatch and its
 * real completion; a failed check never leaves a detached query running. */
function checkedReader(reader: PostgresReader, check?: () => void): PostgresReader {
  if (!check) return reader;
  return { query: ((...args: unknown[]) => {
    check();
    return (Reflect.apply(reader.query, reader, args) as Promise<unknown>).then(value => { check(); return value; });
  }) as PostgresReader["query"] };
}
function cas(expected: StorageMaintenanceState, start: number): { clause: string; parameters: unknown[] } {
  const entries = Object.entries(stateColumns) as [keyof StorageMaintenanceState, string][];
  return { clause: entries.map(([, column], index) => `${quote(column)} IS NOT DISTINCT FROM $${start + index}`).join(" AND "),
    parameters: entries.map(([property]) => expected[property]) };
}

function assertAnchor(change: AnchorChange, mutex: HeldMutex): void {
  const before = change.expected;
  if (before.databaseInstanceId !== mutex.marker || !same(change.controlRootIdentity, mutex.root)
    || !same(change.mutexIdentity, mutex.identity) || before.controlRootJson !== canonicalJson(mutex.root)
    || before.mutexIdentityJson !== canonicalJson(mutex.identity)) throw new MaintenanceFailure("source_changed");
  if (![change.fenceEpoch, change.ownerGeneration, change.journalSequence].every(checkedCounter)
    || ![before.ownerGeneration, before.ownerGeneration + 1].includes(change.ownerGeneration)
    || !/^[a-f0-9]{64}$/.test(change.journal.sha256) || !change.journal.ref || !/^[1-9][0-9]*$/.test(change.journal.bytes))
    throw new MaintenanceFailure("phase_conflict");
  if (before.admission === "open") {
    if (change.admission !== "draining" || change.fenceEpoch !== before.fenceEpoch + 1
      || change.ownerGeneration !== before.ownerGeneration + 1 || !change.activeMigrationId
      || !/^[a-f0-9]{64}$/.test(change.planDigest ?? "") || change.journalSequence !== 1)
      throw new MaintenanceFailure("phase_conflict");
    return;
  }
  if (change.journalSequence !== before.journalSequence + 1) throw new MaintenanceFailure("phase_conflict");
  if (change.admission === "open") {
    if (change.fenceEpoch !== before.fenceEpoch + 1 || change.activeMigrationId !== null || change.planDigest !== null)
      throw new MaintenanceFailure("phase_conflict");
    return;
  }
  if (before.admission === "sealed" && change.admission !== "sealed"
    || change.fenceEpoch !== before.fenceEpoch || change.activeMigrationId !== before.activeMigrationId
    || change.planDigest !== before.planDigest) throw new MaintenanceFailure("phase_conflict");
}

async function privateDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
    || typeof process.getuid === "function" && info.uid !== process.getuid())
    throw new MaintenanceFailure("target_conflict");
}

export async function createPostgresMaintenanceAdapter(source: PostgresDescriptor,
  verification: PostgresDescriptor | undefined): Promise<MaintenanceAdapter> {
  const sourceConnection = parsePostgresConnection(source);
  const verificationConnection = verification ? parsePostgresConnection(verification) : undefined;
  const sessions = new Set<Session>();
  const auditFactories = new WeakMap<HeldMutex, BootstrapAuditFactory>();
  const publicMutexes = new WeakMap<HeldMutex, OperationMutex>();
  let currentControllerSource: { readonly lock: SourceLock; readonly session: Session; readonly held: HeldMutex;
    readonly mutex: OperationMutex; readonly failures: unknown[]; controller: boolean; callbackClosed: boolean; retirementFailed: boolean } | undefined;
  const archiveOwners = new WeakMap<SourceLock, { readonly owner: HeldMutex; readonly input: FileHandle; readonly identity: string;
    readonly selected: NonNullable<Awaited<ReturnType<typeof readAnchoredControllerArchive>>>;
    readonly binding?: PublicRestoreCatalogBinding }>();
  const abort = new AbortController();
  let closed = false, lost = false, mutex: HeldMutex | undefined, lockActive = false;
  let closingStarted = false, closeAttempt: Promise<void> | undefined;
  let firstSourceIdentity: Json | undefined, mutexTimer: ReturnType<typeof setInterval> | undefined;
  let firstServerIdentity: PostgresDatabaseIdentity | undefined;
  let assertSnapshotLock: ((check?: () => void) => Promise<void>) | undefined;
  // Public pg_restore authority comes from this adapter's actual native backup,
  // not from a persisted B/U. Legitimate journal control successors can commit
  // between source locks while the original operation mutex remains held.
  let publicBackup: { readonly sha256: string; readonly manifestDigest: string;
    readonly binding: PublicRestoreCatalogBinding; readonly owner: HeldMutex;
    readonly capture: SourceObservation } | undefined;
  // A committed control change may invalidate the source window without changing
  // the native archive bytes. Preserve that distinction, never re-enable a
  // poisoned backup merely because later DB rows resemble the capture again.
  let publicBackupSourceChanged = false;
  const samePublicBackupWindow = async (backup: NonNullable<typeof publicBackup>, live: SourceObservation): Promise<boolean> => {
    const before = backup.capture, a = before.state, b = live.state;
    const migrationId = a.activeMigrationId, planDigest = a.planDigest;
    if (!migrationId || !planDigest) return false;
    return backup.owner === mutex && !backup.owner.released && !backup.owner.retiring
      && b.admission === "sealed" && a.admission === "sealed"
      && b.databaseInstanceId === a.databaseInstanceId && b.activeMigrationId === a.activeMigrationId
      && b.planDigest === a.planDigest && b.fenceEpoch === a.fenceEpoch
      && b.controlRootJson === a.controlRootJson && b.mutexIdentityJson === a.mutexIdentityJson
      && b.guardManifestDigest === a.guardManifestDigest
      && same(live.source, before.source) && same(live.sourceIdentity, before.sourceIdentity)
      && live.manifests.schemaManifestDigest === before.manifests.schemaManifestDigest
      && live.manifests.frozenBusinessManifestDigest === before.manifests.frozenBusinessManifestDigest
      && await compatibleSourceClientWindow(before.manifests.controlRows.storage_source_clients,
         live.manifests.controlRows.storage_source_clients, {
           // Preliminary native backup filter only: weak mode is explicitly not
           // journal row-level authority; V rechecks with strict control proof.
           journalAdvanced: b.journalSequence > a.journalSequence && b.ownerGeneration >= a.ownerGeneration,
           mode: "weak", fenceEpoch: a.fenceEpoch, databaseInstanceId: a.databaseInstanceId,
           source: before.source, migrationId, planDigest, currentSequence: b.journalSequence,
         });
  };
  const activeVerifications = new Set<Promise<Json>>();
  const verificationInputs = new Map<FileHandle, { fd: number; identity?: string }>();
  const backupFiles = new Set<BackupFileOwner>();
  const backupPassfiles = new Set<BackupPassfileOwner>();
  const backupTasks = new Set<Promise<unknown>>();
  const backupCleanupErrors: unknown[] = [];
  let inspectionSequence = 0;
  const adapterObservationId = ++writerObservationAdapterSequence;
  // The diagnostic projection never owns a business result or changes a query.
  // Only the scoped test subscriber consumes it; bounded synchronous observation
  // still perturbs timing and is not proof that an unobserved race is absent.
  const note = (event: Readonly<Record<string, unknown>>) => {
    if (writerObservation.hasSubscribers) writerObservation.publish(Object.freeze({ version: 1,
      sourceDescriptorDigest: sourceConnection.descriptorDigest, adapterObservationId, atMilliseconds: performance.now(), ...event }));
  };
  note({ kind: "adapter-created" });
  const sessionMetadata = (session: Session) => Object.freeze({ pid: session.pid,
    backendStart: session.backendStart.slice(0, 128), source: session.source, critical: session.critical,
    ending: session.ending, ended: session.ended, truncated: session.backendStart.length > 128 });
  const invalidate = () => { publicBackup = undefined; if (mutex) auditFactories.get(mutex)?.close(); lost = true; abort.abort(); };
  function assertOpen(): void {
    if (closed || closingStarted || lost) throw new MaintenanceFailure("maintenance_lost");
  }
  async function endSession(session: Session, requireConfirmed = false): Promise<boolean> {
    // Concurrent cleanup callers share the same native completion, including its failure.
    session.endAttempt ??= (async () => {
      session.ending = true;
      if (writerObservation.hasSubscribers) note({ kind: "session-end-start", session: sessionMetadata(session) });
      let failed = false, error: unknown;
      try { await session.client.end(); } catch (caught) { failed = true; error = caught; }
      if (!failed) { session.ended = true; sessions.delete(session); }
      if (writerObservation.hasSubscribers) note({ kind: "session-end-complete", outcome: failed ? "rejected" : "fulfilled", session: sessionMetadata(session) });
      return { failed, error };
    })();
    const attempt = session.endAttempt;
    try {
      const result = await attempt;
      if (result.failed && requireConfirmed) throw result.error;
      return !result.failed;
    } finally { if (session.endAttempt === attempt) session.endAttempt = undefined; }
  }
  async function closeVerificationInput(handle: FileHandle): Promise<void> {
    const owned = verificationInputs.get(handle); if (!owned) return;
    const observedClosed = () => {
      if (handle.fd !== -1) return false;
      try { const info = fstatSync(owned.fd, { bigint: true }); return owned.identity !== undefined && `${info.dev}:${info.ino}` !== owned.identity; }
      catch (error) { return (error as NodeJS.ErrnoException)?.code === "EBADF"; }
    };
    if (handle.fd === -1) {
      if (observedClosed()) { verificationInputs.delete(handle); return; }
      // The original FileHandle has retired, but this numeric fd may belong to another
      // owner. Keep the uncertain record; never close a replacement by its fd number.
      throw new MaintenanceFailure("maintenance_lost", "verification-input-close-unknown");
    }
    try {
      await handle.close();
      if (handle.fd !== -1) throw new MaintenanceFailure("maintenance_lost", "verification-input-close-unknown");
      verificationInputs.delete(handle);
    } catch (error) { if (observedClosed()) verificationInputs.delete(handle); throw error; }
  }
  async function endFactsSession(session: Session): Promise<void> {
    let confirmed = false;
    try { confirmed = await endSession(session); } catch { /* Synchronous native close is also uncertain. */ }
    if (!confirmed) { invalidate(); throw new MaintenanceFailure("maintenance_lost", "source-client-facts"); }
  }
  async function connect(connection: PostgresConnection, sourceSession: boolean, critical = false,
    role: Session["role"] = "inspection", preserveFailure = false, onCleanupFailure?: () => void): Promise<Session> {
    assertOpen();
    assertOrdinaryPostgresSchema(connection.schema);
    const client = new Client({ ...connection.clientConfig,
      application_name: `boardroom-maintenance:${randomUUID()}` });
    const session: Session = { client, source: sourceSession, critical, role, pid: 0, backendStart: "", ending: false, ended: false };
    sessions.add(session);
    client.on("error", () => { if (critical && !session.ending) invalidate(); });
    client.on("end", () => { session.ended = true; if (critical && !session.ending) invalidate(); });
    try {
      await client.connect();
      await assertOrdinaryPostgresDatabase(client);
      await client.query(`SET search_path TO ${quote(connection.schema)},pg_catalog`);
      await client.query("SET DateStyle='ISO,YMD'; SET TimeZone='UTC'; SET bytea_output='hex'; SET extra_float_digits=3; SET IntervalStyle='postgres'");
      const row = (await client.query("SELECT pid,backend_start::text FROM pg_catalog.pg_stat_activity WHERE pid=pg_backend_pid()")).rows[0];
      if (!Number.isSafeInteger(row?.pid) || typeof row?.backend_start !== "string") throw new MaintenanceFailure("source_changed");
      session.pid = row.pid; session.backendStart = row.backend_start;
      return session;
    } catch (error) {
      const errors: unknown[] = [preserveFailure ? error : safeError(error, sourceSession ? "source_missing" : "restore_verification_unavailable")];
      try { await endSession(session, true); }
      catch (closeError) { onCleanupFailure?.(); errors.push(preserveFailure ? closeError : safeError(closeError, "maintenance_lost", "connection-close")); }
      throwResourceFailures(errors); throw errors[0];
    }
  }
  async function readIdentity(session: Session, connection: PostgresConnection, requireSchema: boolean,
    check?: () => void): Promise<PostgresDatabaseIdentity> {
    const row = (await checkedReader(session.client, check).query(`SELECT control.system_identifier::text AS system_identifier,
      d.oid::text AS database_oid,d.datname AS database_name,n.oid::text AS schema_oid,
      inet_server_addr()::text AS server_address,inet_server_port() AS server_port,
      pg_postmaster_start_time()::text AS postmaster_started_at,current_setting('server_version_num') AS server_version,
      current_setting('fsync') AS fsync,pg_is_in_recovery() AS in_recovery
      FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() control
      LEFT JOIN pg_catalog.pg_namespace n ON n.nspname=$1 WHERE d.datname=current_database()`, [connection.schema])).rows[0];
    if (!row || requireSchema && !row.schema_oid || row.database_name !== connection.database)
      throw new MaintenanceFailure("source_missing");
    const actual: PostgresDatabaseIdentity = { systemIdentifier: row.system_identifier, databaseOid: row.database_oid, databaseName: row.database_name,
      schemaOid: row.schema_oid, schemaName: connection.schema, serverAddress: row.server_address, serverPort: row.server_port,
      postmasterStartedAt: row.postmaster_started_at, serverVersion: row.server_version, fsync: row.fsync, inRecovery: row.in_recovery };
    // Even a readonly adapter that currently holds no session cannot silently reconnect across a
    // restart. The caller must build a new adapter and reacquire every physical/session capability.
    if (session.source) {
      if (firstServerIdentity && !same(firstServerIdentity, actual)) { invalidate(); throw new MaintenanceFailure("maintenance_lost"); }
      firstServerIdentity ??= actual;
    }
    assertPostgresServerCapability(actual, "observe");
    return actual;
  }
  async function observation(session: Session): Promise<SourceObservation> {
    const actual = await readIdentity(session, sourceConnection, true);
    const manifests = await readPostgresManifests(session.client, sourceConnection.schema);
    const state = parseStorageMaintenanceState(manifests.controlRows.storage_maintenance.map(row => ({ ...row })));
    const sourceIdentity = stablePostgresSourceIdentity(actual, sourceConnection.descriptorDigest, state.databaseInstanceId);
    if (firstSourceIdentity !== undefined && !same(firstSourceIdentity, sourceIdentity)) throw new MaintenanceFailure("source_changed");
    firstSourceIdentity ??= sourceIdentity;
    return { source: { kind: "postgres", databaseInstanceId: state.databaseInstanceId, identityDigest: digestJson(sourceIdentity) },
      sourceIdentity, state, manifests, clients: manifests.controlRows.storage_source_clients };
  }
  async function observe(): Promise<SourceObservation> {
    const session = await connect(sourceConnection, true);
    const errors: MaintenanceFailure[] = [];
    try {
      await session.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await observation(session);
      await session.client.query("COMMIT"); return result;
    } catch (error) { const mapped = safeError(error, "schema_guard_incomplete"); errors.push(mapped); throw mapped; }
    finally {
      try { await endSession(session, true); } catch (error) { errors.push(safeError(error, "maintenance_lost", "observation-close")); }
      throwResourceFailures(errors);
    }
  }
  async function sourceClientsObservation(session: Session): Promise<SourceClientsObservation> {
    assertOpen();
    const actual = await readIdentity(session, sourceConnection, true);
    let state: StorageMaintenanceState;
    try { state = (await readPostgresMaintenanceState(session.client, { required: true }))!; }
    catch (error) {
      if (["40001", "40P01", "55P03"].includes(String((error as { code?: string })?.code))) throw error;
      throw new MaintenanceFailure("schema_guard_incomplete", "source-clients");
    }
    const raw = await readPostgresSourceClients(session.client, sourceConnection.schema);
    const sourceIdentity = stablePostgresSourceIdentity(actual, sourceConnection.descriptorDigest, state.databaseInstanceId);
    if (firstSourceIdentity !== undefined && !same(firstSourceIdentity, sourceIdentity)) throw new MaintenanceFailure("source_changed");
    firstSourceIdentity ??= sourceIdentity;
    assertOpen(); if (session.ended) throw new MaintenanceFailure("maintenance_lost");
    return { source: { kind: "postgres", databaseInstanceId: state.databaseInstanceId, identityDigest: digestJson(sourceIdentity) },
      sourceIdentity, state, ...raw };
  }
  async function observeSourceClients(): Promise<SourceClientsObservation> {
    let session: Session | undefined;
    try {
      session = await connect(sourceConnection, true);
      await session.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await sourceClientsObservation(session);
      if ((await session.client.query("COMMIT")).command !== "COMMIT") throw new MaintenanceFailure("maintenance_lost");
      return result;
    } catch (error) { throw safeError(error, "snapshot_invalid", "source-clients"); }
    finally {
      if (session) {
        let closedSuccessfully = false;
        try { closedSuccessfully = await endSession(session); } catch { /* A synchronous driver failure is also unconfirmed closure. */ }
        if (!closedSuccessfully) { invalidate(); throw new MaintenanceFailure("maintenance_lost", "source-clients"); }
      }
      assertOpen();
    }
  }
  async function assertMutex(held = mutex, check?: () => void): Promise<void> {
    check?.(); assertOpen();
    if (!held || held.released || held.session.ending || held.session.ended) throw new MaintenanceFailure("maintenance_lost");
    try {
      const live = await readIdentity(held.session, sourceConnection, true, check);
      const row = (await checkedReader(held.session.client, check).query(`SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks
        WHERE locktype='advisory' AND mode='ExclusiveLock' AND granted AND pid=$1 AND database=$2::oid
        AND classid=$3::oid AND objid=$4::oid AND objsubid=2) AS held,
        (SELECT database_instance_id FROM ${quote(sourceConnection.schema)}.storage_maintenance WHERE singleton=1) AS marker,
        (SELECT control_root_json FROM ${quote(sourceConnection.schema)}.storage_maintenance WHERE singleton=1) AS root,
        (SELECT mutex_identity_json FROM ${quote(sourceConnection.schema)}.storage_maintenance WHERE singleton=1) AS mutex`,
      [held.session.pid, held.sourceIdentity.databaseOid, String(held.high >>> 0), String(held.low >>> 0)])).rows[0];
      if (!same(live, held.sourceIdentity) || row?.held !== true || row.marker !== held.marker
        || row.root !== canonicalJson(held.root) || row.mutex !== canonicalJson(held.identity)) throw new Error("lost");
    } catch {
      // Expiry after a completed query is a budget failure, not proof that this
      // source lock was lost. The public monitor still cancels on either failure.
      check?.(); invalidate(); throw new MaintenanceFailure("maintenance_lost");
    }
  }
  async function acquireMutex(root: ControlRootIdentity, expected: StorageMaintenanceState): Promise<OperationMutex> {
    assertOpen();
    if (mutex && !mutex.released) throw new MaintenanceFailure("maintenance_busy");
    publicBackup = undefined; // Never inherit a previous native mutex's backup authority.
    if (root.hostIdentityDigest !== await maintenanceHostIdentityDigest()) throw new MaintenanceFailure("control_root_mismatch");
    const session = await connect(sourceConnection, true, true, "operation-mutex");
    let acquired = false;
    try {
      const actual = await readIdentity(session, sourceConnection, true);
      assertPostgresServerCapability(actual, "execute");
      const current = await readPostgresMaintenanceState(session.client, { required: true });
      if (!same(current, expected)) throw new MaintenanceFailure("source_changed");
      if (firstSourceIdentity && !same(firstSourceIdentity, stablePostgresSourceIdentity(actual,
        sourceConnection.descriptorDigest, expected.databaseInstanceId)))
        throw new MaintenanceFailure("source_changed");
      const keySource = { systemIdentifier: actual.systemIdentifier, databaseOid: actual.databaseOid,
        schemaOid: actual.schemaOid, databaseInstanceId: expected.databaseInstanceId };
      const bytes = createHash("sha256").update(canonicalJson({ protocol: "boardroom-maintenance-v1", ...keySource })).digest();
      const high = bytes.readInt32BE(0), low = bytes.readInt32BE(4);
      if ((await session.client.query("SELECT pg_catalog.pg_try_advisory_lock($1::integer,$2::integer) AS acquired", [high, low])).rows[0]?.acquired !== true)
        throw new MaintenanceFailure("maintenance_busy");
      acquired = true;
      const identity: Json = { formatVersion: 1, kind: "postgres-session-advisory", source: keySource, key: [high, low] };
      await session.client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
      await session.client.query("SET LOCAL synchronous_commit=on");
      const locked = parseStorageMaintenanceState((await session.client.query("SELECT * FROM storage_maintenance FOR UPDATE NOWAIT")).rows);
      if (!same(locked, expected)) throw new MaintenanceFailure("source_changed");
      const rootJson = canonicalJson(root), identityJson = canonicalJson(identity);
      if ((locked.controlRootJson === null) !== (locked.mutexIdentityJson === null)) throw new MaintenanceFailure("control_root_mismatch");
      if (locked.controlRootJson === null) {
        if (locked.admission !== "open" || locked.journalSequence !== 0) throw new MaintenanceFailure("control_root_mismatch");
        const expectedCas = cas(locked, 3);
        const bound = await session.client.query(`UPDATE storage_maintenance SET control_root_json=$1,mutex_identity_json=$2
          WHERE singleton=1 AND ${expectedCas.clause}`, [rootJson, identityJson, ...expectedCas.parameters]);
        if (bound.rowCount !== 1) throw new MaintenanceFailure("source_changed");
      } else if (locked.controlRootJson !== rootJson || locked.mutexIdentityJson !== identityJson)
        throw new MaintenanceFailure("control_root_mismatch");
      if ((await session.client.query("COMMIT")).command !== "COMMIT") throw new MaintenanceFailure("maintenance_lost");
      const held: HeldMutex = { session, root, identity, sourceIdentity: actual, marker: expected.databaseInstanceId, high, low, released: false, retiring: false };
      mutex = held;
      const heartbeatTimer = setInterval(() => {
        if (held.heartbeat || held.retiring || held.released || closed) return;
        const pending = assertMutex(held).then(() => undefined, error => {
          invalidate(); return safeError(error, "maintenance_lost", "mutex-heartbeat");
        });
        held.heartbeat = pending;
        // A failed monitor remains available to release; success can admit the next tick.
        void pending.then(error => { if (!error && held.heartbeat === pending) held.heartbeat = undefined; });
      }, 1_000); mutexTimer = heartbeatTimer; heartbeatTimer.unref();
      const lease: OperationMutex = { identity,
        assertHeld: () => assertMutex(held),
        async release() {
          if (held.released) return;
          if (held.releaseAttempt) return held.releaseAttempt;
          if (lockActive) throw new MaintenanceFailure("maintenance_busy");
          held.retiring = true;
          publicBackup = undefined; // Invalid immediately, even if physical close is unknown.
          auditFactories.get(held)?.close(); clearInterval(heartbeatTimer);
          if (mutexTimer === heartbeatTimer) mutexTimer = undefined;
          const attempt = (async () => {
            const errors: MaintenanceFailure[] = [];
            const pending = held.heartbeat;
            if (pending) {
              // Both real heartbeat queries retain the existing client query_timeout.
              // Ending their connection first would itself manufacture a lock-loss error.
              const error = await pending;
              if (held.heartbeat === pending) held.heartbeat = undefined;
              if (error) errors.push(error);
            }
            let confirmed = false;
            try { await endSession(session, true); confirmed = true; }
            catch (error) { errors.push(safeError(error, "maintenance_lost", "mutex-close")); }
            if (confirmed) { held.released = true; if (mutex === held) mutex = undefined; }
            throwResourceFailures(errors);
          })();
          held.releaseAttempt = attempt;
          try { await attempt; } finally { if (held.releaseAttempt === attempt) held.releaseAttempt = undefined; }
        },
      };
      publicMutexes.set(held, lease); auditFactories.set(held, new BootstrapAuditFactory(adapter, held));
      return lease;
    } catch (error) {
      const errors = [safeError(error, "maintenance_lost")];
      if (acquired) {
        try { await session.client.query("ROLLBACK"); } catch (rollbackError) { errors.push(safeError(rollbackError, "maintenance_lost", "mutex-rollback")); }
      }
      try { await endSession(session, true); } catch (closeError) { errors.push(safeError(closeError, "maintenance_lost", "mutex-close")); }
      throwResourceFailures(errors); throw errors[0];
    }
  }
  async function inspectWriters(current: Pick<SourceObservation, "sourceIdentity" | "state" | "clients">, phase: WriterPhase = "external", sourceFacts = false,
    audit?: SessionAuditCollection): Promise<readonly Blocker[]> {
    const session = await connect(sourceConnection, true);
    const observing = writerObservation.hasSubscribers, inspectionId = observing ? ++inspectionSequence : 0;
    let stage = "source-identity";
    let inspectionError: MaintenanceFailure | undefined;
    try {
      const identity = await readIdentity(session, sourceConnection, true);
      if (!same(current.sourceIdentity, stablePostgresSourceIdentity(identity,
        sourceConnection.descriptorDigest, current.state.databaseInstanceId))) throw new MaintenanceFailure("source_changed");
      const registered = new Set<string>(), registrationPids: number[] = [], registrationStarts: string[] = [];
      const registrationAudit: PostgresAudit["registeredSessions"] = [];
      for (const [clientIndex, client] of current.clients.entries()) {
        if (typeof client.db_sessions_json !== "string") continue;
        try {
          const envelope = JSON.parse(client.db_sessions_json) as { sessions?: { owner?: unknown; observedBackends?: { pid?: unknown; backend_start?: unknown }[] }[] };
          for (const [sessionIndex, entry] of (envelope.sessions ?? []).entries()) for (const [backendIndex, backend] of (entry.observedBackends ?? []).entries()) {
            if (Number.isSafeInteger(backend.pid) && typeof backend.backend_start === "string") {
              registered.add(`${backend.pid}:${backend.backend_start}`);
              registrationPids.push(backend.pid as number); registrationStarts.push(backend.backend_start);
              if (audit) {
                const raw = audit.observation.rows[clientIndex];
                if (!raw || !["local-driver", "client-control"].includes(String(entry.owner))) throw new MaintenanceFailure("source_writer_unknown");
                registrationAudit.push({ subject: [...raw.client_id], sessionIndex, backendIndex,
                  owner: entry.owner as "local-driver" | "client-control", pid: backend.pid as number,
                  originalBackendStart: backend.backend_start, normalizedBackendStart: "" });
              }
            }
          }
        } catch (error) { if (audit) throw error; /* An invalid registration cannot exempt any real backend. */ }
      }
      if (sourceFacts && registrationPids.length) {
        // Native timestamps can be recorded under a different session TimeZone.
        // Compare the actual instants without losing PostgreSQL microseconds to JS Date.
        const normalized = (await session.client.query(`SELECT pid,started::timestamptz::text AS backend_start${audit ? ",started AS original_backend_start" : ""}
          FROM unnest($1::integer[],$2::text[]) AS registrations(pid,started)`, [registrationPids, registrationStarts])).rows;
        if (normalized.length !== registrationPids.length) throw new MaintenanceFailure("source_writer_unknown");
        registered.clear();
        for (const [index, backend] of normalized.entries()) {
          if (!Number.isSafeInteger(backend.pid) || typeof backend.backend_start !== "string") throw new MaintenanceFailure("source_writer_unknown");
          registered.add(`${backend.pid}:${backend.backend_start}`);
          if (audit) {
            const entry = registrationAudit[index];
            if (!entry || entry.pid !== backend.pid || entry.originalBackendStart !== backend.original_backend_start)
              throw new MaintenanceFailure("source_writer_unknown");
            entry.normalizedBackendStart = backend.backend_start;
          }
        }
      }
      stage = "activity-query";
      const actual = (await session.client.query(`SELECT pid,backend_start::text,backend_type,state,
        EXISTS(SELECT 1 FROM pg_catalog.pg_locks l WHERE l.pid=a.pid AND l.granted
          AND l.mode IN ('RowExclusiveLock','ShareRowExclusiveLock','ExclusiveLock','AccessExclusiveLock')) AS write_lock
        FROM pg_catalog.pg_stat_activity a WHERE datid=$1::oid ORDER BY pid`, [identity.databaseOid])).rows;
      const auditOwned = audit ? [...sessions].filter(candidate => candidate.source && !candidate.ended)
        .map(candidate => ({ pid: candidate.pid, backendStart: candidate.backendStart, role: candidate.role }))
        .sort((a, b) => a.pid - b.pid || a.backendStart.localeCompare(b.backendStart)) : undefined;
      const activityAtMilliseconds = observing ? performance.now() : undefined;
      const ownSessionCount = sessions.size;
      let truncated = actual.length > observationRows || ownSessionCount > observationRows;
      const ownSessions = observing ? Object.freeze([...sessions].slice(0, observationRows).map(sessionMetadata)) : undefined;
      if (ownSessions?.some(value => value.truncated)) truncated = true;
      const rows: Readonly<Record<string, unknown>>[] = [];
      const text = (value: unknown) => {
        if (value === null) return null;
        if (typeof value !== "string") { truncated = true; return null; }
        if (value.length > 128) truncated = true;
        return value.slice(0, 128);
      };
      const observeRow = (backend: Record<string, unknown>, own: boolean, known: boolean | null) => {
        if (!observing || rows.length >= observationRows) return;
        const pid = Number.isSafeInteger(backend.pid) ? backend.pid : null;
        const writeLock = typeof backend.write_lock === "boolean" ? backend.write_lock : null;
        if (pid === null || writeLock === null) truncated = true;
        rows.push(Object.freeze({ pid, backendStart: text(backend.backend_start), backendType: text(backend.backend_type),
          state: text(backend.state), writeLock, own, registered: known }));
      };
      const blockers: Blocker[] = [];
      for (const backend of actual) {
        const own = [...sessions].some(candidate => candidate.source && !candidate.ended
          && candidate.pid === backend.pid && candidate.backendStart === backend.backend_start);
        if (own) { observeRow(backend, true, null); continue; }
        const known = registered.has(`${backend.pid}:${backend.backend_start}`);
        observeRow(backend, false, known);
        blockers.push({ code: known ? "source_writer_active" : "source_writer_unknown",
          subjectRef: `postgres-backend:${sha256(`${backend.pid}:${backend.backend_start}`).slice(0, 24)}` });
      }
      // A prepared transaction survives its backend and can later commit; pg_stat_activity alone misses it.
      stage = "prepared-query";
      const preparedRows = (await session.client.query("SELECT 1 FROM pg_catalog.pg_prepared_xacts WHERE database=current_database() LIMIT 1")).rows.length;
      const prepared = preparedRows > 0;
      if (prepared)
        blockers.push({ code: "source_writer_unknown", subjectRef: "postgres-prepared-transaction" });
      if (observing) note({ kind: "inspection", phase, inspectionId, databaseOid: identity.databaseOid,
        activityAtMilliseconds, preparedAtMilliseconds: performance.now(), actualCount: actual.length,
        registeredCount: registered.size, ownSessionCount, ownSessions, rows: Object.freeze(rows), prepared,
        blockerCount: blockers.length, blockers: Object.freeze(blockers.slice(0, observationRows).map(blocker => Object.freeze({
          code: blocker.code, subjectRef: blocker.subjectRef }))), truncated: truncated || blockers.length > observationRows });
      if (audit && blockers.length === 0) {
        if (identity.schemaOid === null) throw new MaintenanceFailure("source_writer_unknown");
        registrationAudit.sort((a, b) => (a.subject[1] < b.subject[1] ? -1 : a.subject[1] > b.subject[1] ? 1 : 0)
          || a.sessionIndex - b.sessionIndex || a.backendIndex - b.backendIndex);
        audit.value = { kind: "postgres-session-audit-v1", databaseOid: identity.databaseOid, schemaOid: identity.schemaOid,
          descriptorDigest: sourceConnection.descriptorDigest, ownedSessions: auditOwned!,
          activity: actual.map(backend => ({ pid: backend.pid, backendStart: backend.backend_start,
            backendType: backend.backend_type, state: backend.state, writeLock: backend.write_lock })),
          registeredSessions: registrationAudit, preparedQueryRows: preparedRows as 0 };
      }
      return blockers;
    } catch (error) {
      if (observing) {
        const code = (error as { code?: unknown } | null)?.code;
        note({ kind: "inspection-error", phase, inspectionId, stage,
          code: typeof code === "string" ? code.slice(0, 64) : null, truncated: typeof code === "string" && code.length > 64 });
      }
      inspectionError = safeError(error, "source_writer_unknown"); throw inspectionError;
    }
    finally {
      if (sourceFacts) await endFactsSession(session);
      else {
        try { await endSession(session, true); }
        catch (error) {
          const closeError = safeError(error, "maintenance_lost", "inspection-close");
          if (inspectionError) throw new AggregateError([inspectionError, closeError], "maintenance resource cleanup failed", { cause: inspectionError });
          throw closeError;
        }
      }
    }
  }
  async function openBackupFile(path: string, flags: number, files: BackupFileOwner[],
    passfiles?: BackupPassfileOwner[]): Promise<BackupFileOwner> {
    const handle = await open(path, flags, 0o600);
    const owner: BackupFileOwner = { handle, fd: handle.fd, closed: false };
    backupFiles.add(owner); files.push(owner);
    if (passfiles) {
      const name: BackupPassfileOwner = { path, file: owner, cleanupAttempted: false };
      backupPassfiles.add(name); passfiles.push(name);
    }
    const info = fstatSync(owner.fd, { bigint: true }); owner.identity = `${info.dev}:${info.ino}`;
    return owner;
  }
  function backupFileRetired(owner: BackupFileOwner): boolean {
    if (owner.handle.fd !== -1) return false;
    try {
      const info = fstatSync(owner.fd, { bigint: true });
      return owner.identity !== undefined && `${info.dev}:${info.ino}` !== owner.identity;
    } catch (error) { return (error as NodeJS.ErrnoException | null)?.code === "EBADF"; }
  }
  async function closeBackupFile(owner: BackupFileOwner): Promise<void> {
    if (owner.closed) return;
    if (owner.closeAttempt) {
      try { await owner.closeAttempt; } catch { /* Original error remains independently reportable. */ }
      if (owner.closed || backupFileRetired(owner)) { owner.closed = true; backupFiles.delete(owner); return; }
      throw new MaintenanceFailure("maintenance_lost", "backup-file-close-unknown");
    }
    const attempt = (async () => {
      try {
        owner.nativeCloseAttempt = owner.handle.close();
        await owner.nativeCloseAttempt;
        if (owner.handle.fd !== -1) throw new MaintenanceFailure("maintenance_lost", "backup-file-close-unknown");
        owner.closed = true; backupFiles.delete(owner);
      } catch (error) {
        backupCleanupErrors.push(error);
        if (backupFileRetired(owner)) { owner.closed = true; backupFiles.delete(owner); }
        throw error;
      }
    })();
    owner.closeAttempt = attempt; await attempt;
  }
  async function cleanupBackupPassfile(owner: BackupPassfileOwner): Promise<void> {
    owner.cleanupAttempted = true;
    try {
      let named;
      try { named = await lstat(owner.path, { bigint: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") { backupPassfiles.delete(owner); return; }
        throw error;
      }
      if (owner.file.identity === undefined && owner.file.handle.fd !== -1) {
        const actual = fstatSync(owner.file.fd, { bigint: true }); owner.file.identity = `${actual.dev}:${actual.ino}`;
      }
      if (!named.isFile() || named.nlink !== 1n || owner.file.identity === undefined
        || `${named.dev}:${named.ino}` !== owner.file.identity)
        throw new MaintenanceFailure("maintenance_lost", "backup-passfile-identity");
      await unlink(owner.path); backupPassfiles.delete(owner);
    } catch (error) { backupCleanupErrors.push(error); throw error; }
  }
  async function withBackupPassfile<T>(connection: PostgresConnection, directory: string,
    files: BackupFileOwner[], names: BackupPassfileOwner[], callback: (environment: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    let failed = false, first: unknown, result: T | undefined;
    const from = names.length;
    try {
      await privateDirectory(directory);
      const path = join(directory, `.pgpass-${randomUUID()}`);
      const passfile = await openBackupFile(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, files, names);
      await closeBackupFile(passfile);
      assertOpen(); result = await callback({ ...connection.childEnvironment, PGPASSFILE: path });
    } catch (error) { failed = true; first = error; }
    for (const name of names.slice(from)) {
      try { await cleanupBackupPassfile(name); }
      catch (error) { if (!failed) { failed = true; first = error; } }
    }
    if (failed) throw first;
    return result!;
  }
  async function withPassfile<T>(connection: PostgresConnection, directory: string,
    callback: (environment: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    await privateDirectory(directory);
    const path = join(directory, `.pgpass-${randomUUID()}`);
    const passfile = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    await passfile.close();
    try { return await callback({ ...connection.childEnvironment, PGPASSFILE: path }); }
    finally { await unlink(path).catch(() => {}); }
  }
  async function withSourceLock<T>(kind: "control" | "snapshot", callback: (lock: SourceLock) => Promise<T>): Promise<T> {
    await assertMutex();
    const heldMutex = mutex!;
    const publicMutex = publicMutexes.get(heldMutex), factory = auditFactories.get(heldMutex);
    if (!publicMutex || !factory) throw new MaintenanceFailure("maintenance_lost");
    if (lockActive) throw new MaintenanceFailure("maintenance_busy");
    lockActive = true;
    let session: Session | undefined, active = false, transactionId = "", changed = false, backupUsed = false, factsInvalidated = false, factsUsed = false, controlSqlUsed = false, trustedWriteUsed = false, failed = false;
    let trackedLock: SourceLock | undefined;
    let controllerUsed = false, registrationCandidate = false;
    let tables: readonly PostgresTable[] = [], lockedSchemaDigest: string | undefined;
    let frozenCapture: DatabaseManifests | undefined;
    try {
      session = await connect(sourceConnection, true, true, "source-control");
      // This inventory precedes BEGIN. The snapshot's first SELECT must occur only after LOCK.
      tables = await listPostgresTables(session.client, sourceConnection.schema);
      await session.client.query(kind === "snapshot" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE" : "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
      await session.client.query("SET LOCAL synchronous_commit=on");
      await session.client.query(`LOCK TABLE ${tables.map(table => `${quote(sourceConnection.schema)}.${quote(table.name)}`).join(",")}
        IN ${kind === "snapshot" ? "SHARE" : "SHARE ROW EXCLUSIVE"} MODE NOWAIT`);
      active = true;
      transactionId = (await session.client.query("SELECT pg_catalog.pg_current_xact_id()::text AS id")).rows[0].id;
      if (!same(tables, await listPostgresTables(session.client, sourceConnection.schema))) throw new MaintenanceFailure("source_changed");
      const locked = session;
      const assertHeld = async (check?: () => void) => {
        await assertMutex(mutex, check);
        if (!active || locked.ended) throw new MaintenanceFailure("maintenance_lost");
        const actual = (await checkedReader(locked.client, check).query(`SELECT pg_catalog.pg_current_xact_id_if_assigned()::text AS id,
          (SELECT count(*)::text FROM pg_catalog.pg_locks WHERE pid=pg_backend_pid() AND locktype='relation'
           AND granted AND mode=$1 AND relation=ANY($2::oid[])) AS count`,
        [kind === "snapshot" ? "ShareLock" : "ShareRowExclusiveLock", tables.map(table => table.oid)])).rows[0];
        if (actual?.id !== transactionId || actual.count !== String(tables.length)) { invalidate(); throw new MaintenanceFailure("maintenance_lost"); }
      };
      if (kind === "snapshot") assertSnapshotLock = assertHeld;
      const factsAccess: SourceFactsAccess = { root: heldMutex.root, mutexIdentity: heldMutex.identity,
          assertUnchangedLock: async () => { await assertHeld(); if (factsInvalidated) throw new MaintenanceFailure("maintenance_lost"); },
          observe: () => lock.observeSourceClients(),
          decodedRows: observation => decodePostgresSourceRows(locked.client, observation),
          validateSource(value, observation) {
            const actual = object(observation.sourceIdentity);
            const expected = { kind: "postgres", database_oid: actual.databaseOid, schema_oid: actual.schemaOid,
              database_name: actual.databaseName, schema_name: actual.schemaName, configurationDigest: sha256(source.connectionString) };
            if (!same(value, expected)) throw new MaintenanceFailure("source_changed");
          },
          inspectWriters: async (observation, rows, roots, audit) => {
            const blockers = await inspectWriters({ ...observation, clients: rows as readonly Readonly<Record<string, Json>>[] }, "external", true, audit);
            if (blockers.length === 0) await inspectSourceFileWriters(roots);
            return blockers;
          },
          runtimeRows: async () => {
            try {
              return {
                runners: (await locked.client.query(`SELECT b.id AS binding_id,b.member_id,r.generation,r.lease_owner,r.exit_confirmed,
                  r.process_identity_json,r.state FROM agent_runtime_bindings b LEFT JOIN agent_runner_states r ON r.binding_id=b.id`)).rows,
                owners: (await locked.client.query("SELECT member_id,binding_id,generation,lease_owner,lease_expires_at FROM agent_runtime_members")).rows,
              };
            } catch (error) {
              if (lost || locked.ended) throw new MaintenanceFailure("maintenance_lost", "source-client-facts");
              throw safeError(error, "source_writer_unknown", "source-client-facts");
            }
          },
        };
      const lock: SourceLock = {
        async observe() {
          await assertHeld(); const result = await observation(locked);
          lockedSchemaDigest ??= result.manifests.schemaManifestDigest;
          if (lockedSchemaDigest !== result.manifests.schemaManifestDigest) throw new MaintenanceFailure("source_changed");
          return result;
        },
        async observeSourceClients() {
          await assertHeld();
          try {
            const result = await sourceClientsObservation(locked);
            lockedSchemaDigest ??= result.schemaManifestDigest;
            if (lockedSchemaDigest !== result.schemaManifestDigest) throw new MaintenanceFailure("source_changed");
            await assertHeld(); return result;
          } catch (error) { throw safeError(error, "snapshot_invalid", "source-clients"); }
        },
        withSourceClientFacts: async (plan, consume) => {
          // Reject this expired window before issuing a lease for the still-held mutex.
          await factsAccess.assertUnchangedLock();
          factsUsed = true;
          return withSourceClientFacts(factsAccess, plan, consume,
            { lease: factory.bind(adapter, heldMutex, lock, factsAccess.assertUnchangedLock), lock });
        },
        readSourceClientAudit: plan => {
          factsUsed = true;
          return readSourceClientAudit(factsAccess, plan, factory.bind(adapter, heldMutex, lock, factsAccess.assertUnchangedLock), lock);
        },
        async anchor(change) {
          if (trustedWriteUsed) throw new MaintenanceFailure("maintenance_lost");
          assertControlSqlAnchorAllowed(lock);
          await assertHeld(); factsInvalidated = true; assertAnchor(change, mutex!);
          const current = await readPostgresMaintenanceState(locked.client, { required: true });
          if (!same(current, change.expected)) throw new MaintenanceFailure("source_changed");
          const expectedCas = cas(change.expected, 12);
          assertControlSqlAnchorAllowed(lock);
          const result = await locked.client.query(`UPDATE storage_maintenance SET admission=$1,fence_epoch=$2,owner_generation=$3,
            active_migration_id=$4,plan_digest=$5,control_root_json=$6,mutex_identity_json=$7,journal_record_ref=$8,
            journal_digest=$9,journal_sequence=$10 WHERE singleton=$11 AND ${expectedCas.clause}`,
          [change.admission, change.fenceEpoch, change.ownerGeneration, change.activeMigrationId, change.planDigest,
            canonicalJson(change.controlRootIdentity), canonicalJson(change.mutexIdentity), change.journal.ref,
            change.journal.sha256, change.journalSequence, 1, ...expectedCas.parameters]);
          if (result.rowCount !== 1) throw new MaintenanceFailure("source_changed");
          changed = true;
        },
        backup(destination) {
          const task = (async () => {
            const files: BackupFileOwner[] = [], names: BackupPassfileOwner[] = [];
            let failed = false, first: unknown;
            const fail = (error: unknown) => { if (!failed) { failed = true; first = error; } invalidate(); };
            let monitor: ReturnType<typeof setInterval> | undefined, monitorPending: Promise<void> | undefined;
            let result: { manifests: DatabaseManifests; toolchain: Json } | undefined;
            const finish = async () => {
              clearInterval(monitor);
              if (monitorPending) await monitorPending;
              for (const owner of files) if (backupFiles.has(owner) && !owner.closeAttempt) {
                try { await closeBackupFile(owner); } catch (error) { fail(error); }
              }
              for (const name of names) if (backupPassfiles.has(name) && !name.cleanupAttempted) {
                try { await cleanupBackupPassfile(name); } catch (error) { fail(error); }
              }
            };
            try {
              await assertHeld();
              if (kind !== "snapshot" || changed || backupUsed) throw new MaintenanceFailure("phase_conflict");
              backupUsed = true;
              const capture = await lock.observe();
              if (capture.state.admission !== "sealed") throw new MaintenanceFailure("phase_conflict");
              const writers = await inspectWriters(capture, "backup-before");
              if (writers.length) throw new MaintenanceFailure(writers[0]!.code);
              const versions = await postgresToolVersions(sourceConnection.childEnvironment, abort.signal, "backup_capability_unavailable");
              const publicBinding = sourceConnection.schema === "public"
                ? await readPublicRestoreCatalogBinding(locked.client, await readIdentity(locked, sourceConnection, true), capture.manifests, versions.pgDump) : undefined;
              const snapshotId = (await locked.client.query("SELECT pg_catalog.pg_export_snapshot() AS id")).rows[0]?.id;
              if (typeof snapshotId !== "string" || !/^[0-9A-Fa-f-]+$/.test(snapshotId)) throw new MaintenanceFailure("snapshot_invalid");
              await privateDirectory(dirname(destination));
              const output = await openBackupFile(destination, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, files);
              let publicArchiveDigest: string | undefined;
              monitor = setInterval(() => {
                if (monitorPending) return;
                const pending = assertHeld().catch(fail).finally(() => { if (monitorPending === pending) monitorPending = undefined; });
                monitorPending = pending;
              }, 500); monitor.unref();
              try {
                await withBackupPassfile(sourceConnection, dirname(destination), files, names, async environment => {
                  const result = await runPostgresTool("pg_dump", ["--format=custom", `--snapshot=${snapshotId}`,
                    `--schema=${quote(sourceConnection.schema)}`, "--strict-names", "--lock-wait-timeout=5000", "--no-password"],
                  environment, { failure: "backup_capability_unavailable", signal: abort.signal, outputFd: output.handle.fd });
                  if (result.stderrPresent) throw new MaintenanceFailure("backup_capability_unavailable");
                });
                assertOpen(); await output.handle.sync();
                assertOpen(); const info = await output.handle.stat();
                assertOpen(); const header = Buffer.alloc(5); await output.handle.read(header, 0, 5, 0);
                if (!info.isFile() || info.size <= 5 || info.nlink !== 1 || (info.mode & 0o077) !== 0 || header.toString("ascii") !== "PGDMP")
                  throw new MaintenanceFailure("snapshot_invalid");
                if (publicBinding) publicArchiveDigest = await postgresFileDigest(output.handle, () => {
                  if (abort.signal.aborted) throw new MaintenanceFailure("maintenance_lost");
                });
              } catch (error) { fail(error); }
              await finish(); if (failed) throw first;
              if (writerObservation.hasSubscribers) note({ kind: "backup-file-complete" });
              await assertHeld();
              const after = await observe();
              if (!same(after.manifests, capture.manifests) || !same(after.source, capture.source)) throw new MaintenanceFailure("source_changed");
              if ((await inspectWriters(after, "backup-after")).length) throw new MaintenanceFailure("source_writer_unknown");
              const identity = await readIdentity(locked, sourceConnection, true);
              frozenCapture = capture.manifests;
              if (publicBinding && publicArchiveDigest) {
                publicBackup = { sha256: publicArchiveDigest,
                  manifestDigest: digestJson(capture.manifests), binding: publicBinding, owner: heldMutex, capture };
                publicBackupSourceChanged = false;
              }
              result = { manifests: capture.manifests, toolchain: { formatVersion: 1, engine: "postgres", format: "custom",
                pgDump: versions.pgDump, pgRestore: versions.pgRestore, serverVersion: identity.serverVersion,
                scope: object(capture.manifests.schema).scope!, sourceIdentityDigest: capture.source.identityDigest,
                exportedSnapshotIdDigest: sha256(snapshotId), fsync: identity.fsync, synchronousCommit: "on",
                sequenceConsistency: { profile: "single-migration-identity-v1", sealedAndNoOtherBackends: true,
                  beforeAfterTypedStateMatched: true, sequenceIsNotMvccFrozen: true } } };
            } catch (error) { fail(error); }
            await finish();
            if (failed) throw first;
            return result!;
          })();
          backupTasks.add(task);
          void task.then(() => backupTasks.delete(task), () => backupTasks.delete(task));
          return task;
        },
        assertHeld,
        withTrustedTransaction: async callback => {
          await assertHeld();
          if (kind !== "control" || trustedWriteUsed) throw new MaintenanceFailure("maintenance_lost");
          trustedWriteUsed = true;
          factsInvalidated = true; controlSqlUsed = true; changed = true;
          const tx: DbTransaction = {
            async query<T extends DbRow>(sql: string, params: readonly unknown[] = []) {
              return (await locked.client.query(renderPlaceholders(sql), [...params])).rows as T[];
            },
            async exec(sql: string, params: readonly unknown[] = []) {
              return (await locked.client.query(renderPlaceholders(sql), [...params])).rowCount ?? 0;
            },
          };
          const value = await callback(tx);
          await assertHeld();
          return value;
        },
      };
      trackedLock = lock;
      // Capture the concrete owned streams. Local close prevents new commands, but server lock release
      // is only established when a fresh real operation mutex AND source transaction lock are granted.
      const streamOf = (client: Client) => (client as unknown as { connection?: { stream?: { readonly closed?: boolean } } }).connection?.stream;
      const sourceStream = streamOf(locked.client), mutexStream = streamOf(heldMutex.session.client);
      currentControllerSource = { lock, session: locked, held: heldMutex, mutex: publicMutex, failures: [], controller: false,
        callbackClosed: false, retirementFailed: false };
      controllerSources.set(lock, { adapter, mutex: publicMutex, select: () => {
        controllerUsed = true;
        if (currentControllerSource?.lock === lock) currentControllerSource.controller = true;
      }, access: Object.freeze({ kind, root: heldMutex.root, assertHeld,
        withAdvanceFacts: (plan, consume) => {
          controllerUsed = true; factsUsed = true;
          return withControllerSourceClientFacts(factsAccess, plan, factory.bind(adapter, heldMutex, lock, factsAccess.assertUnchangedLock), lock, consume);
        },
        withCancellationFacts: (plan, consume) => {
          controllerUsed = true; factsUsed = true;
          return withCancellationSourceClientFacts(factsAccess, plan, factory.bind(adapter, heldMutex, lock, factsAccess.assertUnchangedLock), lock, consume);
        },
        stageRegistration: () => factory.stageRegistration(adapter, heldMutex, lock),
        stageCandidate: async (reference, record) => { await factory.stageControlCandidate(adapter, heldMutex, lock, reference, record); registrationCandidate = true; },
        invalidate: () => factory.close(),
      } satisfies ControllerSourceAccess) });
      bindControlSql(lock, { adapter, root: heldMutex.root, control: kind === "control", assertHeld,
        invalidateFacts: () => { factsInvalidated = true; controlSqlUsed = true; changed = true; },
        observe: () => lock.observeSourceClients(), manifests: () => lock.observe(), write: plan => writePostgresControlSql(locked.client, plan),
        sourceHandleClosed: () => sourceStream?.closed === true, mutexHandleClosed: () => mutexStream?.closed === true });
      const result = await callback(lock);
      currentControllerSource.callbackClosed = true;
      const pending = finishControlSqlCallback(lock), restore = finishControllerRestoreCallback(lock);
      if (pending) { await pending; assertControlSqlCommit(lock); }
      if (restore) await restore;
      if (backupTasks.size) await Promise.allSettled([...backupTasks]);
      if (activeVerifications.size) await Promise.allSettled([...activeVerifications]);
      if (currentControllerSource.failures.length) throw currentControllerSource.failures[0];
      await assertHeld();
      if (frozenCapture) {
        const final = await observation(locked);
        if (final.manifests.frozenBusinessManifestDigest !== frozenCapture.frozenBusinessManifestDigest)
          throw new MaintenanceFailure("source_changed");
        if ((await inspectWriters(final, "snapshot-final")).length) throw new MaintenanceFailure("source_writer_unknown");
      }
      if (lockedSchemaDigest) {
        const fresh = await connect(sourceConnection, true);
        let freshFailed = false;
        try {
          await fresh.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
          const catalog = await readPostgresCatalog(fresh.client, sourceConnection.schema);
          if (digestJson(catalog.schema) !== lockedSchemaDigest) throw new MaintenanceFailure("source_changed");
          await fresh.client.query("COMMIT");
        } catch (error) { freshFailed = true; throw error; }
        finally {
          if (factsUsed && !controllerUsed) await endFactsSession(fresh);
          else {
            try { await endSession(fresh, true); }
            catch (error) {
              noteControlSql(trackedLock, "close-failure", controllerUsed ? error : safeError(error, "maintenance_lost", "fresh-schema-close"));
              if (!freshFailed) throw error;
            }
          }
        }
      }
      // The native control transaction sees its own updates. Retain the original
      // archive only across the same sealed source, fence, plan and frozen data;
      // V still validates the complete actual journal path separately.
      if (publicBackup && kind === "control" && !(await samePublicBackupWindow(publicBackup, await observation(locked))))
        publicBackupSourceChanged = true;
      await validateControlSqlCommit(lock); assertControlSqlCommit(lock); noteControlSql(lock, "committing");
      if ((await session.client.query("COMMIT")).command !== "COMMIT") throw new MaintenanceFailure("maintenance_lost");
      noteControlSql(lock, "committed"); if (registrationCandidate) factory.noteCommitReturned(adapter, heldMutex, lock);
      active = false; return result;
    } catch (error) {
      failed = true;
      if (currentControllerSource && currentControllerSource.lock === trackedLock) currentControllerSource.callbackClosed = true;
      if (controllerUsed) factory.close();
      noteControlSql(trackedLock, "failure", error);
      retainPendingControlSqlFailure(trackedLock); retainPendingControllerRestoreFailures(trackedLock);
      const pending = finishControlSqlCallback(trackedLock), restore = finishControllerRestoreCallback(trackedLock);
      await Promise.allSettled([...(pending ? [pending] : []), ...(restore ? [restore] : [])]);
      if (backupTasks.size) { invalidate(); await Promise.allSettled([...backupTasks]); }
      if (activeVerifications.size) await Promise.allSettled([...activeVerifications]);
      if (controllerUsed) factory.close();
      if (session) {
        try { await session.client.query("ROLLBACK"); }
        catch (failure) { noteControlSql(trackedLock, "rollback-failure", failure); }
      }
      if (controllerUsed) throw error;
      throw safeError(error, "snapshot_invalid");
    } finally {
      active = false; lockActive = false; assertSnapshotLock = undefined;
      if (trackedLock) archiveOwners.delete(trackedLock);
      currentControllerSource = undefined;
      if (failed || lost) publicBackup = undefined;
      if (session) {
        try {
          if (controlSqlUsed) await endSession(session, true);
          else if (factsUsed && !controllerUsed) await endFactsSession(session); else await endSession(session, true);
          if (registrationCandidate && !failed) {
            if (!session.ended || !trackedLock || !(session.client as unknown as { connection?: { stream?: { closed?: boolean } } }).connection?.stream?.closed)
              throw new MaintenanceFailure("maintenance_lost");
            factory.noteSourceClosed(adapter, heldMutex, trackedLock);
          }
        } catch (error) {
          if (factsUsed) invalidate();
          publicBackup = undefined;
          noteControlSql(trackedLock, "close-failure", error); if (!failed) throw error;
        }
      }
    }
  }
  function verifyDatabase(databaseFile: string, expected: DatabaseManifests, restoreDirectory: string): Promise<Json> {
    const original = currentControllerSource;
    if (!original || original.callbackClosed) return Promise.reject(new MaintenanceFailure("maintenance_lost"));
    const operation = verifyDatabaseOperation(databaseFile, expected, restoreDirectory);
    activeVerifications.add(operation);
    void operation.then(() => activeVerifications.delete(operation), error => {
      activeVerifications.delete(operation);
      // Only a settled ordinary refusal may be handled by the source callback.
      // Actual controller, pending and retirement failures stay with its owner.
      if (original.controller || original.callbackClosed || original.retirementFailed)
        original.failures.push(error);
    });
    return operation;
  }
  async function verifyDatabaseOperation(databaseFile: string, expected: DatabaseManifests, restoreDirectory: string): Promise<Json> {
    await assertMutex();
    if (!assertSnapshotLock) throw new MaintenanceFailure("maintenance_lost");
    await assertSnapshotLock();
    const original = currentControllerSource;
    const selected = !publicBackup && original ? await readAnchoredControllerArchive(adapter, original.mutex, original.lock) : undefined;
    if (selected && (databaseFile !== selected.databaseFile || !same(expected, selected.manifests))) throw new MaintenanceFailure("snapshot_invalid");
    if (selected) expected = selected.manifests;
    if (!verificationConnection || verificationConnection.schema !== sourceConnection.schema) throw new MaintenanceFailure("restore_verification_unavailable");
    if (!same(expected, buildDatabaseManifests("postgres", expected.schema, expected.tables, expected.controlRows))
      || object(expected.schema).profile !== "boardroom-pg16-closed-schema-v1") throw new MaintenanceFailure("snapshot_invalid");
    await privateDirectory(restoreDirectory);
    const isPublic = sourceConnection.schema === "public";
    const preserveFailure = original?.controller === true;
    const target = await connect(verificationConnection, false, isPublic, "inspection", preserveFailure,
      () => { if (original) original.retirementFailed = true; });
    let input: Awaited<ReturnType<typeof open>> | undefined;
    let monitor: ReturnType<typeof setInterval> | undefined, monitorPending: Promise<void> | undefined;
    let targetIdentity: PostgresDatabaseIdentity | undefined, verifiedTargetIdentity: PostgresDatabaseIdentity | undefined;
    const applicationName = `boardroom-public-restore:${randomUUID()}`;
    let publicPipelineStarted = false;
    let publicDeadline: number | undefined;
    const checkPublicDeadline = () => {
      if (publicDeadline !== undefined && performance.now() >= publicDeadline)
        throw new MaintenanceFailure("restore_verification_unavailable");
    };
    const checkSuccess = isPublic ? () => { checkPublicDeadline(); assertOpen(); } : undefined;
    const targetReader = checkedReader(target.client, checkSuccess);
    let assertPublicCurrent: (() => Promise<void>) | undefined;
    let result: Json | undefined;
    const errors: unknown[] = [];
    try {
      const identity = await readIdentity(target, verificationConnection, false, checkSuccess);
      targetIdentity = identity;
      const sourceIdentity = mutex!.sourceIdentity;
      if (identity.systemIdentifier === sourceIdentity.systemIdentifier
        && (identity.databaseOid === sourceIdentity.databaseOid || identity.databaseName === sourceIdentity.databaseName))
        throw new MaintenanceFailure("restore_verification_unavailable");
      if (identity.fsync !== "on" || identity.inRecovery) throw new MaintenanceFailure("restore_verification_unavailable");
      const verificationKey = createHash("sha256").update(`boardroom-verification-v1:${identity.systemIdentifier}:${identity.databaseOid}`).digest();
      if ((await targetReader.query("SELECT pg_catalog.pg_try_advisory_lock($1::integer,$2::integer) AS held",
        [verificationKey.readInt32BE(0), verificationKey.readInt32BE(4)])).rows[0]?.held !== true)
        throw new MaintenanceFailure("restore_verification_unavailable");
      const assertEmpty = async () => {
        const empty = (await targetReader.query(`SELECT
        NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND n.nspname !~ '^pg_temp')
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema'))
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema'))
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('public','pg_catalog','information_schema')
          AND nspname !~ '^pg_toast' AND nspname !~ '^pg_temp')
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_extension WHERE extname<>'plpgsql')
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_largeobject_metadata)
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_default_acl)
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_depend WHERE refclassid='pg_namespace'::regclass
          AND refobjid=(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname='public'))
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_event_trigger)
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_foreign_server)
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_publication)
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_prepared_xacts WHERE database=current_database())
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datid=$1::oid AND pid<>pg_backend_pid()) AS empty`, [identity.databaseOid])).rows[0]?.empty;
      if (empty !== true) throw new MaintenanceFailure("restore_verification_unavailable");
      };
      await assertEmpty();
      if (!same(await readPostgresEnvironment(targetReader), object(expected.schema).environment))
        throw new MaintenanceFailure("restore_verification_unavailable");
      const expectedRoles = object(expected.schema).requiredRoles;
      if (!Array.isArray(expectedRoles)) throw new MaintenanceFailure("snapshot_invalid");
      const roleNames = expectedRoles.map(role => String(object(role).name));
      if (!same(await readPostgresRoles(targetReader, roleNames), expectedRoles)) throw new MaintenanceFailure("restore_verification_unavailable");
      let restoredWith: Json;
      if (isPublic) {
        let backup = publicBackup;
        let archiveOwner: ReturnType<typeof archiveOwners.get>;
        if (!backup && selected && original) {
          if (currentControllerSource !== original || original.held !== mutex || archiveOwners.has(original.lock))
            throw new MaintenanceFailure("maintenance_lost");
          input = await open(selected.databaseFile, constants.O_RDONLY | constants.O_NOFOLLOW);
          const owned: { fd: number; identity?: string } = { fd: input.fd }; verificationInputs.set(input, owned);
          const info = fstatSync(input.fd, { bigint: true }); owned.identity = `${info.dev}:${info.ino}`;
          const identity = archiveIdentity(info), header = Buffer.alloc(5); await input.read(header, 0, 5, 0);
          if (String(info.size) !== selected.database.bytes || archiveIdentity(await lstat(databaseFile, { bigint: true })) !== identity
            || header.toString("ascii") !== "PGDMP" || await postgresFileDigest(input) !== selected.database.sha256)
            throw new MaintenanceFailure("snapshot_invalid");
          // N07 needs a fresh tool version; it shares the one existing success
          // deadline with the subsequent public pipeline, never resets it.
          publicDeadline ??= performance.now() + 300_000;
          const versions = await postgresToolVersions(sourceConnection.childEnvironment, abort.signal, "restore_verification_unavailable");
          checkPublicDeadline();
          // Catalog/OIDs/roles come from this exact currently held source session.
          // The archive header never supplies its own restore permission.
          const binding = await readPublicRestoreCatalogBinding(original.session.client,
            await readIdentity(original.session, sourceConnection, true), selected.manifests, versions.pgDump);
          archiveOwner = { owner: original.held, input, identity, selected, binding };
          archiveOwners.set(original.lock, archiveOwner);
          backup = { sha256: selected.database.sha256, manifestDigest: digestJson(selected.manifests),
            binding, owner: original.held, capture: selected.observation };
        }
        // Invalid archive authority is distinct from a live source whose controls
        // have changed since the native backup. Preserve both fail-closed gates.
        if (!backup || backup.manifestDigest !== digestJson(expected)) throw new MaintenanceFailure("snapshot_invalid");
        if (archiveOwner ? !same(await original!.lock.observe(), archiveOwner.selected.observation)
          : publicBackupSourceChanged || !(await samePublicBackupWindow(backup, await observe())))
          throw new MaintenanceFailure("source_changed");
        const assertCurrent = async () => {
          await assertMutex(mutex, checkSuccess); if (!assertSnapshotLock) throw new MaintenanceFailure("maintenance_lost"); await assertSnapshotLock(checkSuccess);
          if (archiveOwner) {
            if (currentControllerSource !== original || archiveOwners.get(original!.lock) !== archiveOwner
              || archiveOwner.owner !== mutex || archiveOwner.input.fd < 0
              || archiveIdentity(await archiveOwner.input.stat({ bigint: true })) !== archiveOwner.identity
              || archiveIdentity(await lstat(databaseFile, { bigint: true })) !== archiveOwner.identity)
              throw new MaintenanceFailure("maintenance_lost");
          }
          const live = await readIdentity(target, verificationConnection, false, checkSuccess);
          const { schemaOid: _oldSchema, ...oldIdentity } = identity, { schemaOid: _newSchema, ...liveIdentity } = live;
          const held = (await targetReader.query(`SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks WHERE locktype='advisory'
            AND pid=pg_backend_pid() AND database=$1::oid AND classid=$2::oid AND objid=$3::oid AND objsubid=2
            AND mode='ExclusiveLock' AND granted) AS held`, [identity.databaseOid,
          String(verificationKey.readUInt32BE(0)), String(verificationKey.readUInt32BE(4))])).rows[0]?.held;
          if (!same(oldIdentity, liveIdentity) || verifiedTargetIdentity && !same(verifiedTargetIdentity, live) || held !== true) {
            invalidate(); throw new MaintenanceFailure("maintenance_lost");
          }
          assertOpen();
        };
        assertPublicCurrent = assertCurrent;
        monitor = setInterval(() => {
          if (monitorPending) return;
          monitorPending = assertCurrent().catch(invalidate).finally(() => { monitorPending = undefined; });
        }, 500); monitor.unref();
        publicPipelineStarted = true;
        restoredWith = await withPassfile(verificationConnection, restoreDirectory, environment => {
          // Start at the same first native stage as before, never at connection setup or
          // once per child. Keep this deadline after the helper and its file cleanup finish.
          publicDeadline ??= performance.now() + 300_000;
          return restorePostgresPublic({ archivePath: databaseFile, archiveDigest: backup.sha256, binding: backup.binding, restoreDirectory,
            environment: { ...environment, PGAPPNAME: applicationName }, signal: abort.signal, deadline: publicDeadline, assertCurrent,
            beforeExecute: async () => { await assertCurrent(); await assertEmpty(); },
          });
        });
        checkPublicDeadline();
        await waitForOwnedVerificationBackendExit(target, identity, applicationName, checkPublicDeadline);
        checkPublicDeadline();
      } else {
        const versions = await postgresToolVersions(verificationConnection.childEnvironment, abort.signal, "restore_verification_unavailable");
        input = await open(databaseFile, constants.O_RDONLY | constants.O_NOFOLLOW);
        const owned: { fd: number; identity?: string } = { fd: input.fd }; verificationInputs.set(input, owned);
        const native = fstatSync(input.fd, { bigint: true }); owned.identity = `${native.dev}:${native.ino}`;
        const info = await input.stat();
        const header = Buffer.alloc(5); await input.read(header, 0, 5, 0);
        if (!info.isFile() || info.nlink !== 1 || info.size <= 5 || (info.mode & 0o077) !== 0 || header.toString("ascii") !== "PGDMP")
          throw new MaintenanceFailure("snapshot_invalid");
        if (selected && original) {
          const identity = archiveIdentity(await input.stat({ bigint: true }));
          if (currentControllerSource !== original || original.held !== mutex || archiveOwners.has(original.lock)
            || String(info.size) !== selected.database.bytes || archiveIdentity(await lstat(databaseFile, { bigint: true })) !== identity
            || await postgresFileDigest(input) !== selected.database.sha256) throw new MaintenanceFailure("snapshot_invalid");
          archiveOwners.set(original.lock, { owner: original.held, input, identity, selected });
        }
        await withPassfile(verificationConnection, restoreDirectory, environment => runPostgresTool("pg_restore",
          [postgresDatabaseArgument(verificationConnection.database), "--format=custom", "--single-transaction", "--exit-on-error", "--no-password"],
          environment, { failure: "restore_verification_unavailable", signal: abort.signal, inputFd: input!.fd }));
        restoredWith = { pgRestore: versions.pgRestore, singleTransaction: true, ownershipPreserved: true, aclPreserved: true };
      }
      await assertMutex(mutex, checkSuccess);
      await assertSnapshotLock(checkSuccess);
      checkPublicDeadline();
      await targetReader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const restoredIdentity = await readIdentity(target, verificationConnection, true, checkSuccess);
      checkPublicDeadline();
      if (restoredIdentity.databaseOid !== identity.databaseOid || restoredIdentity.systemIdentifier !== identity.systemIdentifier)
        throw new MaintenanceFailure("restore_verification_unavailable");
      verifiedTargetIdentity = restoredIdentity;
      const actual = await readPostgresManifests(targetReader, verificationConnection.schema);
      checkPublicDeadline();
      if (!same(expected, actual)) throw new MaintenanceFailure("snapshot_invalid");
      if ((await targetReader.query("SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datid=$1::oid AND pid<>pg_backend_pid() LIMIT 1", [identity.databaseOid])).rows.length)
        throw new MaintenanceFailure("restore_verification_unavailable");
      checkPublicDeadline();
      if (isPublic) assertOpen();
      const committed = await targetReader.query("COMMIT");
      if (isPublic && committed.command !== "COMMIT") throw new MaintenanceFailure("restore_verification_unavailable");
      checkPublicDeadline();
      result = { formatVersion: 1, engine: "postgres", verificationTargetIdentity: { ...restoredIdentity,
        descriptorDigest: verificationConnection.descriptorDigest }, restoredWith, schemaManifestDigest: actual.schemaManifestDigest,
        fullDataManifestDigest: actual.fullDataManifestDigest, frozenBusinessManifestDigest: actual.frozenBusinessManifestDigest,
        capturedControlManifestDigest: actual.capturedControlManifestDigest, exactFullDataAndControlMatched: true };
    } catch (error) {
      // A deadline discovered by the monitor aborts native work as well. Preserve
      // the timeout failure instead of reclassifying that cancellation as lock loss.
      let first = error; try { checkPublicDeadline(); } catch (deadline) { first = deadline; }
      const caught = preserveFailure ? first : safeError(first, "restore_verification_unavailable"); errors.push(caught); throw caught;
    }
    finally {
      clearInterval(monitor);
      try {
        // The monitor can discover a loss after COMMIT. Its catch invalidates the
        // adapter; consume that result before deciding whether a receipt may escape.
        await monitorPending;
        if (publicPipelineStarted && targetIdentity) await waitForOwnedVerificationBackendExit(target, targetIdentity, applicationName);
        if (result !== undefined && assertPublicCurrent) {
          checkPublicDeadline(); await assertPublicCurrent(); checkPublicDeadline();
        }
        if (selected && original && input && !isPublic) {
          const owned = archiveOwners.get(original.lock);
          if (!owned || owned.input !== input || owned.owner !== mutex || currentControllerSource !== original
            || archiveIdentity(await input.stat({ bigint: true })) !== owned.identity
            || archiveIdentity(await lstat(databaseFile, { bigint: true })) !== owned.identity)
            throw new MaintenanceFailure("maintenance_lost");
        }
      } catch (error) { if (original) original.retirementFailed = true;
        errors.push(preserveFailure ? error : safeError(error, "restore_verification_unavailable", "verification-final-check")); }
      // Every owned resource gets a close attempt even when an earlier cleanup failed.
      // A failed end response is not confirmation that the target session is gone.
      try { if (input) await closeVerificationInput(input); }
      catch (error) { if (original) original.retirementFailed = true;
        errors.push(preserveFailure ? error : safeError(error, "maintenance_lost", "verification-input-close")); }
      try { await endSession(target, true); }
      catch (error) { if (original) original.retirementFailed = true;
        errors.push(preserveFailure ? error : safeError(error, "maintenance_lost", "verification-target-close")); }
      if (original) archiveOwners.delete(original.lock);
      throwResourceFailures(errors);
    }
    // Failure cleanup may wait beyond the budget for real exits; that never extends
    // the success budget, including monitor completion and target session release.
    checkPublicDeadline();
    if (isPublic) {
      // The target was checked while its advisory lock was still held, then ended
      // deliberately. Recheck the source after that final await and linearize the
      // receipt with synchronous cancellation and deadline checks, with no await left.
      await assertMutex(mutex, checkSuccess);
      if (!assertSnapshotLock) throw new MaintenanceFailure("maintenance_lost");
      await assertSnapshotLock(checkSuccess);
      assertOpen(); checkPublicDeadline();
    }
    if (result === undefined) throw new MaintenanceFailure("restore_verification_unavailable");
    if (selected && original) {
      const current = await readAnchoredControllerArchive(adapter, original.mutex, original.lock);
      if (!current || !same(current, selected)) throw new MaintenanceFailure("source_changed");
      checkPublicDeadline();
    }
    return result;
  }

  /** A native child close is not a PostgreSQL backend exit receipt. Keep cleanup outside the
   * restore deadline and abort signal: cancelling cleanup could release the target too early. */
  async function waitForOwnedVerificationBackendExit(target: Session, identity: PostgresDatabaseIdentity, applicationName: string,
    checkSuccess?: () => void): Promise<void> {
    let cleanup: Client | undefined;
    try {
      while (true) {
        checkSuccess?.();
        const client = cleanup ?? target.client;
        try {
          await assertOrdinaryPostgresDatabase(client);
          const current = (await client.query(`SELECT (pg_catalog.pg_control_system()).system_identifier::text AS system_identifier,
            d.oid::text AS database_oid,d.datname AS database_name,inet_server_addr()::text AS address,inet_server_port() AS port,
            pg_postmaster_start_time()=$1::timestamptz AS same_postmaster
            FROM pg_catalog.pg_database d WHERE datname=current_database()`, [identity.postmasterStartedAt])).rows[0];
          if (current?.system_identifier !== identity.systemIdentifier || current.database_oid !== identity.databaseOid
            || current.database_name !== identity.databaseName || current.address !== identity.serverAddress || current.port !== identity.serverPort)
            throw new MaintenanceFailure("maintenance_lost");
          // A confirmed restart of this physical cluster retired every backend from this invocation.
          if (current.same_postmaster === false) return;
          const backends = (await client.query(`SELECT pid,backend_start::text FROM pg_catalog.pg_stat_activity
            WHERE datid=$1::oid AND application_name=$2 AND usename=current_user AND pid<>pg_backend_pid()`,
          [identity.databaseOid, applicationName])).rows;
          if (!backends.length) return;
          for (const backend of backends) await client.query(`SELECT pg_catalog.pg_terminate_backend(pid,1000)
            FROM pg_catalog.pg_stat_activity WHERE datid=$1::oid AND application_name=$2 AND usename=current_user
              AND pid=$3 AND backend_start=$4::timestamptz`, [identity.databaseOid, applicationName, backend.pid, backend.backend_start]);
        } catch (error) {
          checkSuccess?.();
          // No permission/network failure is an exit proof. An unavailable verification server
          // leaves this cleanup pending; it never reports a successful release or retries restore.
          if (cleanup) await cleanup.end().catch(() => {});
          cleanup = new Client({ ...verificationConnection!.clientConfig, application_name: `boardroom-cleanup:${randomUUID()}` });
          cleanup.on("error", () => {});
          try { await cleanup.connect(); await assertOrdinaryPostgresDatabase(cleanup); }
          catch { await cleanup.end().catch(() => {}); cleanup = undefined; }
          if (error instanceof MaintenanceFailure) invalidate();
        }
        await new Promise<void>(resolve => setTimeout(resolve, 100));
      }
    } finally { if (cleanup) await cleanup.end().catch(() => {}); }
  }
  const adapter: MaintenanceAdapter = { dialect: "postgres", observe, observeSourceClients, acquireMutex, withSourceLock, inspectWriters, verifyDatabase,
    async close() {
      if (closeAttempt) return closeAttempt;
      if (closed) return;
      closingStarted = true; publicBackup = undefined;
      if (mutex) auditFactories.get(mutex)?.close(); clearInterval(mutexTimer); abort.abort();
      const attempt = (async () => {
        const errors: unknown[] = [];
        try { await waitForPostgresTools(abort.signal); } catch (error) { errors.push(safeError(error, "maintenance_lost", "tool-close")); }
        await Promise.allSettled([...backupTasks]);
        const pendingErrors = backupCleanupErrors.splice(0);
        for (const owner of [...backupFiles]) {
          const eventsBefore = backupCleanupErrors.length;
          try { await closeBackupFile(owner); }
          catch (error) { if (backupCleanupErrors.length === eventsBefore) errors.push(error); }
        }
        for (const owner of [...backupPassfiles]) {
          const eventsBefore = backupCleanupErrors.length;
          try { await cleanupBackupPassfile(owner); }
          catch (error) { if (backupCleanupErrors.length === eventsBefore) errors.push(error); }
        }
        errors.unshift(...pendingErrors, ...backupCleanupErrors.splice(0));
        await Promise.allSettled([...activeVerifications]);
        for (const input of [...verificationInputs.keys()]) {
          try { await closeVerificationInput(input); }
          catch (error) { errors.push(safeError(error, "maintenance_lost", "verification-input-close")); }
        }
        const results = await Promise.allSettled([...sessions].map(session => endSession(session, true)));
        for (const result of results) if (result.status === "rejected") errors.push(safeError(result.reason, "maintenance_lost", "session-close"));
        if (mutex && !sessions.has(mutex.session)) { mutex.released = true; mutex = undefined; }
        if (!errors.length && !sessions.size && !verificationInputs.size && !backupFiles.size && !backupPassfiles.size && !backupTasks.size) closed = true;
        throwResourceFailures(errors);
      })();
      closeAttempt = attempt;
      try { await attempt; } finally { if (closeAttempt === attempt) closeAttempt = undefined; }
    },
  };
  return adapter;
}
