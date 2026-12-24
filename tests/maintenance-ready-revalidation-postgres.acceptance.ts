import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, lstat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "pg";
import type { SourceLock } from "../src/server/storage/maintenance/types.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import { controllerWriterFixture } from "./fixtures/maintenance-controller-history.ts";
import { openCatalogGuardTestCluster } from "./fixtures/postgres-catalog-guard-cluster.ts";

async function artifacts(root: string) {
  const files: [string, string][] = [];
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    const file = path.join(root, name);
    const info = await lstat(file);
    if (info.isDirectory()) continue;
    assert(info.isFile(), "only owned regular artifacts may be compared");
    files.push([name, createHash("sha256").update(await readFile(file)).digest("hex")]);
  }
  return files;
}

async function targetTables(connectionString: string) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 1000 });
  client.on("error", () => {});
  try {
    await client.connect();
    return (await client.query(`SELECT schemaname, tablename FROM pg_tables
      WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1,2`)).rows;
  } finally { await client.end(); }
}

async function owned<T>(resource: T, use: (resource: T) => Promise<void>, close: (resource: T) => Promise<void>) {
  let primary: { error: unknown } | undefined;
  try { await use(resource); } catch (error) { primary = { error }; }
  try { await close(resource); } catch (error) {
    if (primary) throw new AggregateError([primary.error, error], "C3 fixture execution and cleanup failed", { cause: primary.error });
    throw error;
  }
  if (primary) throw primary.error;
}

// Explicitly selected acceptance only. The test creates both endpoints from
// fresh owned clusters; caller-supplied DSNs are not an alternative.
test("C3 isolated PostgreSQL: genuine ready revalidation is read-only on success and rejected source bytes", { timeout: 180_000 }, async t => {
  assert.equal(process.platform, "linux");
  assert.equal(process.env.AGENT_STUDIO_PG_TEST_URL, undefined);
  assert.equal(process.env.AGENT_STUDIO_PG_CONNECTION_STRING, undefined);
  assert(!Object.keys(process.env).some(key => /^PG[A-Z]/.test(key)), "ambient libpq overrides forbidden");
  const bin = process.env.AGENT_STUDIO_PG_RESTART_BIN;
  assert(bin, "explicit private PostgreSQL tools required");
  // Fixed labels and monotonic elapsed time only; never include a DSN, path,
  // fixture value or exception in diagnostics. Keep the one test timeout.
  type Phase = "source-open" | "target-open" | "writer-restore-setup" | "ready-baseline" |
    "positive-read-only" | "tamper-rejection" | "fixture-cleanup" | "target-cleanup" | "source-cleanup";
  const phase = async <T>(name: Phase, run: () => Promise<T>): Promise<T> => {
    const started = process.hrtime.bigint();
    let completed = false;
    t.diagnostic(`C3 phase=${name} start`);
    try {
      const value = await run();
      completed = true;
      return value;
    } finally {
      const elapsedMs = (process.hrtime.bigint() - started) / 1_000_000n;
      t.diagnostic(`C3 phase=${name} elapsed_ms=${elapsedMs} completed=${completed}`);
    }
  };
  await owned(await phase("source-open", () => openCatalogGuardTestCluster(bin, "c3-ready-source")), async source => {
    await owned(await phase("target-open", () => openCatalogGuardTestCluster(bin, "c3-ready-target")), async verification => {
      process.env.AGENT_STUDIO_PG_TEST_URL = source.connectionString();
      await owned(await phase("writer-restore-setup", () => controllerWriterFixture("postgres", {
        legacyReady: true,
        separateVerification: { verificationAdminUrl: verification.connectionString(),
          sourceSystemIdentifier: source.systemIdentifier, verificationSystemIdentifier: verification.systemIdentifier },
      })), async fixture => {
        assert(fixture.verificationTarget);
        const url = fixture.verificationTarget.connectionString;
        assert.equal(new URL(url).port, new URL(verification.connectionString()).port);
        const { scope, before, bytes, target } = await phase("ready-baseline", async () => {
          const { scope } = await fixture.adapter.withSourceLock("control", lock =>
            fixture.writer.beginControllerCommand(fixture.adapter, fixture.mutex, lock,
              { operation: "resume-migration", request: fixture.request }, fixture.options));
          const before = await fixture.adapter.observeSourceClients();
          const bytes = await artifacts(fixture.store.root);
          const target = await targetTables(url);
          // The historical restore occurred before owner rotation; the newly
          // allocated verification target must remain unused in the read-only lane.
          assert.deepEqual(target, []);
          return { scope, before, bytes, target };
        });
        let forbiddenCalls = 0;
        const forbidden = () => { forbiddenCalls++; assert.fail("read-only ready issued a forbidden side effect"); };
        for (const name of ["createAttempt", "putJson", "putBytes", "putSourceFilePayload", "confirmDurable"] as const)
          t.mock.method(ArtifactStore.prototype, name, forbidden);
        t.mock.method(fixture.adapter, "verifyDatabase", forbidden);
        const guardReadOnlyLock = (lock: SourceLock) => {
          // Patch the native lock in place: private lock identity is unchanged.
          t.mock.method(lock, "backup", forbidden);
          t.mock.method(lock, "anchor", forbidden);
          t.mock.method(lock, "withTrustedTransaction", forbidden);
        };
        const unchanged = async () => {
          assert.equal(forbiddenCalls, 0);
          const current = await fixture.adapter.observeSourceClients();
          assert.equal(current.state.journalDigest, before.state.journalDigest);
          assert.equal(current.state.journalRecordRef, before.state.journalRecordRef);
          assert.equal(current.state.journalSequence, before.state.journalSequence);
          assert.deepEqual(current, before);
          assert.deepEqual(await artifacts(fixture.store.root), bytes);
          // This is a catalog observation, not a proof that no arbitrary
          // transient SQL write could have occurred on the target.
          assert.deepEqual(await targetTables(url), target);
        };
        await phase("positive-read-only", async () => {
          await fixture.adapter.withSourceLock("snapshot", async lock => {
            guardReadOnlyLock(lock);
            const view = await fixture.consumers.assertControllerReadyCurrent(scope, lock);
            assert.equal(view.ref.journal.sha256, before.state.journalDigest);
            await view.assertCurrent();
          });
          await unchanged();
        });
        await phase("tamper-rejection", async () => {
          await writeFile(fixture.profile.config, "changed owned source bytes", { mode: 0o600 });
          fixture.resetReadTimes();
          await assert.rejects(fixture.adapter.withSourceLock("snapshot", async lock => {
            guardReadOnlyLock(lock);
            return fixture.consumers.assertControllerReadyCurrent(scope, lock);
          }), { code: "plan_stale" });
          await unchanged();
        });
      }, fixture => phase("fixture-cleanup", async () => {
        try { t.mock.restoreAll(); } finally { await fixture.close(); }
      }));
    }, verification => phase("target-cleanup", async () => {
      delete process.env.AGENT_STUDIO_PG_TEST_URL;
      await verification.close();
    }));
  }, source => phase("source-cleanup", () => source.close()));
});
