import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { identityFixture } from "./helpers/identity-fixture.ts";
import { createRuntimeRepository } from "../src/server/runtime/repository.ts";
import { ArtifactStore } from "../src/server/storage/maintenance/objects.ts";
import { STORAGE_CONTROL_TABLES, sqliteGuardManifestForTables } from "../src/server/storage/schema-guards.ts";
import type { SourceLock, SourceRef } from "../src/server/storage/maintenance/types.ts";
import { buildMaintenanceTargetRows, buildMaintenanceAllowedDelta, prepareTakeoverPlan } from "../src/server/identity/maintenance-takeover-plan.ts";
import { buildCommitAInputFromTakeoverPlan } from "../src/server/identity/takeover-plan-artifact.ts";
import { MAINTENANCE_EVIDENCE_CONTRACTS } from "../src/server/identity/m2-maintenance-evidence.ts";
import { canonicalJson, digestJson } from "../src/server/storage/maintenance/canonical.ts";
import durableCatalog from "../src/server/identity/internal/m2-durable-catalog.json" with { type: "json" };
import { buildP1SqliteColumnContract } from "../src/server/identity/m2-history-column-contracts.ts";
import { publishVerifiedTargetSchemas } from "../src/server/identity/v25-target-schema-publisher.ts";

const source = { kind: "sqlite" as const, databaseInstanceId: "1".repeat(32), identityDigest: "2".repeat(64) };
const profiles = [{ agentId: "agent-1", legacyRuntimeId: "runtime-1",
  content: { preferredHost: "claude-code", model: "m", instructions: "", defaultRoleRef: null,
    skillSelection: [], toolSelection: [], memorySelection: [], maxConcurrentInstances: 1,
    legacyCompatibility: { tools: null, permissionMode: "auto" } } }];
const bindings = [{ bindingId: "binding-1", agentId: "agent-1", projectId: "project-1", groupId: "group-1",
  memberId: "member-1", originalLegacyBindingId: "binding-1",
  content: { roleRef: null, profileOverrides: {}, currentAdvanced: { state: "none" } } }];
const evidenceRef = (id: string, n: number) => ({ artifactId: id, digest: String(n).padStart(64, "0") });
const capture = { captureId: "capture-1", sourceDigest: "3".repeat(64), artifactDigest: "4".repeat(64), captureJson: "{}" };

test("MTP-01: targetRows 覆盖 commit A 实际写入表与业务列（DR-15）", () => {
  const built = buildMaintenanceTargetRows({ source, physicalSourceRef: evidenceRef("physical", 2), seedRef: evidenceRef("capture", 4), captureRef: evidenceRef("capture", 4),
    capture, snapshotReceiptRef: evidenceRef("receipt", 5), profiles, bindings });
  const rows = built.body.rows as { contract: string; source: unknown; newTables: { table: string; columns: string[]; rows: Record<string, unknown>[]; count: string }[]; auditAdditions: { count: string } };
  assert.equal(rows.contract, "m2-maintenance-transformed-business-rows/r1");
  assert.deepEqual(rows.source, source);
  const byTable = new Map(rows.newTables.map(item => [item.table, item]));
  assert.equal(byTable.get("agent_profiles")!.rows[0]!["agent_id"], "agent-1");
  const version = byTable.get("agent_profile_versions")!.rows[0]!;
  assert.equal(version["content_json"], canonicalJson(profiles[0]!.content));
  assert.equal(version["content_digest"], digestJson(profiles[0]!.content));
  assert.ok(byTable.get("group_bindings")!.columns.includes("current_attachment_state"));
  assert.equal(byTable.get("group_binding_config_versions")!.rows[0]!["advanced_state"], "none");
  assert.equal(byTable.has("config_compat_revisions"), false);
  assert.equal(byTable.get("legacy_config_captures")!.rows[0]!["artifact_digest"], capture.artifactDigest);
  assert.equal(built.body.targetRowsDigest, digestJson(built.rows));
});

test("MTP-02: allowedDelta 使用 artifact 引用而非 capture digest 冒充历史选择（DR-14）", () => {
  const body = buildMaintenanceAllowedDelta({ source, planId: "plan", seedRef: evidenceRef("seed", 3),
    beforeRef: evidenceRef("capture", 4), afterRef: evidenceRef("target", 5), sourceToTargetRef: evidenceRef("projection", 6),
    controlBeforeRef: evidenceRef("control", 7), targetRowsDigest: "8".repeat(64), upgradeRef: evidenceRef("upgrade", 9),
    schemaBeforeDigest: "a".repeat(64), schemaAfterDigest: "b".repeat(64), coordinatorClientId: "client-1" });
  assert.equal(body.contract, MAINTENANCE_EVIDENCE_CONTRACTS.allowedDelta.contract);
  assert.equal(body.beforeDigest, body.beforeRef.digest);
  assert.deepEqual(body.controlRule, { kind: "m2-a-exact-control-transition/r1", before: evidenceRef("control", 7),
    coordinatorClientId: "client-1", terminal: null, anchor: "SELF_J_A" });
});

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

test("MTP-03: prepareTakeoverPlan 自行装配 receiptBody 并登记 plan（DR-13）", async () => {
  const f = await identityFixture("sqlite");
  const temp = await mkdtemp(path.join(process.cwd(), "br-tev3-"));
  try {
    const runtimes = createRuntimeRepository(f.db, { repos: f.repos });
    const project = await f.repos.projects.create({ name: "项目" });
    const group = await f.repos.groups.create({ projectId: project.id, name: "群" });
    await runtimes.create({ name: "接管", backend: "claude-code",
      defaults: { workdir: f.dir, model: "m", tools: null, systemPrompt: "", permissionMode: "auto" },
      bindings: [{ projectId: project.id, groupId: group.id }] });
    const instance = String((await f.db.query<{ database_instance_id: string }>(
      "SELECT database_instance_id FROM storage_maintenance WHERE singleton = 1"))[0]!.database_instance_id);
    const fixtureSource: SourceRef = { kind: "sqlite", databaseInstanceId: instance, identityDigest: "2".repeat(64) };
    const tables = (await f.db.query<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
      .map(row => row.name).filter(name => !STORAGE_CONTROL_TABLES.includes(name as typeof STORAGE_CONTROL_TABLES[number]));
    const guard = sqliteGuardManifestForTables(tables, 1);

    const store = await ArtifactStore.create(path.join(temp, "control"), fixtureSource);
    const planRef = await store.putJson("plan", { formatVersion: 1, kind: "plan", migrationId: "migration", source: fixtureSource });
    const published = await publishVerifiedTargetSchemas(store as never, planRef, "3".repeat(64),
      [{ table: "config_snapshots", createSql: authoritativeDdl("config_snapshots") }]);
    const target = await store.resolveJsonRef("v25-takeover-target-schema", published[0]!.artifactDigest);
    const receipt = await store.putJson("receipt", { requestId: "request", planId: "plan" });
    const journal = await store.putJson("journal", { migrationId: "migration", sequence: 1 });
    await f.db.exec("UPDATE storage_maintenance SET journal_record_ref = ?, journal_digest = ?, journal_sequence = ?",
      [journal.ref, journal.sha256, 1]);
    const clientRow = { client_id: ["text", Buffer.from("client-1").toString("hex")],
      entrypoint: ["text", Buffer.from("maintenance-controller").toString("hex")] };
    const lock = { observe: async () => ({ state: { admission: "sealed", protocolVersion: 1, guardManifestDigest: guard },
        source: fixtureSource, sourceIdentity: { kind: "sqlite", sourcePath: f.dir } }),
      observeSourceClients: async () => ({ source: fixtureSource, rows: [clientRow] }) } as unknown as SourceLock;

    const result = await f.db.transaction(tx => prepareTakeoverPlan({
      tx, lock, db: f.db, store, source: fixtureSource, plan: { migrationId: "migration", immutablePlan: planRef },
      targetSchemaRefs: [target], requestId: "request", planId: "plan", activationId: "activation",
      snapshotReceiptRef: { artifactId: receipt.ref, digest: receipt.sha256 }, s4PlanDigest: planRef.sha256,
    }));
    const body = await store.readJson(result.plan, "m2-takeover-plan") as Record<string, unknown>;
    const input = buildCommitAInputFromTakeoverPlan(body);
    assert.equal(input.activationId, "activation");
    assert.equal(input.profiles.length, 1);
    assert.equal(input.capture.artifactDigest, result.evidence.captureArtifactRef.digest);
    const receiptBody = input.receiptBody as Record<string, unknown>;
    assert.deepEqual(receiptBody["allowedDeltaManifest"], { artifactId: result.allowedDelta.ref, digest: result.allowedDelta.sha256 });
    assert.deepEqual(receiptBody["sourceToTargetManifest"], result.evidence.profileBindingRef);
    assert.equal(receiptBody["targetRowsDigest"], digestJson((await store.readJson(result.targetRows, "m2-maintenance-target-rows") as { rows: unknown }).rows));
    assert.notEqual((body as { planDigest: string }).planDigest, result.plan.sha256);
  } finally {
    await rm(temp, { recursive: true, force: true });
    await f.close();
  }
});

test("MTP-04: s4 不一致、无效 target schema、缺 journal anchor 均 fail-closed（DR-19）", async () => {
  const f = await identityFixture("sqlite");
  const temp = await mkdtemp(path.join(process.cwd(), "br-tev3-neg-"));
  try {
    const instance = String((await f.db.query<{ database_instance_id: string }>(
      "SELECT database_instance_id FROM storage_maintenance WHERE singleton = 1"))[0]!.database_instance_id);
    const fixtureSource: SourceRef = { kind: "sqlite", databaseInstanceId: instance, identityDigest: "2".repeat(64) };
    const tables = (await f.db.query<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"))
      .map(row => row.name).filter(name => !STORAGE_CONTROL_TABLES.includes(name as typeof STORAGE_CONTROL_TABLES[number]));
    const guard = sqliteGuardManifestForTables(tables, 1);
    const store = await ArtifactStore.create(path.join(temp, "control"), fixtureSource);
    const planRef = await store.putJson("plan", { formatVersion: 1, kind: "plan", migrationId: "migration", source: fixtureSource });
    const target = await store.putJson("v25-takeover-target-schema", {
      contract: "m2-v25-takeover-target-schema/r1", backend: "sqlite", table: "x",
      createSql: "CREATE TABLE x (id TEXT);", createSqlSha256: "a".repeat(64),
      frozenUniverseDigest: "b".repeat(64), frozenColumnContractDigest: "c".repeat(64),
      frozenKeyContractDigest: "d".repeat(64), observedCatalogDigest: "e".repeat(64),
      source: planRef, sourceCatalogDigest: "f".repeat(64) });
    const lock = { observe: async () => ({ state: { admission: "sealed", protocolVersion: 1, guardManifestDigest: guard },
        source: fixtureSource, sourceIdentity: {} }),
      observeSourceClients: async () => ({ source: fixtureSource, rows: [] }) } as unknown as SourceLock;
    const base = { lock, db: f.db, store, source: fixtureSource,
      plan: { migrationId: "migration", immutablePlan: planRef }, targetSchemaRefs: [target],
      requestId: "request", planId: "plan", activationId: "activation",
      snapshotReceiptRef: { artifactId: "snapshot", digest: "1".repeat(64) } };
    await assert.rejects(f.db.transaction(tx => prepareTakeoverPlan({ ...base, tx, s4PlanDigest: "a".repeat(64) })),
      /s4_plan_digest_mismatch/);
    await assert.rejects(f.db.transaction(tx => prepareTakeoverPlan({ ...base, tx, s4PlanDigest: planRef.sha256 })),
      /target_schema_invalid/);
    const validPublished = await publishVerifiedTargetSchemas(store as never, planRef, "3".repeat(64),
      [{ table: "config_snapshots", createSql: authoritativeDdl("config_snapshots") }]);
    const validTarget = await store.resolveJsonRef("v25-takeover-target-schema", validPublished[0]!.artifactDigest);
    await assert.rejects(f.db.transaction(tx => prepareTakeoverPlan({ ...base, tx,
      targetSchemaRefs: [validTarget], s4PlanDigest: planRef.sha256 })), /journal_anchor_missing/);
  } finally {
    await rm(temp, { recursive: true, force: true });
    await f.close();
  }
});
