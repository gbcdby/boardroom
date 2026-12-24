import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile, rename, symlink } from "node:fs/promises";
import path from "node:path";
import { canonicalJson, digestJson } from "../src/server/storage/maintenance/canonical.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";

import { publishV25KeyOnlyArtifact, readV25KeyOnlyArtifact } from "../src/server/identity/v25-takeover-key-only-store.ts";
import { buildV25KeyOnlyPayload } from "../src/server/identity/v25-takeover-key-only-r2.ts";
import { buildV25CreateIndexDdl } from "../src/server/identity/v25-create-index-ddl.ts";
import { buildV25TakeoverArtifact, FROZEN_P1_UNIVERSE_DIGEST } from "../src/server/identity/v25-takeover-migration.ts";


const source = { kind: "sqlite" as const, databaseInstanceId: "1".repeat(32), identityDigest: "2".repeat(64) };
const platformTest = ["linux", "darwin"].includes(process.platform) ? test : test.skip;

test("#152 canonical bodies preserve order-sensitive arrays and refuse lossy/non-JSON values", () => {
  assert.equal(canonicalJson({ z: [2, 1], a: "中" }), '{"a":"中","z":[2,1]}');
  assert.equal(digestJson({ z: [2, 1], a: "中" }), digestJson({ a: "中", z: [2, 1] }));
  for (const value of [undefined, NaN, Infinity, 9007199254740992, -0, 1n, new Date(), { a: undefined }, { a: () => 1 }, [, 1]])
    assert.throws(() => canonicalJson(value), /journal_invalid/);
  const cycle: unknown[] = []; cycle.push(cycle);
  assert.throws(() => canonicalJson(cycle), /journal_invalid/);
});

platformTest("#152 immutable artifact publication reads exact bytes and refuses corruption or root replacement", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "br-objects-"));
  const root = path.join(dir, "control");
  try {
    const store = await ArtifactStore.create(root, source);
    const ref = await store.putBytes("source-file-payload", Buffer.from([0, 255, 33]));
    assert.deepEqual(await store.readBytes(ref), Buffer.from([0, 255, 33]));
    assert.equal((await stat(store.pathFor(ref))).mode & 0o777, 0o600);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.deepEqual(await store.putBytes("source-file-payload", Buffer.from([0, 255, 33])), ref);
    const publication = await store.confirmDurable(ref);
    assert.deepEqual(publication.completed, ["file_sync", "immutable_name_verified", "directory_sync"]);
    await writeFile(store.pathFor(ref), Buffer.from([0, 254, 33]));
    await assert.rejects(store.readBytes(ref), /snapshot_invalid/);
    await rename(root, `${root}.moved`);
    await symlink(`${root}.moved`, root);
    await assert.rejects(store.readBytes(ref), /control_root_mismatch/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

platformTest("#152 publication fault before directory sync never yields a successful reference; orphan bytes remain untrusted", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "br-objects-crash-"));
  try {
    const store = await ArtifactStore.create(path.join(dir, "control"), source, { after: point => {
      if (point === "renamed") throw new Error("injected publication crash");
    } });
    await assert.rejects(store.putBytes("source-file-payload", Buffer.from("body")), /injected publication crash/);
    const reopened = await ArtifactStore.open(path.join(dir, "control"), source);
    const ref = await reopened.putBytes("source-file-payload", Buffer.from("body"));
    assert.equal(await readFile(reopened.pathFor(ref), "utf8"), "body");
    await assert.rejects(reopened.readBytes({ ...ref, ref: "../outside" }), /snapshot_invalid/);
    await assert.rejects(ArtifactStore.open(path.join(dir, "control"), { ...source, databaseInstanceId: "3".repeat(32) }), /control_root_mismatch/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

platformTest("#152 capability probes the actual control filesystem and reports only observed syscalls", async t => {
  const dir = await mkdtemp(path.join(process.cwd(), "maintenance-capability-test-"));
  try {
    const operations: string[] = [];
    const store = await ArtifactStore.create(path.join(dir, "control"), source, { after: point => { operations.push(point); } });
    const capability = await store.capability();
    assert.deepEqual(operations, ["temp_written", "file_synced", "renamed", "directory_synced"]);
    assert.equal(capability.powerLossTested, false);
    assert.equal(capability.rootIdentity.path, store.root);
    t.diagnostic(JSON.stringify({ platform: capability.platform, filesystemType: capability.filesystemType,
      node: capability.node, observed: operations, powerLossTested: capability.powerLossTested }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Synthetic contract observations only: this fixture does not open a database,
// attest a sealed source or establish that a key was absent.
const keyOnlyInput = {
  contract: "m2-v25-takeover-migration/r2", mode: "key-only", backend: "sqlite", baseVersion: 25,
  targetUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST, source,
  planDigest: "3".repeat(64), predecessorDigest: "4".repeat(64),
  beforeCatalogDigest: "5".repeat(64), afterCatalogDigest: "6".repeat(64),
  guardBeforeDigest: "7".repeat(64), guardAfterDigest: "8".repeat(64),
  operations: [{
    kind: "create-index", table: "agent_runtime_bindings", columns: ["id", "group_binding_id"],
    ddlDigest: buildV25CreateIndexDdl({ table: "agent_runtime_bindings", columns: ["id", "group_binding_id"] }).sqlDigest,
    columnDeclarationDigest: "9".repeat(64), observedKeysDigest: "a".repeat(64),
    keyColumns: [{ name: "id", cid: 0, declaredType: "TEXT", declaredCollation: "BINARY" },
      { name: "group_binding_id", cid: 14, declaredType: "TEXT", declaredCollation: "BINARY" }],
  }],
};

platformTest("EV7-R2-STORE-01 durable canonical bytes, exact stored digest and independent fresh reread", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "br-r2-objects-"));
  try {
    const points: string[] = [];
    const root = path.join(dir, "control");
    const store = await ArtifactStore.create(root, source, { after: point => { points.push(point); } });
    const built = buildV25KeyOnlyPayload(keyOnlyInput);
    const read = store.readBytes.bind(store), confirm = store.confirmDurable.bind(store);
    const verified: string[] = [];
    store.confirmDurable = async ref => { const result = await confirm(ref); verified.push("durable"); return result; };
    store.readBytes = async ref => { const result = await read(ref); verified.push("read"); return result; };
    const binding = await publishV25KeyOnlyArtifact(store, keyOnlyInput);
    assert.deepEqual(verified, ["durable", "read"]);
    assert.deepEqual(points, ["temp_written", "file_synced", "renamed", "directory_synced"]);
    assert.equal(binding.contractDigest, built.sha256);
    assert.equal(binding.artifactRef.sha256, built.sha256);
    assert.equal(binding.artifactRef.bytes, String(built.bytes.length));
    assert.deepEqual(await readFile(store.pathFor(binding.artifactRef)), built.bytes);
    assert.equal(store.kindFor(binding.artifactRef), "v25-takeover-migration");
    assert(Object.isFrozen(binding.artifactRef));
    const reopened = await ArtifactStore.open(root, source);
    assert.deepEqual(await readV25KeyOnlyArtifact(reopened, binding), built.value);
    // A second invocation must actually reread, not reuse the first decoded object.
    const corrupt = Buffer.from(built.bytes); corrupt[0] = 0;
    await writeFile(store.pathFor(binding.artifactRef), corrupt);
    await assert.rejects(readV25KeyOnlyArtifact(reopened, binding), /snapshot_invalid/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

platformTest("EV7-R2-STORE-02 reject routes and oversized references before read; no historical or other-kind fallback", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "br-r2-routes-"));
  try {
    const store = await ArtifactStore.create(path.join(dir, "control"), source);
    const binding = await publishV25KeyOnlyArtifact(store, keyOnlyInput);
    const other = await store.putJson("v25-takeover-completion-proof", keyOnlyInput);
    assert.equal(other.sha256, binding.contractDigest);
    const legacy = buildV25TakeoverArtifact({
      contract: "m2-v25-takeover-migration/r1", backend: "sqlite", source, baseVersion: 25,
      targetUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST, beforeCatalogDigest: keyOnlyInput.beforeCatalogDigest,
      afterCatalogDigest: keyOnlyInput.afterCatalogDigest, guardBeforeDigest: keyOnlyInput.guardBeforeDigest,
      guardAfterDigest: keyOnlyInput.guardAfterDigest,
      operations: [{ kind: "add-column", table: "t", name: "c", declaredType: "TEXT" }],
    });
    const legacyRef = await store.putJson("v25-takeover-migration", legacy.envelope);
    // Even an existing same-digest object of another kind cannot satisfy the route.
    const original = store.readBytes.bind(store); let reads = 0;
    store.readBytes = async ref => { reads++; return original(ref); };
    for (const bad of [
      { ...binding, bodyFormatVersion: 1 }, { ...binding, outerFormatVersion: 3 },
      { ...binding, encoding: "envelope/r1" }, { ...binding, eventKind: "other" },
      { ...binding, phase: "other" }, { ...binding, kind: "v25-takeover-completion-proof", artifactRef: other },
      { ...binding, artifactRef: other },
      { ...binding, contractDigest: "b".repeat(64) },
      { ...binding, artifactRef: { ...binding.artifactRef, bytes: "1048577" } },
      { ...binding, artifactRef: { ...binding.artifactRef, bytes: "0" } },
    ]) await assert.rejects(readV25KeyOnlyArtifact(store, bad), /invalid_v25_key_only_r2/);
    assert.equal(reads, 0);
    const wrongSource = { ...source, databaseInstanceId: "b".repeat(32) };
    await assert.rejects(readV25KeyOnlyArtifact(store, { ...binding, source: wrongSource }), /control_root_mismatch/);
    await assert.rejects(publishV25KeyOnlyArtifact(store, { ...keyOnlyInput, source: wrongSource }), /control_root_mismatch/);
    assert.equal(reads, 0);
    await assert.rejects(readV25KeyOnlyArtifact(store, { ...binding, planDigest: "b".repeat(64) }), /invalid_v25_key_only_r2/);
    assert.equal(reads, 1);
    await rm(store.pathFor(binding.artifactRef));
    await assert.rejects(readV25KeyOnlyArtifact(store, binding), /ENOENT/);
    assert.equal(reads, 2);
    await assert.rejects(readV25KeyOnlyArtifact(store, {
      ...binding, artifactRef: legacyRef, contractDigest: legacyRef.sha256,
    }), /invalid_v25_key_only_r2/);
    assert.equal(reads, 3);
    assert.deepEqual(await store.readJson(legacyRef, "v25-takeover-migration"), legacy.envelope);
    assert.deepEqual(await store.readJson(other, "v25-takeover-completion-proof"), keyOnlyInput);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

platformTest("EV7-R2-STORE-03 invalid input never publishes; publication or durable confirmation failure cannot yield binding", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "br-r2-fault-"));
  try {
    const root = path.join(dir, "control");
    const store = await ArtifactStore.create(root, source, { after: point => {
      if (point === "renamed") throw new Error("injected publish interruption");
    } });
    await assert.rejects(publishV25KeyOnlyArtifact(store, { ...keyOnlyInput, operations: [] }), /invalid_v25_key_only_r2/);
    assert.equal(store.publicationOutcomes().records.length, 0);
    await assert.rejects(publishV25KeyOnlyArtifact(store, keyOnlyInput), /injected publish interruption/);
    const reopened = await ArtifactStore.open(root, source);
    const confirm = reopened.confirmDurable.bind(reopened);
    // Existing orphan is not itself publication success; explicitly deny sync.
    reopened.confirmDurable = async () => { throw new Error("injected durability denial"); };
    await assert.rejects(publishV25KeyOnlyArtifact(reopened, keyOnlyInput), /injected durability denial/);
    reopened.confirmDurable = confirm;
    const binding = await publishV25KeyOnlyArtifact(reopened, keyOnlyInput);
    assert.deepEqual(await readV25KeyOnlyArtifact(reopened, binding), buildV25KeyOnlyPayload(keyOnlyInput).value);
    // Fresh object: reject the adapter's explicit confirmation and its actual
    // read, independently of putJson's own sync and verifyFile calls.
    const fresh = { ...keyOnlyInput, planDigest: "f".repeat(64) };
    reopened.confirmDurable = async () => { throw new Error("injected explicit confirmation denial"); };
    await assert.rejects(publishV25KeyOnlyArtifact(reopened, fresh), /injected explicit confirmation denial/);
    reopened.confirmDurable = confirm;
    const read = reopened.readBytes.bind(reopened);
    reopened.readBytes = async () => { throw new Error("injected readback denial"); };
    await assert.rejects(publishV25KeyOnlyArtifact(reopened, fresh), /injected readback denial/);
    reopened.readBytes = read;
    await publishV25KeyOnlyArtifact(reopened, fresh);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
