import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { identityFixture } from "./helpers/identity-fixture.ts";
import { createRuntimeRepository } from "../src/server/runtime/repository.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import { STORAGE_CONTROL_TABLES, sqliteGuardManifestForTables } from "../src/server/storage/schema-guards.ts";
import type { SourceLock, SourceRef } from "../src/server/storage/maintenance/types.ts";
import { prepareMaintenanceEvidence } from "../src/server/identity/maintenance-evidence-producer.ts";
import { MAINTENANCE_EVIDENCE_CONTRACTS, parseMaintenanceEvidence } from "../src/server/identity/m2-maintenance-evidence.ts";
import { sha256 } from "../src/server/storage/maintenance/canonical.ts";
import { FROZEN_P1_UNIVERSE_DIGEST } from "../src/server/identity/v25-takeover-migration.ts";
import durableCatalog from "../src/server/identity/internal/m2-durable-catalog.json" with { type: "json" };
import { buildP1SqliteColumnContract } from "../src/server/identity/m2-history-column-contracts.ts";
import { publishVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-publisher.ts";

async function guardOf(f: Awaited<ReturnType<typeof identityFixture>>) {
  const tables = (await f.db.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
    .map(row => row.name).filter(name => !STORAGE_CONTROL_TABLES.includes(name as typeof STORAGE_CONTROL_TABLES[number]));
  return sqliteGuardManifestForTables(tables, 1);
}

type KeyEntry = { table: string; primaryKey: string[];
  uniqueKeys: { columns: string[]; partial: boolean; deferrable: boolean }[];
  foreignKeys: { columns: string[]; targetTable: string; targetColumns: string[] }[]; indexes: unknown[] };
const keyMap = new Map((durableCatalog.keys as KeyEntry[]).map(k => [k.table, k]));
const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
function authoritativeDdl(table: string): string {
  const columns = buildP1SqliteColumnContract(table).value.columns;
  const key = keyMap.get(table)!;
  const defs = columns.map(c => {
    let d = `${q(c.name)} ${c.declaredType}`;
    if (c.collation === "BINARY") d += " COLLATE BINARY";
    if (c.defaultExpression !== null) d += ` DEFAULT ${c.defaultExpression}`;
    if (c.primaryKeyOrdinal === 0 && !c.nullable) d += " NOT NULL";
    return d;
  });
  const pk = key.primaryKey.length ? [`PRIMARY KEY (${key.primaryKey.map(q).join(",")})`] : [];
  const uqs = key.uniqueKeys.filter(u => !u.partial && !u.deferrable).map(u => `UNIQUE (${u.columns.map(q).join(",")})`);
  const fks = key.foreignKeys.map(f => `FOREIGN KEY (${f.columns.map(q).join(",")}) REFERENCES ${q(f.targetTable)} (${f.targetColumns.map(q).join(",")})`);
  return `CREATE TABLE ${q(table)} (\n  ${[...defs, ...pk, ...uqs, ...fks].join(",\n  ")}\n)`;
}

// 该用例验证锁内 trusted transaction 的编排与证据形状；真实 sealed 链在 T-EV5 的 Linux 用例中取证。
test("MEEP-r3-01: 锁内事务观察产出 evidence 并可读回（EV-AC02 编排）", async () => {
  const f = await identityFixture("sqlite");
  const temp = await mkdtemp(path.join(process.cwd(), "br-tev2-r3-"));
  try {
    const runtimes = createRuntimeRepository(f.db, { repos: f.repos });
    const project = await f.repos.projects.create({ name: "项目" });
    const group = await f.repos.groups.create({ projectId: project.id, name: "群" });
    const created = await runtimes.create({ name: "接管", backend: "claude-code",
      defaults: { workdir: f.dir, model: "m", tools: null, systemPrompt: "", permissionMode: "auto" },
      bindings: [{ projectId: project.id, groupId: group.id }] });
    const instance = String((await f.db.query<{ database_instance_id: string }>(
      "SELECT database_instance_id FROM storage_maintenance WHERE singleton = 1"))[0]!.database_instance_id);
    const source: SourceRef = { kind: "sqlite", databaseInstanceId: instance, identityDigest: "2".repeat(64) };
    const guard = await guardOf(f);

    const store = await ArtifactStore.create(path.join(temp, "control"), source);
    const planRef = await store.putJson("plan", { formatVersion: 1, kind: "plan", migrationId: "migration", source });
    const published = await publishVerifiedTargetSchemas(store as never, planRef, "3".repeat(64),
      [{ table: "config_snapshots", createSql: authoritativeDdl("config_snapshots") }]);
    const targetA = await store.resolveJsonRef("v25-takeover-target-schema", published[0]!.artifactDigest);
    const lock = { observe: async () => ({ state: { admission: "sealed", protocolVersion: 1,
      guardManifestDigest: guard }, source, sourceIdentity: { kind: "sqlite", sourcePath: f.dir } }) } as unknown as SourceLock;

    const result = await f.db.transaction(tx => prepareMaintenanceEvidence({
      tx, lock, db: f.db, store, source, plan: { migrationId: "migration", immutablePlan: planRef },
      targetSchemaRefs: [targetA], requestId: "request", planId: "plan", activationId: "activation",
    }));

    assert.equal(result.profiles.length, 1);
    assert.equal(result.profiles[0]!.legacyRuntimeId, created.runtime.id);
    assert.equal(result.bindings.length, 1);
    assert.equal(result.capture.artifactDigest, result.captureArtifactRef.digest);
    assert.notEqual(result.capture.artifactDigest, result.capture.sourceDigest);

    const expected: readonly [string, { artifactId: string; digest: string }][] = [
      [MAINTENANCE_EVIDENCE_CONTRACTS.physicalSource.kind, result.physicalSourceRef],
      [MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.kind, result.captureArtifactRef],
      [MAINTENANCE_EVIDENCE_CONTRACTS.upgradeDescriptor.kind, result.upgradeRef],
      [MAINTENANCE_EVIDENCE_CONTRACTS.guardTransition.kind, result.guardEvidenceRef],
      [MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.kind, result.controlObservationRef],
      [MAINTENANCE_EVIDENCE_CONTRACTS.profileBindingProjection.kind, result.profileBindingRef],
    ];
    for (const [kind, ref] of expected) {
      const artifact = await store.resolveJsonRef(kind as Parameters<typeof store.resolveJsonRef>[0], ref.digest);
      assert.equal(artifact.ref, ref.artifactId);
      const body = await store.readJson(artifact, kind as Parameters<typeof store.readJson>[1]);
      assert.doesNotThrow(() => parseMaintenanceEvidence(kind, body));
    }
    const capture = await store.readJson(
      await store.resolveJsonRef(MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.kind, result.captureArtifactRef.digest),
      MAINTENANCE_EVIDENCE_CONTRACTS.legacyCapture.kind) as { captureJson: string };
    assert.equal(capture.captureJson, result.capture.captureJson);
    assert.ok(capture.captureJson.includes("agent_runtimes"));
    const observation = await store.readJson(
      await store.resolveJsonRef(MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.kind, result.controlObservationRef.digest),
      MAINTENANCE_EVIDENCE_CONTRACTS.controlObservation.kind) as { state: { admission: string }; clients: unknown[] };
    assert.equal(observation.state.admission, "open");
    assert.ok(Array.isArray(observation.clients));
    assert.equal(result.expectedGuard.guardBeforeDigest, guard);
    assert.notEqual(result.expectedGuard.guardBeforeDigest, result.expectedGuard.guardAfterDigest);
  } finally {
    await rm(temp, { recursive: true, force: true });
    await f.close();
  }
});

test("MEEP-r3-02: 非 sealed 或 protocol 非 1 的源 fail-closed，不登记 evidence", async () => {
  const f = await identityFixture("sqlite");
  const temp = await mkdtemp(path.join(process.cwd(), "br-tev2-r3-open-"));
  try {
    const instance = String((await f.db.query<{ database_instance_id: string }>(
      "SELECT database_instance_id FROM storage_maintenance WHERE singleton = 1"))[0]!.database_instance_id);
    const source: SourceRef = { kind: "sqlite", databaseInstanceId: instance, identityDigest: "2".repeat(64) };
    const store = await ArtifactStore.create(path.join(temp, "control"), source);
    const planRef = await store.putJson("plan", { formatVersion: 1, kind: "plan", migrationId: "migration", source });
    const open = { observe: async () => ({ state: { admission: "open", protocolVersion: 1, guardManifestDigest: "0".repeat(64) },
      source, sourceIdentity: {} }) } as unknown as SourceLock;
    await assert.rejects(f.db.transaction(tx => prepareMaintenanceEvidence({
      tx, lock: open, db: f.db, store, source, plan: { migrationId: "migration", immutablePlan: planRef },
      targetSchemaRefs: [], requestId: "request", planId: "plan", activationId: "activation",
    })), /source_not_sealed/);
    const v2 = { observe: async () => ({ state: { admission: "sealed", protocolVersion: 2, guardManifestDigest: "0".repeat(64) },
      source, sourceIdentity: {} }) } as unknown as SourceLock;
    await assert.rejects(f.db.transaction(tx => prepareMaintenanceEvidence({
      tx, lock: v2, db: f.db, store, source, plan: { migrationId: "migration", immutablePlan: planRef },
      targetSchemaRefs: [], requestId: "request", planId: "plan", activationId: "activation",
    })), /source_protocol_not_legacy/);
    const sealed = { observe: async () => ({ state: { admission: "sealed", protocolVersion: 1, guardManifestDigest: "0".repeat(64) },
      source, sourceIdentity: {} }) } as unknown as SourceLock;
    await assert.rejects(f.db.transaction(tx => prepareMaintenanceEvidence({
      tx, lock: sealed, db: f.db, store, source, plan: { migrationId: "migration", immutablePlan: planRef },
      targetSchemaRefs: [], requestId: "request", planId: "plan", activationId: "activation",
    })), /target_schema_missing/);
  } finally {
    await rm(temp, { recursive: true, force: true });
    await f.close();
  }
});
