import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import type { QueryResult } from "pg";
import { recoveryFixture } from "./fixtures/maintenance-capture-recovery.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import { MaintenanceFailure } from "../src/server/storage/maintenance/error.ts";
import type { OperationMutex } from "../src/server/storage/maintenance/types.ts";
import { nativeTest } from "./fixtures/maintenance-capture-recovery-postgres-entry.ts";

nativeTest("#152 C2 postgres: interrupted first T and Q prefixes are fresh read-only progress", async t => {
  for (const stopped of [1, 2, 3] as const) await t.test("after commit " + stopped, async child => {
    const f = await recoveryFixture("postgres"), failure = new MaintenanceFailure("maintenance_lost", "C2 response loss");
    try {
      f.recovery.afterSourceClose = stage => { if (stage === stopped) throw failure; };
      await assert.rejects(f.captureSnapshot(f.options, f.request), error => error === failure);
      delete f.recovery.afterSourceClose;
      const current = await f.observe(), names = await readdir(path.join(f.reference.controlRoot, "journals", f.plan.migrationId));
      child.mock.method(ArtifactStore.prototype, "putJson", async () => { throw new Error("replay cannot publish"); });
      f.state.events.length = 0;
      const replay = await f.captureSnapshot(f.options, f.request);
      assert("kind" in replay && replay.kind === "anchored-progress");
      assert.equal(replay.reached, stopped === 1 ? "first-capture" : stopped === 2 ? "takeover" : "recapture");
      assert.equal(replay.ref.ownerGeneration, current.state.ownerGeneration);
      assert.equal(replay.ref.journal.sha256, current.state.journalDigest);
      assert.deepEqual(await f.observe(), current); assert.deepEqual(f.state.events, ["live-begin", "live-end"]);
      assert.deepEqual(await readdir(path.join(f.reference.controlRoot, "journals", f.plan.migrationId)), names);
    } finally { child.mock.restoreAll(); await f.close(); }
  });
});

nativeTest("#152 C2 postgres: lost actual advisory mutex never grants overlap with the active T source transaction", async t => {
  const f = await recoveryFixture("postgres"), query = Client.prototype.query;
  let reached!: () => void, resume!: () => void;
  const reachedT = new Promise<void>(resolve => { reached = resolve; }), continueT = new Promise<void>(resolve => { resume = resolve; });
  let mutexClient: Client | undefined, held: OperationMutex | undefined;
  let running: ReturnType<typeof f.captureSnapshot> | undefined, other: Awaited<ReturnType<typeof f.createAdapter>> | undefined;
  let otherMutex: OperationMutex | undefined;
  try {
    t.mock.method(Client.prototype, "query", async function(this: Client, ...args: unknown[]) {
      const result = await Reflect.apply(query, this, args) as QueryResult;
      const database = (this as unknown as { connectionParameters: { database: string } }).connectionParameters.database;
      if (!mutexClient && database === f.database && typeof args[0] === "string"
        && args[0].startsWith("SELECT pg_catalog.pg_try_advisory_lock") && result.rows[0]?.acquired === true) mutexClient = this;
      return result;
    } as typeof query);
    f.recovery.onOwner = owner => {
      const acquire = owner.adapter.acquireMutex.bind(owner.adapter);
      owner.adapter.acquireMutex = async (...args) => held = await acquire(...args);
    };
    f.recovery.onLock = async (_lock, stage) => { if (stage === 2) { reached(); await continueT; } };
    running = f.captureSnapshot(f.options, f.request); void running.catch(() => {});
    await Promise.race([reachedT, running.then(() => { throw new Error("T transaction boundary missing"); })]);
    assert(held && mutexClient); await assert.rejects(held.release(), { code: "maintenance_busy" });
    await mutexClient.query("SELECT pg_catalog.pg_advisory_unlock_all()");
    const before = await f.observe(), store = await ArtifactStore.open(f.reference.controlRoot, f.plan.source);
    other = await f.createAdapter(); otherMutex = await other.acquireMutex(store.identity, (await other.observe()).state);
    let entered = false;
    await assert.rejects(other.withSourceLock("control", async () => { entered = true; }), { code: "maintenance_busy" });
    assert.equal(entered, false); await otherMutex.release(); otherMutex = undefined; await other.close(); other = undefined;
    resume(); await assert.rejects(running); running = undefined;
    assert.deepEqual((await f.observe()).state, before.state); assert.equal(before.state.journalSequence, 2);
    delete f.recovery.onLock; delete f.recovery.onOwner; t.mock.restoreAll();
    const replay = await f.captureSnapshot(f.options, f.request);
    assert("kind" in replay && replay.kind === "anchored-progress" && replay.reached === "first-capture");
  } finally {
    resume(); await running?.catch(() => {}); t.mock.restoreAll();
    try { await otherMutex?.release(); } finally { await other?.close(); await f.close(); }
  }
});
