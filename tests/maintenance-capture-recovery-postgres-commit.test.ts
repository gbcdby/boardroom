import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { recoveryFixture } from "./fixtures/maintenance-capture-recovery.ts";
import { errorLeaves, rejected } from "./fixtures/maintenance-backup-lifecycle.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import { verifyRestoreBundleClosure } from "../src/server/storage/maintenance/journal.ts";
import { captureSnapshotMaintenance } from "../src/server/storage/maintenance/capture.ts";
import type { ContinueRequest } from "../src/server/storage/maintenance/types.ts";
import type { ControllerOwner } from "../src/server/storage/maintenance/controller-owner.ts";
import { nativeTest } from "./fixtures/maintenance-capture-recovery-postgres-entry.ts";

nativeTest("#152 C2 postgres: real commits are externally visible before the next source lock and dump", async () => {
  const f = await recoveryFixture("postgres", { sessions: true, initialGeneration: 3 });
  try {
    const committed: Record<string, unknown>[] = [], beforeCommit: Record<string, unknown>[] = [];
    let backups = 0, backupCompleted = false;
    f.recovery.onLock = (lock, _stage, kind) => {
      if (kind === "control") {
        const anchor = lock.anchor;
        lock.anchor = async change => {
          const before = await f.query("SELECT admission,owner_generation,journal_sequence,journal_digest FROM storage_maintenance");
          await anchor(change);
          const independent = await f.query("SELECT admission,owner_generation,journal_sequence,journal_digest FROM storage_maintenance");
          assert.deepEqual(independent, before, "an independent session cannot see uncommitted CAS state");
          beforeCommit.push(independent[0]!);
        };
      } else {
        const backup = lock.backup;
        lock.backup = async destination => {
          await lock.assertHeld(); backups++;
          const actual = await backup(destination);
          assert.equal((await readFile(destination)).subarray(0, 5).toString(), "PGDMP");
          await lock.assertHeld(); backupCompleted = true; return actual;
        };
      }
    };
    f.recovery.afterSourceClose = async () => {
      committed.push((await f.query("SELECT admission,owner_generation,journal_sequence,journal_digest FROM storage_maintenance"))[0]!);
    };
    const result = await f.captureSnapshot(f.options, f.request);
    assert.equal("kind" in result && result.kind, "unverified-bundle");
    if (!("kind" in result) || result.kind !== "unverified-bundle") throw new Error("unverified bundle required");
    assert.deepEqual(committed.map(row => [row.admission, String(row.owner_generation), String(row.journal_sequence)]),
      [["sealed", "4", "2"], ["sealed", "5", "3"], ["sealed", "5", "4"], ["sealed", "5", "4"]]);
    assert.deepEqual(beforeCommit.map(row => [row.admission, String(row.owner_generation), String(row.journal_sequence)]),
      [["draining", "4", "1"], ["sealed", "4", "2"], ["sealed", "5", "3"]]);
    assert.equal(backups, 1); assert.equal(backupCompleted, true);
    const store = await ArtifactStore.open(f.reference.controlRoot, f.plan.source);
    const closure = await verifyRestoreBundleClosure(store, result.bundle, result.publication);
    assert.deepEqual(closure.chain.nodes.map(n => n.record.event), ["enter", "capture", "takeover", "capture"]);
    assert.deepEqual(closure.bundle.capture, result.ref);
    assert.equal(closure.manifests.controlRows.storage_maintenance[0]!.journal_digest, result.ref.journal.sha256);
    assert.equal(f.events.filter(e => e.event === "owner").length, 1);
    assert.equal(f.events.at(-1)!.event, "adapter-close-end");
    assert.deepEqual(Object.keys(result).sort(), ["kind", "ref", "bundle", "publication"].sort());
    delete f.recovery.onLock; delete f.recovery.afterSourceClose;
    assert.deepEqual(await f.captureSnapshot(f.options, f.request), { kind: "anchored-progress", reached: "recapture", ref: result.ref });
  } finally { await f.close(); }
});

nativeTest("#152 C2 postgres: real dump read failure keeps literal undefined before safeError and its independent undefined close", async t => {
  const f = await recoveryFixture("postgres"), open = fs.promises.open;
  let reads = 0, closes = 0, oldOwner: ControllerOwner | undefined;
  try {
    f.recovery.onOwner = owner => { oldOwner = owner; };
    t.mock.method(fs.promises, "open", async (...args: Parameters<typeof open>) => {
      const handle = await Reflect.apply(open, fs.promises, args);
      if (typeof args[0] === "string" && args[0].startsWith(f.reference.controlRoot + path.sep)
        && args[0].endsWith(path.sep + "database.dump")) {
        const read = handle.read.bind(handle), close = handle.close.bind(handle);
        handle.read = (async (...values: unknown[]) => { await Reflect.apply(read, handle, values); reads++; throw undefined; }) as typeof handle.read;
        handle.close = async () => { closes++; await close(); throw undefined; };
      }
      return handle;
    }); syncBuiltinESMExports();
    const outcome = await rejected(f.captureSnapshot(f.options, f.request));
    assert.equal(outcome.failed, true); assert(reads > 0); assert.equal(closes, 1);
    const errors = errorLeaves(outcome.error); assert.strictEqual(errors[0], undefined);
    assert.equal(errors.filter(value => value === undefined).length, 2, "body and physical close are distinct failed events");
    assert(oldOwner); assert.equal(oldOwner.adapterClosed, false);
    const current = await f.observe(); assert.equal(current.state.journalSequence, 4); assert.equal(current.state.admission, "sealed");
    t.mock.restoreAll(); syncBuiltinESMExports(); delete f.recovery.onOwner;
    const replay = await f.captureSnapshot(f.options, f.request);
    assert("kind" in replay && replay.kind === "anchored-progress");
    assert.equal(oldOwner.adapterClosed, true, "new entry first retires the same original D owner");
    assert.equal(f.events.filter(event => event.owner === oldOwner && event.event === "adapter-close-begin").length, 2);
    assert.deepEqual((await f.observe()).state, current.state);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await f.close(); }
});

nativeTest("#152 C2 postgres: production empty registry rejects planned and sealed starts without D or successor Jq", async () => {
  const f = await recoveryFixture("postgres");
  try {
    const planned = await f.observe();
    await assert.rejects(captureSnapshotMaintenance(f.options, f.request), { code: "backup_capability_unavailable" });
    assert.deepEqual(await f.observe(), planned);
    const first = await f.capture(f.options, f.request); assert.equal(first.status, "paused");
    if (first.status !== "paused") throw new Error("actual first capture required");
    const sealed = await f.observe();
    const request: ContinueRequest = { ...f.request, requestId: "production-successor", expectedPhase: "quiesced", expectedJournalDigest: first.ref.journal.sha256 };
    await assert.rejects(captureSnapshotMaintenance(f.options, request), { code: "backup_capability_unavailable" });
    assert.deepEqual(await f.observe(), sealed);
    assert.equal((await readdir(path.join(f.reference.controlRoot, "journals", f.plan.migrationId))).length, 2);
    assert.deepEqual((await readdir(f.reference.controlRoot, { recursive: true })).filter(name =>
      /(^|\/)(database-snapshot\.bin|database\.sqlite|database\.dump|restore-bundle\.json|publication\.json|verification\.json|receipt\.json)$/.test(name)), []);
  } finally { await f.close(); }
});
