import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, appendFile, copyFile, mkdir, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";

const execute = promisify(execFile);
export const h04Roles = Object.freeze({ administrator: "br_fixture_admin", control: "br_fixture_control",
  business: "br_fixture_business", verification: "br_fixture_verify" });
type FixtureDatabase = "postgres" | "h04_source" | "h04_verification" | "boardroom_wl";

/** Test-only adaptation of the existing restart fixture. This owns a fresh child/datadir, never a supplied database URL.
 * Trust authentication is deliberate fixture behavior, not evidence of the H04 production server epoch or HBA profile. */
export async function openCatalogGuardTestCluster(binaryDirectory: string, diagnostic: "h04" | "wr1" | "r05" | "cap01-source" | "cap01-target" | "c3-ready-source" | "c3-ready-target" | "wl10-wl11" = "h04") {
  assert.ok(isAbsolute(binaryDirectory), "private PostgreSQL tools require an explicit absolute directory");
  assert.equal(process.platform, "linux"); assert.notEqual(process.getuid?.(), 0);
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PG")));
  const c3 = diagnostic === "c3-ready-source" || diagnostic === "c3-ready-target";
  const binary = (name: string) => join(binaryDirectory, name);
  const command = async (program: string, args: readonly string[]) => {
    try { return (await execute(binary(program), [...args], { env: environment, timeout: 30_000, maxBuffer: 512_000 })).stdout; }
    catch { throw new Error(`owned H04 fixture ${program} failed`); }
  };
  for (const name of ["postgres", "initdb", "pg_ctl"]) {
    await access(binary(name), constants.X_OK);
    assert.match(await command(name, ["--version"]), /PostgreSQL\) 16\.15(?:\s|$)/,
      "an explicit wrong or missing capability must fail, never fall back to the main CI database");
  }
  const directory = await mkdtemp(join(tmpdir(), "br-h04-owned-"));
  const data = join(directory, "cluster"), log = join(directory, "postgres.log");
  const diagnostics = async () => {
    const evidence = resolve(".agent-output/maintenance-pg-restart");
    await mkdir(evidence, { recursive: true, mode: 0o700 });
    await copyFile(log, join(evidence, `${diagnostic}-postgres.log`)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  };
  const privatePort = async () => {
    const probe = createServer();
    try {
      probe.listen(0, "127.0.0.1"); await once(probe, "listening");
      const address = probe.address(); assert.ok(address && typeof address === "object");
      assert.notEqual(address.port, 5432);
      return address.port;
    } finally {
      if (probe.listening)
        await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    }
  };
  let port = c3 ? undefined : await privatePort();
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  let systemIdentifier: string | undefined;
  const connect = async (database: FixtureDatabase = "postgres", user: string = h04Roles.administrator) => {
    assert(port !== undefined, "owned PostgreSQL port not assigned");
    assert.ok(Object.values(h04Roles).some(role => role === user));
    const client = new Client({ host: "127.0.0.1", port, user, database, password: () => "", ssl: false,
      connectionTimeoutMillis: 1_000, ...(c3 ? { query_timeout: 5_000 } : {}), application_name: "boardroom-owned-h04-component-fixture" });
    client.on("error", () => {});
    try { await client.connect(); return client; }
    catch (error) { await client.end().catch(() => {}); throw error; }
  };
  const verifyOwner = async () => {
    const client = await connect();
    try {
      const row = (await client.query(`SELECT current_setting('data_directory') AS directory,
        current_setting('port') AS port,pg_catalog.host(inet_server_addr()) AS address,
        current_setting('server_version_num') AS version,
        (pg_control_system()).system_identifier::text AS system_identifier`)).rows[0];
      assert.equal(await realpath(row.directory), await realpath(data));
      assert.equal(row.port, String(port)); assert.equal(row.address, "127.0.0.1"); assert.equal(row.version, "160015");
      if (systemIdentifier !== undefined) assert.equal(row.system_identifier, systemIdentifier);
      systemIdentifier ??= row.system_identifier;
    } finally { await client.end(); }
  };
  const stop = async () => {
    if (!child) return;
    if (!c3) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
        await command("pg_ctl", ["-D", data, "-w", "-t", "30", "-m", "fast", "stop"]);
      const outcome = await closed!;
      assert.equal(outcome.code, 0); assert.equal(outcome.signal, null);
      await assert.rejects(access(join(data, "postmaster.pid")), { code: "ENOENT" });
      child = undefined;
      return;
    }
    const owned = child, completion = closed;
    assert(completion);
    const live = () => owned.exitCode === null && owned.signalCode === null;
    const errors: unknown[] = [];
    const wait = (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("owned C3 PostgreSQL stop deadline")), ms);
        timer.unref();
      });
      return Promise.race([completion, deadline]).finally(() => clearTimeout(timer));
    };
    const direct = async (signal: "SIGINT" | "SIGQUIT", ms: number) => {
      // Never derive a signal target from a PID file or caller. This exact
      // ChildProcess was allocated by spawn in this fixture.
      assert.strictEqual(child, owned);
      if (live() && owned.pid !== undefined) assert(owned.kill(signal), "could not stop owned PostgreSQL child");
      return wait(ms);
    };
    let outcome: Awaited<typeof completion> | undefined;
    try {
      if (live() && owned.pid !== undefined) {
        const pidFile = await readFile(join(data, "postmaster.pid"), "utf8");
        const [pid, dataDirectory] = pidFile.split("\n");
        assert.equal(pid, String(owned.pid));
        assert(dataDirectory, "owned PostgreSQL pid file must identify its data directory");
        assert.equal(await realpath(dataDirectory), await realpath(data));
        await command("pg_ctl", ["-D", data, "-w", "-t", "30", "-m", "fast", "stop"]);
      }
      outcome = await wait(5_000);
    } catch (error) {
      errors.push(error);
      try { outcome = await direct("SIGINT", 10_000); }
      catch (failure) {
        errors.push(failure);
        try { outcome = await direct("SIGQUIT", 5_000); }
        catch (last) { errors.push(last); }
      }
    }
    if (outcome) {
      try {
        await assert.rejects(access(join(data, "postmaster.pid")), { code: "ENOENT" });
        child = undefined;
        assert.equal(outcome.code, 0); assert.equal(outcome.signal, null);
      } catch (error) { errors.push(error); }
    } else {
      // Do not delete the root, even if a stop signal was requested.
      owned.unref();
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "owned C3 PostgreSQL stop failed", { cause: errors[0] });
  };
  const cleanup = async (reason?: { error: unknown }, verify = false) => {
    const errors: unknown[] = reason ? [reason.error] : [];
    const attempt = async (action: () => Promise<unknown>) => {
      try { await action(); } catch (error) { errors.push(error); }
    };
    if (verify) await attempt(verifyOwner);
    await attempt(stop);
    await attempt(diagnostics);
    if (!child) await attempt(() => rm(directory, { recursive: true, force: true }));
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "owned PostgreSQL fixture cleanup failed", { cause: errors[0] });
  };
  try {
    port ??= await privatePort();
    const share = resolve(binaryDirectory, "../../../../share/postgresql/16"), library = resolve(binaryDirectory, "../lib");
    await access(join(share, "postgres.bki"));
    await command("initdb", ["-D", data, "-U", h04Roles.administrator, "--auth=trust", "--no-locale", "--encoding=UTF8", "-L", share]);
    await appendFile(join(data, "postgresql.conf"), `\nlisten_addresses='127.0.0.1'\nport=${port}\nunix_socket_directories=''\nfsync=on\nsynchronous_commit=on\njit=off\ndynamic_library_path='${library.replaceAll("'", "''")}'\n`);
    const output = await open(log, "a", 0o600);
    try {
      child = spawn(binary("postgres"), ["-D", data], { shell: false, env: environment, stdio: ["ignore", output.fd, output.fd] });
      closed = new Promise(resolve => child!.once("close", (code, signal) => resolve({ code, signal })));
      await once(child, "spawn");
    } finally { await output.close(); }
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("owned H04 PostgreSQL child exited before readiness");
      try { await verifyOwner(); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" && !/starting up/.test(String(error))) throw error;
        if (Date.now() >= deadline) throw new Error("owned H04 PostgreSQL readiness deadline");
        await new Promise<void>(resolve => setTimeout(resolve, 50));
      }
    }
    return { connect, systemIdentifier: systemIdentifier!,
      connectionString(database: FixtureDatabase = "postgres") {
        return `postgresql://${h04Roles.administrator}@127.0.0.1:${port}/${database}`;
      },
      async close() {
        if (c3) return cleanup(undefined, true);
        await verifyOwner(); await stop(); await diagnostics(); await rm(directory, { recursive: true, force: true });
      } };
  } catch (error) {
    if (c3) await cleanup({ error });
    else { await diagnostics(); await stop(); await rm(directory, { recursive: true, force: true }); }
    throw error;
  }
}
