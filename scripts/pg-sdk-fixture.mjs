import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { Client } from "pg";

export function requireSdkPgUrl(env = process.env) {
  if (env.AGENT_STUDIO_DB_DRIVER !== undefined && env.AGENT_STUDIO_DB_DRIVER !== "postgres")
    throw new Error("SDK smoke requires PostgreSQL");
  const raw = env.AGENT_STUDIO_PG_TEST_URL?.trim();
  const url = raw && URL.parse(raw);
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2 ||
      ["options", "host", "port", "database", "dbname"].some(key => url.searchParams.has(key)))
    throw new Error("SDK smoke requires a dedicated AGENT_STUDIO_PG_TEST_URL without address or options overrides");
  return url.href;
}

export async function beginSdkReport(target, fields) {
  const runId = randomUUID();
  // Consumers must pair this invocation's marker plus exit status with the final
  // matching runId. A file left behind by a previous attempt is not a receipt.
  process.stderr.write(`SDK fixture run: ${runId}\n`);
  const publish = value => publishSdkReport(target, { ...fields, ...value, runId });
  await publish({ status: "RUNNING" });
  return publish;
}

export async function requireSdkPgUrlForReport(publish) {
  try { return requireSdkPgUrl(); }
  catch (error) {
    await publish({ status: "FAIL", driver: "postgres", errors: ["dedicated PostgreSQL test DSN missing or invalid"] });
    throw error;
  }
}

export async function openSdkPgFixture(raw) {
  const url = new URL(raw);
  const schema = `sdk_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: raw, connectionTimeoutMillis: 5000 });
  let created = false, verificationClosed = true, closing;
  const close = ({ dropSchema = true } = {}) => closing ??= (async () => {
    const failures = [];
    try { if (created && dropSchema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
    catch { failures.push(new Error("SDK schema removal failed")); }
    try { await admin.end(); } catch { failures.push(new Error("SDK administrative disconnect failed")); }
    if (failures.length) throw new AggregateError(failures, "SDK PostgreSQL fixture close failed");
    return { schema: !created ? "not-created" : dropSchema ? "removed" : "deferred" };
  })();
  try {
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    url.searchParams.set("options", `-c search_path=${schema}`);
    const [origin] = (await admin.query(SDK_PG_IDENTITY_SQL)).rows;
    const expected = { database: origin.database, role: origin.role, schema };
    const verify = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
    const verificationFailures = [];
    try {
      await verify.connect();
      await assertSdkPgIdentity(async sql => (await verify.query(sql)).rows, expected);
    } catch { verificationFailures.push(new Error("SDK fixture connection identity could not be verified")); }
    try { await verify.end(); }
    catch {
      verificationClosed = false;
      verificationFailures.push(new Error("SDK fixture verification connection did not close; schema cleanup deferred"));
    }
    if (verificationFailures.length) throw new SdkFixtureSetupError(verificationFailures);
    return { config: { dbDriver: "postgres", pgConnectionString: url.href }, expected, close };
  } catch (error) {
    const failures = error instanceof SdkFixtureSetupError
      ? [...error.errors] : [new Error("SDK could not prepare its dedicated PostgreSQL schema")];
    try { await close({ dropSchema: verificationClosed }); }
    catch (cleanup) {
      // close() only emits fixed, redacted diagnostics; never retain the driver error.
      failures.push(...(cleanup instanceof AggregateError ? cleanup.errors : [new Error("SDK fixture cleanup failed")]));
    }
    throw new SdkFixtureSetupError(failures);
  }
}

class SdkFixtureSetupError extends AggregateError {}

export function sdkFailureMessages(error, fallback, phase = "execution") {
  const phases = ["setup", "application identity", "SDK protocol", "npm startup", "same-data restart", "shutdown"];
  if (error instanceof SdkFixtureSetupError) return error.errors.map(item => item.message);
  const stage = phases.includes(phase) ? phase : "execution";
  const kind = error?.code === "ERR_ASSERTION" ? "assertion"
    : error?.name === "TimeoutError" ? "timeout" : "operation";
  return [`${fallback} (stage: ${stage}; category: ${kind})`];
}

export const SDK_PG_IDENTITY_SQL =
  'SELECT current_database() AS "database", current_user AS "role", current_schema() AS "schema"';

export async function assertSdkPgIdentity(query, expected) {
  const rows = await query(SDK_PG_IDENTITY_SQL);
  if (rows.length !== 1 || !["database", "role", "schema"].every(key =>
    typeof expected[key] === "string" && expected[key].length > 0 && rows[0]?.[key] === expected[key]))
    throw new Error("SDK application PostgreSQL connection did not match its dedicated fixture");
}

export async function assertSdkServerIdentity(server, expected) {
  if (server.database.kind !== "postgres") throw new Error("SDK application is not using PostgreSQL");
  await assertSdkPgIdentity(sql => server.database.query(sql), expected);
}

// A failed finalizer must not leave a prior PASS receipt in place. Each run
// publishes RUNNING before I/O and replaces it atomically with the final status.
export async function publishSdkReport(target, value) {
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID()}.pending`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(tmp, target);
  } finally { await rm(tmp, { force: true }).catch(() => {}); }
}

export async function cleanupSdkApplication({ startupAttempted, server, database, directory }, errors) {
  let stopped = !startupAttempted;
  if (server) {
    try { await server.close(); stopped = true; }
    catch { errors.push("application shutdown failed"); }
  }
  if (!stopped) errors.push("application shutdown unconfirmed; fixture cleanup deferred");
  try { await database?.close({ dropSchema: stopped }); }
  catch { errors.push("dedicated PostgreSQL fixture close failed"); }
  if (stopped && directory !== undefined) {
    try { await rm(directory, { recursive: true, force: true }); }
    catch { errors.push("temporary directory cleanup failed"); }
  }
  return stopped;
}

// Signal 0 is an existence check only; failure is proof of absence solely on ESRCH.
export function sdkProcessGroupAbsent(group, probe = process.kill) {
  if (!Number.isSafeInteger(group) || group < 2) throw new Error("invalid owned SDK process group");
  try { probe(-group, 0); return false; }
  catch (error) {
    if (error?.code === "ESRCH") return true;
    throw new Error("could not verify owned SDK process group exit");
  }
}
