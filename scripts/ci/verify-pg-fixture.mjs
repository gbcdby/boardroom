import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, writeSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const fixtureImageDigest = "sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663";
export const fixtureImageReference = `postgres@${fixtureImageDigest}`;
const dockerTimeoutMs = 10_000;
const maximumReceiptBytes = 16_384;
const fixtureMaxPreparedTransactions = 8;

// This SELECT runs inside the one job.services.postgres.id container. It never
// takes a caller-supplied database URL or changes a PostgreSQL setting.
export const fixtureReadbackSql = `SELECT json_build_object(
  'serverVersionNum', current_setting('server_version_num')::int,
  'serverVersion', current_setting('server_version'),
  'serverBuild', version(),
  'database', current_database(),
  'user', current_user,
  'systemIdentifier', (pg_control_system()).system_identifier::text,
  'postmasterStartedAt', pg_postmaster_start_time()::text,
  'dataDirectory', current_setting('data_directory'),
  'configFile', current_setting('config_file'),
  'autovacuum', current_setting('autovacuum'),
  'autovacuumSource', (SELECT source FROM pg_settings WHERE name='autovacuum'),
  'autovacuumSourceFile', (SELECT sourcefile FROM pg_settings WHERE name='autovacuum'),
  'autovacuumSourceLine', (SELECT sourceline FROM pg_settings WHERE name='autovacuum'),
  'autovacuumPendingRestart', (SELECT pending_restart FROM pg_settings WHERE name='autovacuum'),
  'autovacuumWorkers', (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type='autovacuum worker'),
  'maxPreparedTransactions', current_setting('max_prepared_transactions')::int,
  'maxPreparedTransactionsSource', (SELECT source FROM pg_settings WHERE name='max_prepared_transactions'),
  'maxPreparedTransactionsSourceFile', (SELECT sourcefile FROM pg_settings WHERE name='max_prepared_transactions'),
  'maxPreparedTransactionsSourceLine', (SELECT sourceline FROM pg_settings WHERE name='max_prepared_transactions'),
  'maxPreparedTransactionsPendingRestart', (SELECT pending_restart FROM pg_settings WHERE name='max_prepared_transactions'),
  'fsync', current_setting('fsync'),
  'inRecovery', pg_is_in_recovery(),
  'readOnly', current_setting('transaction_read_only')
) AS fixture_readback`;

function requireEvidence(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}
function object(value) {
  requireEvidence(value && typeof value === "object" && !Array.isArray(value), "fixture_metadata_invalid");
  return value;
}
function text(value, maximum = 512) {
  requireEvidence(typeof value === "string" && value.length > 0 && value.length <= maximum && !value.includes("\n"), "fixture_metadata_invalid");
  return value;
}
function integer(value) {
  requireEvidence(Number.isSafeInteger(value) && value >= 0, "fixture_metadata_invalid");
  return value;
}
function boolean(value) {
  requireEvidence(typeof value === "boolean", "fixture_metadata_invalid");
  return value;
}

/** Whitelist before persistence; no environment, credentials or SQL contents. */
export function projectReadback(input) {
  const value = object(input), result = {};
  for (const key of ["serverVersion", "serverBuild", "database", "user", "systemIdentifier", "postmasterStartedAt",
    "dataDirectory", "configFile", "autovacuum", "autovacuumSource", "maxPreparedTransactionsSource", "fsync", "readOnly"])
    result[key] = text(value[key]);
  for (const key of ["serverVersionNum", "autovacuumWorkers", "maxPreparedTransactions"]) result[key] = integer(value[key]);
  // A default or inaccessible setting can legitimately have no source file.
  // Preserve that failure evidence instead of mistaking NULL for a parser error.
  result.autovacuumSourceFile = value.autovacuumSourceFile === null ? null : text(value.autovacuumSourceFile);
  result.autovacuumSourceLine = value.autovacuumSourceLine === null ? null : integer(value.autovacuumSourceLine);
  result.maxPreparedTransactionsSourceFile = value.maxPreparedTransactionsSourceFile === null ? null : text(value.maxPreparedTransactionsSourceFile);
  result.maxPreparedTransactionsSourceLine = value.maxPreparedTransactionsSourceLine === null ? null : integer(value.maxPreparedTransactionsSourceLine);
  for (const key of ["autovacuumPendingRestart", "maxPreparedTransactionsPendingRestart", "inRecovery"]) result[key] = boolean(value[key]);
  return result;
}
export function assertQuietFixtureConfiguration(value, database = "boardroom_ci") {
  requireEvidence(value.database === database && value.user === "boardroom", "fixture_database_identity_mismatch");
  requireEvidence(/^\d+$/.test(value.systemIdentifier), "fixture_cluster_identity_invalid");
  requireEvidence(value.autovacuum === "off", "fixture_autovacuum_not_disabled");
  requireEvidence(value.dataDirectory.startsWith("/") && value.configFile === posix.join(value.dataDirectory, "postgresql.conf")
    && value.autovacuumSourceFile === value.configFile && value.autovacuumSource === "configuration file"
    && value.autovacuumSourceLine > 0 && value.autovacuumPendingRestart === false, "fixture_configuration_source_mismatch");
  requireEvidence(value.maxPreparedTransactions === fixtureMaxPreparedTransactions, "fixture_prepared_transactions_unavailable");
  requireEvidence(value.maxPreparedTransactionsSourceFile === value.configFile
    && value.maxPreparedTransactionsSource === "configuration file" && value.maxPreparedTransactionsSourceLine > 0
    && value.maxPreparedTransactionsPendingRestart === false, "fixture_prepared_configuration_source_mismatch");
  requireEvidence(value.readOnly === "on" && value.fsync === "on" && value.inRecovery === false, "fixture_readback_state_mismatch");
  // Off does not suppress anti-wraparound workers. A current worker is still a
  // failure, and the original production inventory remains authoritative later.
  requireEvidence(value.autovacuumWorkers === 0, "fixture_background_worker_present");
}
export function assertFixtureVersion(value) {
  requireEvidence(value.serverVersionNum === 160016 && /^16\.16(?:\s|$)/.test(value.serverVersion), "fixture_server_version_mismatch");
}

// Both private host-UID routes must publish the dedicated service only on
// IPv4 loopback. A loopback DSN alone does not constrain Docker publication.
export function assertPrivateFixturePorts(ports) {
  requireEvidence(Array.isArray(ports) && ports.length === 1 && ports[0] === "127.0.0.1:55432", "fixture_port_mismatch");
}

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: dockerTimeoutMs,
    maxBuffer: 65_536, stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const containerFormat = '{"id":{{json .Id}},"imageId":{{json .Image}},"requestedImage":{{json .Config.Image}},"running":{{json .State.Running}}}';
const imageFormat = '{"id":{{json .Id}},"repoDigests":{{json .RepoDigests}}}';
const officialReferences = new Set([fixtureImageReference, `library/${fixtureImageReference}`, `docker.io/library/${fixtureImageReference}`]);

export function runFixtureReadback(c1 = false, memory = false, transaction = false, decision = false, reader = false) {
  requireEvidence([c1, memory, transaction, decision, reader].every(value => typeof value === "boolean") && [c1, memory, transaction, decision, reader].filter(Boolean).length <= 1, "fixture_mode_conflict");
  const database = reader ? "boardroom_memory_reader_pg" : decision ? "boardroom_decision_pg" : transaction ? "boardroom_transaction_pg" : memory ? "boardroom_memory_pg" : c1 ? "boardroom_c1" : "boardroom_ci";
  const receipt = { version: 1, role: reader ? "read-only-owned-memory_reader-service-preflight" : decision ? "read-only-owned-decision-service-preflight" : transaction ? "read-only-owned-transaction-service-preflight" : memory ? "read-only-owned-memory-service-preflight" : c1 ? "read-only-owned-c1-service-preflight" : "read-only-owned-ci-service-preflight", status: "FAIL", stage: "service-input",
    expectedImage: fixtureImageReference, expectedServerVersionNum: 160016, expectedMaxPreparedTransactions: fixtureMaxPreparedTransactions,
    readbackQuerySha256: createHash("sha256").update(fixtureReadbackSql).digest("hex"),
    limits: { dockerCalls: c1 || memory || transaction || decision || reader ? 5 : 4, dockerTimeoutMs, statementTimeoutMs: 5000, receiptBytes: maximumReceiptBytes },
    boundary: "only this new CI cluster enables prepared transactions and disables regular autovacuum; anti-wraparound workers still fail closed",
    productionClients: "separate host/private tool versions remain in the existing preparation logs" };
  try {
    const id = process.env.BOARDROOM_CI_POSTGRES_CONTAINER_ID;
    requireEvidence(process.env.GITHUB_ACTIONS === "true" && typeof id === "string" && /^[a-f0-9]{64}$/.test(id), "fixture_service_identity_missing");
    receipt.stage = "container-identity";
    const rawContainer = object(JSON.parse(docker(["inspect", "--type", "container", "--format", containerFormat, id])));
    receipt.container = { id: text(rawContainer.id, 64), imageId: text(rawContainer.imageId, 80),
      requestedImage: text(rawContainer.requestedImage, 160), running: boolean(rawContainer.running) };
    requireEvidence(receipt.container.id === id && /^sha256:[a-f0-9]{64}$/.test(receipt.container.imageId)
      && officialReferences.has(receipt.container.requestedImage) && receipt.container.running, "fixture_container_identity_mismatch");
    receipt.stage = "image-identity";
    const rawImage = object(JSON.parse(docker(["image", "inspect", "--format", imageFormat, receipt.container.imageId])));
    requireEvidence(Array.isArray(rawImage.repoDigests) && rawImage.repoDigests.length <= 16, "fixture_image_metadata_invalid");
    receipt.image = { id: text(rawImage.id, 80), repoDigests: rawImage.repoDigests.map(value => text(value, 160)) };
    requireEvidence(receipt.image.id === receipt.container.imageId && receipt.image.repoDigests.some(value => officialReferences.has(value)), "fixture_image_digest_mismatch");
    if (c1 || memory || transaction || decision || reader) {
      receipt.stage = "port-identity";
      const ports = docker(["port", id, "5432/tcp"]).split("\n");
      assertPrivateFixturePorts(ports);
      receipt.ports = ports;
    }
    receipt.stage = "inspector-client-version";
    receipt.inspectorPsqlVersion = text(docker(["exec", "--user", "postgres", id, "psql", "--version"]), 256);
    receipt.stage = "configuration-readback";
    const rawReadback = docker(["exec", "--user", "postgres", "--env", "PGCONNECT_TIMEOUT=5", "--env", "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=5000", id,
      "psql", "--no-psqlrc", "--no-password", "--username", "boardroom", "--dbname", database,
      "--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1", "--command", fixtureReadbackSql]);
    receipt.readback = projectReadback(JSON.parse(rawReadback));
    assertQuietFixtureConfiguration(receipt.readback, database);
    assertFixtureVersion(receipt.readback);
    receipt.status = "PASS"; receipt.stage = "complete";
  } catch (error) {
    receipt.error = { name: typeof error?.name === "string" ? error.name.slice(0, 64) : "Error",
      code: typeof error?.code === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(error.code) ? error.code : "fixture_readback_failed" };
  }
  const directory = resolve(".agent-output/maintenance-native-diagnostics/pg-fixture");
  const path = join(directory, "receipt.json");
  try {
    const json = JSON.stringify(receipt, null, 2) + "\n";
    requireEvidence(Buffer.byteLength(json) <= maximumReceiptBytes, "fixture_receipt_too_large");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path, json, { mode: 0o600, flag: "wx" });
    writeSync(receipt.status === "PASS" ? process.stdout.fd : process.stderr.fd,
      JSON.stringify({ pgFixturePreflight: receipt.status, stage: receipt.stage, receipt: path }) + "\n");
  } catch {
    try { writeSync(process.stderr.fd, '{"pgFixturePreflight":"FAIL","reason":"receipt_unavailable"}\n'); } catch { /* Gate still fails. */ }
    return 1;
  }
  return receipt.status === "PASS" ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv.length === 2) process.exitCode = runFixtureReadback();
  else if (process.argv.length === 3 && process.argv[2] === "--c1") process.exitCode = runFixtureReadback(true);
  else if (process.argv.length === 3 && process.argv[2] === "--memory-data") process.exitCode = runFixtureReadback(false, true);
  else if (process.argv.length === 3 && process.argv[2] === "--transaction-data") process.exitCode = runFixtureReadback(false, false, true);
  else if (process.argv.length === 3 && process.argv[2] === "--decision-data") process.exitCode = runFixtureReadback(false, false, false, true);
  else if (process.argv.length === 3 && process.argv[2] === "--memory-reader-data") process.exitCode = runFixtureReadback(false, false, false, false, true);
  else process.exitCode = 2;
}
