import assert from "node:assert/strict";
import test from "node:test";
import { buildV25TakeoverArtifact, buildV25TakeoverContract, buildV25TakeoverOperations,
  FROZEN_P1_UNIVERSE_DIGEST } from "../src/server/identity/v25-takeover-migration.ts";
import type { P1MigrationPlan } from "../src/server/identity/m2-p1-migration-plan.ts";

const h = "a".repeat(64);
const ref = (id: string) => ({ ref: `m2/${id}`, sha256: h, bytes: "123" });
const source = { kind: "sqlite" as const, databaseInstanceId: "d".repeat(32), identityDigest: h };
const base = {
  contract: "m2-v25-takeover-migration/r1" as const, backend: "sqlite" as const, source,
  baseVersion: 25 as const, targetUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST,
  beforeCatalogDigest: h, afterCatalogDigest: h, guardBeforeDigest: h, guardAfterDigest: h,
  operations: [{ kind: "add-column" as const, table: "t", name: "c", declaredType: "TEXT" }],
};

test("V25M-01: 合同只接受冻结基准与合法摘要，拒绝重复操作", () => {
  const built = buildV25TakeoverContract(base);
  assert.match(built.digest, /^[a-f0-9]{64}$/);
  assert.equal(buildV25TakeoverContract(base).digest, built.digest);
  assert.throws(() => buildV25TakeoverContract({ ...base, targetUniverseDigest: "b".repeat(64) as unknown as typeof FROZEN_P1_UNIVERSE_DIGEST }));
  assert.throws(() => buildV25TakeoverContract({ ...base, operations: [...base.operations, ...base.operations] }));
  assert.throws(() => buildV25TakeoverArtifact({ ...base, beforeCatalogDigest: "bad" }));
});

test("V25M-02: 额外列/表必须有归档，缺表必须有冻结 schema 引用", () => {
  const plan: P1MigrationPlan = { applicable: false,
    operations: [{ kind: "add-column", table: "t", name: "c", declaredType: "TEXT" }],
    blockers: [
      { kind: "extra-column", table: "t", name: "old" },
      { kind: "extra-table", table: "extra" },
      { kind: "missing-table", table: "missing" },
    ] };
  const actual = [{ table: "t", columns: [{ name: "old", declaredType: "TEXT" }] }];
  const archives = new Map([["archive-column:t:old", ref("old")], ["archive-table:extra", ref("extra")]]);
  const schemas = new Map<string, { ref: string; sha256: string; bytes: string }>([["missing", ref("schema")]]);
  const ops = buildV25TakeoverOperations(plan, actual, archives, schemas);
  assert.deepEqual(ops.map(op => op.kind), ["add-column", "archive-column", "archive-table", "create-table"]);
  assert.throws(() => buildV25TakeoverOperations(plan, actual, new Map(), schemas));
  assert.throws(() => buildV25TakeoverOperations(plan, actual, archives, new Map()));
  assert.throws(() => buildV25TakeoverOperations({ ...plan, blockers: [{ kind: "order-mismatch", table: "t" }] }, actual, archives, schemas));
});

import { buildV25KeyOnlyPayload, decodeV25KeyOnlyPayload } from "../src/server/identity/v25-takeover-key-only-r2.ts";
import { buildV25CreateIndexDdl } from "../src/server/identity/v25-create-index-ddl.ts";
import { canonicalJson, sha256 } from "../src/server/storage/maintenance/canonical.ts";

const r2Key = (columns = ["id", "group_binding_id"]) => ({
  kind: "create-index", table: "agent_runtime_bindings", columns,
  ddlDigest: buildV25CreateIndexDdl({ table: "agent_runtime_bindings", columns }).sqlDigest,
  columnDeclarationDigest: "b".repeat(64), observedKeysDigest: "c".repeat(64),
  keyColumns: columns.map((name) => ({
    name, cid: { id: 0, group_binding_id: 14, runtime_id: 1, attachment_state: 15 }[name],
    declaredType: "TEXT", declaredCollation: "BINARY",
  })),
});
const r2 = {
  contract: "m2-v25-takeover-migration/r2", mode: "key-only", backend: "sqlite", source,
  baseVersion: 25, targetUniverseDigest: FROZEN_P1_UNIVERSE_DIGEST,
  beforeCatalogDigest: h, afterCatalogDigest: h, guardBeforeDigest: h, guardAfterDigest: h,
  planDigest: "d".repeat(64), predecessorDigest: "e".repeat(64), operations: [r2Key()],
};
const binding = (digest: string, bytes = Buffer.byteLength(canonicalJson(r2))) => ({
  outerFormatVersion: 4, bodyFormatVersion: 2, encoding: "canonical-payload/r2",
  eventKind: "v25_takeover_completed", phase: "v25_takeover_completed",
  kind: "v25-takeover-migration", contractDigest: digest,
  artifactRef: { ref: `snapshots/${digest}/v25-takeover-migration.json`, sha256: digest, bytes: String(bytes) },
  source: r2.source, planDigest: r2.planDigest, predecessorDigest: r2.predecessorDigest,
  beforeCatalogDigest: r2.beforeCatalogDigest, afterCatalogDigest: r2.afterCatalogDigest,
  guardBeforeDigest: r2.guardBeforeDigest, guardAfterDigest: r2.guardAfterDigest,
});
const r2Build = (value: unknown = r2) => buildV25KeyOnlyPayload(value);

test("EV7-R2-01 canonical payload bytes bind the existing ObjectKind by real SHA, with distinct journal encoding", () => {
  const built = r2Build();
  const reordered = Object.fromEntries(Object.entries(r2).reverse());
  assert.equal(built.sha256, sha256(built.bytes));
  assert.equal(Buffer.from(built.bytes).toString("utf8"), canonicalJson(r2));
  assert.equal(r2Build(reordered).sha256, built.sha256);
  assert.deepEqual(decodeV25KeyOnlyPayload(built.bytes, binding(built.sha256)), built.value);
  assert(Object.isFrozen(built.value.operations[0]!.keyColumns));
});
test("EV7-R2-02 independent r1 bytes, envelope digest and historical payload digest remain unchanged", () => {
  const legacy = buildV25TakeoverArtifact(base);
  assert.equal(legacy.digest, "ba03b25dbfce5d0356fececf74d3cf4eedc3ffa68b2d49c891a14ba0b25609ac");
  assert.equal(legacy.contractDigest, "b16261a87addb6cf4d42cdddb2c64e2c79e390503da4aa047b6dcc41f1ea720a");
  const bytes = Buffer.from(canonicalJson(legacy.envelope));
  assert.throws(() => decodeV25KeyOnlyPayload(bytes, binding(sha256(bytes), bytes.byteLength)));
  assert.throws(() => r2Build(base));
});
test("EV7-R2-03 nonempty frozen key-only operations require exact ordered column evidence and deterministic digest", () => {
  const valid = r2Build({ ...r2, operations: [r2Key(), r2Key(["id", "group_binding_id", "runtime_id"])] });
  assert.equal(valid.value.operations.length, 2);
  const bad = [
    { ...r2, operations: [] },
    { ...r2, operations: [r2Key(["group_binding_id", "id"])] },
    { ...r2, operations: [r2Key(["id", "id"])] },
    { ...r2, operations: [r2Key(["runtime_id", "project_id", "group_id"])] },
    { ...r2, operations: [r2Key(), r2Key()] },
    { ...r2, operations: [r2Key(["id", "group_binding_id", "runtime_id"]), r2Key()] },
    { ...r2, operations: [{ ...r2Key(), sql: "CREATE INDEX caller_supplied" }] },
    { ...r2, operations: [{ ...r2Key(), ddlDigest: h }] },
    { ...r2, operations: [{ ...r2Key(), columnDeclarationDigest: undefined }] },
    { ...r2, operations: [{ ...r2Key(), observedKeysDigest: undefined }] },
    { ...r2, operations: [{ ...r2Key(), keyColumns: [] }] },
    { ...r2, operations: [{ ...r2Key(), keyColumns: r2Key().keyColumns.reverse() }] },
    { ...r2, operations: [{ ...r2Key(), keyColumns: [{ ...r2Key().keyColumns[0], cid: 1 }, r2Key().keyColumns[1]] }] },
    { ...r2, operations: [{ ...r2Key(), keyColumns: [{ ...r2Key().keyColumns[0], declaredType: "INTEGER" }, r2Key().keyColumns[1]] }] },
    { ...r2, operations: [{ ...r2Key(), keyColumns: [{ ...r2Key().keyColumns[0], declaredCollation: "NOCASE" }, r2Key().keyColumns[1]] }] },
    { ...r2, operations: [{ ...r2Key(), keyColumns: [{ ...r2Key().keyColumns[0], declaredCollation: undefined }, r2Key().keyColumns[1]] }] },
    { ...r2, source: { ...source, databaseInstanceId: "d\ud800" } },
    { ...r2, backend: "postgres" }, { ...r2, source: { ...source, kind: "postgres" } },
  ];
  for (const value of bad) assert.throws(() => r2Build(value));
});
test("EV7-R2-04 rejects wrong route, digest, source, plan, predecessor, catalog, guard and absent bytes", () => {
  const built = r2Build();
  for (const patch of [
    { outerFormatVersion: 2 }, { bodyFormatVersion: 1 }, { encoding: "envelope/r1" }, { encoding: undefined },
    { eventKind: "s2_profile_committed" }, { phase: "s2_profile_committed" },
    { kind: "v25-takeover-completion-proof" }, { contractDigest: h },
    { artifactRef: undefined },
    { artifactRef: {...binding(built.sha256).artifactRef, sha256: h} },
    { artifactRef: {...binding(built.sha256).artifactRef, bytes: "1"} },
    { artifactRef: {...binding(built.sha256).artifactRef, ref: `snapshots/${built.sha256}/v25-takeover-completion-proof.json`} },
    { source: { ...source, identityDigest: "b".repeat(64) } }, { source: undefined },
    { planDigest: h }, { predecessorDigest: h }, { beforeCatalogDigest: "b".repeat(64) },
    { afterCatalogDigest: "b".repeat(64) }, { guardBeforeDigest: "b".repeat(64) }, { guardAfterDigest: "b".repeat(64) },
  ]) assert.throws(() => decodeV25KeyOnlyPayload(built.bytes, { ...binding(built.sha256), ...patch }));
  assert.throws(() => decodeV25KeyOnlyPayload(new Uint8Array(), binding(built.sha256)));
});
test("EV7-R2-05 decoder rejects noncanonical bytes even with their exact digest, including BOM, duplicate keys and bad UTF-8", () => {
  const built = r2Build();
  const text = Buffer.from(built.bytes).toString("utf8");
  for (const bytes of [
    Buffer.from(" " + text), Buffer.from(text + "\n"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
    Buffer.from(text.replace('"backend":"sqlite"', '"backend":"sqlite","backend":"sqlite"')),
    Buffer.concat([Buffer.from(text), Buffer.from([0xff])]),
  ]) assert.throws(() => decodeV25KeyOnlyPayload(bytes, binding(sha256(bytes), bytes.byteLength)));
});
test("EV7-R2-06 builder rejects accessor/proxy/holey evidence without invoking it", () => {
  let reads = 0;
  const accessor = { ...r2, get operations() { reads++; return r2.operations; } };
  assert.throws(() => r2Build(accessor));
  assert.equal(reads, 0);
  const proxy = new Proxy(r2, { get() { reads++; throw Error("forbidden"); } });
  assert.throws(() => r2Build(proxy));
  assert.equal(reads, 0);
  const holey: unknown[] = new Array(1);
  assert.throws(() => r2Build({ ...r2, operations: holey }));
});

test("EV7-R2-07 byte reader rejects oversized or deceptive typed arrays before allocation and never reads caller accessors", () => {
  const built = r2Build();
  let reads = 0;
  const oversized = new Uint8Array(1024 * 1024 + 1);
  Object.defineProperty(oversized, "length", { get() { reads++; return 1; } });
  Object.defineProperty(oversized, "byteLength", { get() { reads++; return 1; } });
  assert.throws(() => decodeV25KeyOnlyPayload(oversized, binding(built.sha256)));
  assert.equal(reads, 0);
  const shadowed = new Uint8Array(built.bytes);
  Object.defineProperty(shadowed, "length", { get() { reads++; return built.bytes.length; } });
  assert.throws(() => decodeV25KeyOnlyPayload(shadowed, binding(built.sha256)));
  class HostileBytes extends Uint8Array { override get byteLength() { reads++; return super.byteLength; } }
  assert.throws(() => decodeV25KeyOnlyPayload(new HostileBytes(built.bytes), binding(built.sha256)));
  const proxy = new Proxy(new Uint8Array(built.bytes), { get() { reads++; throw Error("forbidden"); } });
  assert.throws(() => decodeV25KeyOnlyPayload(proxy, binding(built.sha256)));
  const shared = new Uint8Array(new SharedArrayBuffer(built.bytes.length));
  shared.set(built.bytes);
  assert.throws(() => decodeV25KeyOnlyPayload(shared, binding(built.sha256)));
  assert.equal(reads, 0);
  assert.deepEqual(decodeV25KeyOnlyPayload(new Uint8Array(built.bytes), binding(built.sha256)), built.value);
  assert.deepEqual(decodeV25KeyOnlyPayload(built.bytes, binding(built.sha256)), built.value);
});

import { classifyV25KeyOnlyObservation } from "../src/server/identity/v25-key-only-classifier.ts";
import { buildAllP1SqliteColumnContracts } from "../src/server/identity/m2-history-column-contracts.ts";
import { FROZEN_KEY_ENTRIES } from "../src/server/identity/v25-key-views.ts";

/** Pure synthetic complete observations, NOT authentic SQLite collector data. */
function keyOnlyObservation() {
  return { contract: "m2-v25-key-observation/r1", complete: true,
    tables: buildAllP1SqliteColumnContracts().map(({ table, value }) => ({
      table,
      columns: value.columns.map(col => ({ cid: col.ordinal - 1, name: col.name, declaredType: col.declaredType,
        declaredCollation: col.collation ?? "BINARY", hidden: col.hidden })),
      indexes: (FROZEN_KEY_ENTRIES.find(entry => entry.table === table)?.uniqueKeys ?? [])
        .filter(key => !key.partial && !key.deferrable).map((key, seq) => ({
          seq, name: key.name, unique: 1, partial: 0, origin: "u",
          items: [...key.columns.map((name, seqno) => ({
            seqno, cid: value.columns.find(col => col.name === name)!.ordinal - 1,
            key: 1, name: name as string | null, coll: "BINARY" as string | null, desc: 0,
          })), { seqno: key.columns.length, cid: -1, key: 0, name: null, coll: "BINARY", desc: 0 }],
        })),
    })),
  };
}
const classifyKeys = (observation: unknown) => classifyV25KeyOnlyObservation(canonicalJson(observation));
const bindingTable = (observation: ReturnType<typeof keyOnlyObservation>) =>
  observation.tables.find(table => table.table === "agent_runtime_bindings")!;
const removeKey = (table: ReturnType<typeof bindingTable>, name: string) => {
  table.indexes = table.indexes.filter(index => index.name !== name).map((index, seq) => ({ ...index, seq }));
};

test("EV7-ENTRY-01 full explicit frozen declarations and 25 ordered parents are required for equivalent-observation", () => {
  const observation = keyOnlyObservation();
  assert.equal(observation.tables.flatMap(table => table.indexes).length, 25);
  const result = classifyKeys(observation);
  assert.equal(result.kind, "equivalent-observation");
  const missing = keyOnlyObservation();
  removeKey(bindingTable(missing), "m2_e01_uq_stable");
  removeKey(bindingTable(missing), "m2_e01_uq_attachment");
  const classified = classifyKeys(missing);
  assert.equal(classified.kind, "key-only-observation");
  if (classified.kind !== "key-only-observation") throw new Error("classification missing");
  assert.deepEqual(classified.operations.map(op => [op.table, op.columns]), [
    ["agent_runtime_bindings", ["id", "group_binding_id"]],
    ["agent_runtime_bindings", ["id", "group_binding_id", "attachment_state"]],
  ]);
  assert.equal(classified.operations[0]!.ddlDigest,
    buildV25CreateIndexDdl({ table: "agent_runtime_bindings", columns: ["id", "group_binding_id"] }).sqlDigest);
  assert.deepEqual(classified.operations[0]!.keyColumns, [
    { name: "id", cid: 0, declaredType: "TEXT", declaredCollation: "BINARY" },
    { name: "group_binding_id", cid: 14, declaredType: "TEXT", declaredCollation: "BINARY" },
  ]);
  assert.equal(r2Build({ ...r2, operations: classified.operations }).value.operations.length, 2);
  assert(Object.isFrozen(classified.operations[0]!.keyColumns));
});

test("EV7-ENTRY-02 wrong declaration, order, related partial/nonunique/reverse/expression indexes never imply missing or equivalent", () => {
  const mutations: ((o: ReturnType<typeof keyOnlyObservation>) => void)[] = [
    o => { bindingTable(o).columns[0]!.declaredType = "INTEGER"; },
    o => { bindingTable(o).columns[0]!.declaredCollation = "NOCASE"; },
    o => { bindingTable(o).columns[0]!.cid = 7; },
    o => { bindingTable(o).columns[0]!.hidden = 1; },
    o => { bindingTable(o).indexes[0]!.unique = 0; },
    o => { bindingTable(o).indexes[0]!.partial = 1; },
    o => { bindingTable(o).indexes[0]!.origin = "pk"; },
    o => { bindingTable(o).indexes[0]!.items[0]!.coll = "NOCASE"; },
    o => { bindingTable(o).indexes[0]!.items[0]!.desc = 1; },
    o => { bindingTable(o).indexes[0]!.items[0]!.cid = 99; },
    o => { bindingTable(o).indexes[0]!.items[0]!.key = 0; },
    o => { const k = bindingTable(o).indexes[0]!; [k.items[0], k.items[1]] = [k.items[1]!, k.items[0]!]; k.items.forEach((row, i) => { row.seqno = i; }); },
    o => { const row = bindingTable(o).indexes[0]!.items[0]!; row.cid = -2; row.name = null; },
    o => { bindingTable(o).indexes[0]!.items[1]!.seqno = 0; },
    o => { const k = bindingTable(o).indexes[0]!; k.items[1] = { ...k.items[0]!, seqno: 1 }; },
    o => { const table = bindingTable(o); removeKey(table, "m2_e01_uq_stable");
      table.indexes[0]!.name = buildV25CreateIndexDdl({ table: table.table, columns: ["id", "group_binding_id"] }).body.name; },
    o => { bindingTable(o).indexes[0]!.items.pop(); },
    o => { bindingTable(o).indexes[0]!.items[0]!.coll = null; },
  ];
  for (const mutate of mutations) {
    const o = keyOnlyObservation(); mutate(o);
    assert.equal(classifyKeys(o).kind, "blocked");
  }
});

test("EV7-ENTRY-03 incomplete or malformed observation fails closed; structural drift is never a key-only result", () => {
  const base = keyOnlyObservation();
  for (const bad of [
    { ...base, complete: false }, { ...base, targetSchemaArtifacts: [{ table: "agent_runtime_bindings" }] },
    { ...base, tables: [...base.tables, base.tables[0]] },
    { ...base, tables: base.tables.map(table => table.table === "agent_runtime_bindings"
      ? { ...table, indexes: undefined } : table) },
  ]) {
    const json = JSON.stringify(bad);
    const canonical = JSON.parse(json);
    assert.equal(classifyV25KeyOnlyObservation(canonicalJson(canonical)).kind, "blocked");
  }
  const missingTable = keyOnlyObservation(); missingTable.tables.pop();
  assert.equal(classifyKeys(missingTable).kind, "outside-key-only");
  const missingColumn = keyOnlyObservation(); bindingTable(missingColumn).columns.pop();
  assert.equal(classifyKeys(missingColumn).kind, "outside-key-only");
  assert.equal(classifyV25KeyOnlyObservation(" ".repeat(1024 * 1024 + 1)).kind, "blocked");
  assert.equal(classifyV25KeyOnlyObservation('{"complete":true,"complete":true}').kind, "blocked");
});

test("EV7-ENTRY-04 globally impossible table/index names fail closed", () => {
  for (const name of ["agent_runtime_bindings", "AGENT_RUNTIME_BINDINGS"]) {
    const o = keyOnlyObservation();
    bindingTable(o).indexes[0]!.name = name;
    assert.equal(classifyKeys(o).kind, "blocked");
  }
});

test("EV7-ENTRY-05 impossible origin flags fail closed even for unrelated index rows", () => {
  for (const origin of ["u", "pk"]) {
    for (const [unique, partial] of [[0, 0], [1, 1], [0, 1]]) {
      const o = keyOnlyObservation(), view = bindingTable(o);
      const id = view.columns[0]!;
      view.indexes.push({ seq: view.indexes.length, name: "unrelated_index", origin, unique: unique!, partial: partial!,
        items: [{ seqno: 0, cid: id.cid, name: id.name, coll: "BINARY", key: 1, desc: 0 },
          { seqno: 1, cid: -1, name: null, coll: "BINARY", key: 0, desc: 0 }] });
      assert.equal(classifyKeys(o).kind, "blocked");
    }
  }
  const valid = keyOnlyObservation(), view = bindingTable(valid);
  view.indexes.push({ seq: view.indexes.length, name: "unrelated_index", origin: "c", unique: 0, partial: 0,
    items: [{ seqno: 0, cid: 0, name: "id", coll: "BINARY", key: 1, desc: 0 },
      { seqno: 1, cid: -1, name: null, coll: "BINARY", key: 0, desc: 0 }] });
  assert.equal(classifyKeys(valid).kind, "equivalent-observation");
});
