import { z } from "zod";
import { canonicalJson, digestJson, sha256 } from "../storage/maintenance/canonical.ts";
import { buildAllP1SqliteColumnContracts } from "./m2-history-column-contracts.ts";
import { FROZEN_KEY_ENTRIES } from "./v25-key-views.ts";
import { buildV25CreateIndexDdl } from "./v25-create-index-ddl.ts";

const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,255}$/);
const bit = z.union([z.literal(0), z.literal(1)]);
const position = z.number().int().min(0).max(4096);
const column = z.object({
  cid: position, name: identifier, declaredType: z.string().max(128),
  declaredCollation: identifier, hidden: z.number().int().min(0).max(3),
}).strict();
const indexItem = z.object({
  seqno: position, cid: z.number().int().min(-2).max(4096),
  name: identifier.nullable(), key: bit, coll: identifier, desc: bit,
}).strict();
const index = z.object({
  seq: position, name: identifier, unique: bit, partial: bit,
  origin: z.enum(["u", "c", "pk"]), items: z.array(indexItem).min(2).max(4096),
}).strict();
const table = z.object({ table: identifier, columns: z.array(column).min(1).max(4096),
  indexes: z.array(index).max(4096) }).strict();
const observation = z.object({ contract: z.literal("m2-v25-key-observation/r1"),
  complete: z.literal(true), tables: z.array(table).min(1).max(256) }).strict();
type Table = z.infer<typeof table>;
type Index = z.infer<typeof index>;
type Operation = {
  readonly kind: "create-index"; readonly table: string; readonly columns: readonly string[];
  readonly ddlDigest: string; readonly columnDeclarationDigest: string; readonly observedKeysDigest: string;
  readonly keyColumns: readonly { readonly name: string; readonly cid: number; readonly declaredType: string;
    readonly declaredCollation: "BINARY" }[];
};

type Classification =
  | { readonly kind: "blocked"; readonly reason: "invalid-observation" | "column-declaration" | "index-observation" | "related-key"; readonly table?: string }
  | { readonly kind: "outside-key-only"; readonly reason: "structural-drift" }
  | { readonly kind: "equivalent-observation"; readonly observationDigest: string }
  | { readonly kind: "key-only-observation"; readonly observationDigest: string; readonly operations: readonly Operation[] };

function blocked(reason: Extract<Classification, { kind: "blocked" }>["reason"], table?: string): Classification {
  return Object.freeze(table === undefined ? { kind: "blocked", reason } : { kind: "blocked", reason, table });
}
const outside = Object.freeze({ kind: "outside-key-only", reason: "structural-drift" } as const);
function same(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, i) => name === right[i]);
}
function unique<T>(items: readonly T[]): boolean { return new Set(items).size === items.length; }

function checkIndexRows(view: Table, idx: Index): boolean {
  // Constraint/PK-origin indexes are necessarily unique and unconditional.
  // Validate even unrelated index_list rows, rather than only matching keys.
  if ((idx.origin === "u" || idx.origin === "pk") && (idx.unique !== 1 || idx.partial !== 0)) return false;
  // Frozen table contracts are rowid tables. A complete xinfo includes the
  // trailing auxiliary rowid; never silently accept a truncated key-only list.
  const last = idx.items.at(-1)!;
  if (last.cid !== -1 || last.name !== null || last.key !== 0 || last.desc !== 0 || last.coll !== "BINARY") return false;
  if (idx.items.some((item, i) => item.seqno !== i)) return false;
  const keys = idx.items.slice(0, -1);
  if (!unique(keys.filter(item => item.cid >= 0).map(item => item.cid))) return false;
  for (const item of keys) {
    if (item.key !== 1) return false;
    if (item.cid === -2 && item.name === null) continue; // expression; never equivalent.
    const source = view.columns[item.cid];
    if (!source || source.name !== item.name) return false;
  }
  return true;
}

/** Pure classification of a complete canonical observation, not a protected
 * collector or a live equivalence/no-op decision. All column collations must
 * have been independently obtained from declarations by a future trusted
 * collector. The literal complete marker cannot prove that fact or snapshot
 * identity. The caller must establish both, recheck inside the sealed
 * transaction, preserve FK checks and only then use this result.
 *
 * Input is immutable canonical JSON text (not caller-owned objects/accessors),
 * bounded before parse. No schema declarations from a request can exempt an
 * existing table. Non-key-only structural drift stays in the existing r1
 * path's jurisdiction; this helper never selects or changes that path.
 */
export function classifyV25KeyOnlyObservation(text: unknown): Classification {
  const maxBytes = 1024 * 1024;
  if (typeof text !== "string" || text.length > maxBytes || Buffer.byteLength(text, "utf8") > maxBytes)
    return blocked("invalid-observation");
  let parsed: z.infer<typeof observation>;
  try {
    const input: unknown = JSON.parse(text);
    if (canonicalJson(input) !== text) return blocked("invalid-observation");
    const result = observation.safeParse(input);
    if (!result.success) return blocked("invalid-observation");
    parsed = result.data;
  } catch { return blocked("invalid-observation"); }

  if (!unique(parsed.tables.map(view => view.table))) return blocked("invalid-observation");
  // SQLite table/index names share a case-insensitive namespace. Reject an
  // impossible observation before considering even a fully equivalent key set.
  const occupied = [...parsed.tables.map(view => view.table.toLowerCase()),
    ...parsed.tables.flatMap(view => view.indexes.map(idx => idx.name.toLowerCase()))];
  if (!unique(occupied)) return blocked("index-observation");
  const occupiedNames = new Set(occupied);
  const frozen = buildAllP1SqliteColumnContracts();
  const byTable = new Map(parsed.tables.map(view => [view.table, view]));
  if (parsed.tables.length !== frozen.length || frozen.some(entry => !byTable.has(entry.table))) return outside;
  // Verify all table/column declarations before inspecting any missing key.
  for (const entry of frozen) {
    const view = byTable.get(entry.table)!;
    if (!unique(view.columns.map(col => col.name)) || !unique(view.columns.map(col => col.cid)))
      return blocked("column-declaration", entry.table);
    const wanted = entry.value.columns;
    const have = view.columns.map(col => col.name), names = wanted.map(col => col.name);
    if (!same(have, names)) {
      if (have.length !== names.length || have.some(name => !names.includes(name))) return outside;
      return blocked("column-declaration", entry.table); // same columns, wrong order.
    }
    for (const [ordinal, actual] of view.columns.entries()) {
      const fixed = wanted[ordinal]!;
      if (actual.cid !== fixed.ordinal - 1 || actual.declaredType !== fixed.declaredType
        || actual.declaredCollation !== (fixed.collation ?? "BINARY") || actual.hidden !== fixed.hidden)
        return blocked("column-declaration", entry.table);
    }
    if (!unique(view.indexes.map(idx => idx.name)) || view.indexes.some((idx, seq) => idx.seq !== seq || !checkIndexRows(view, idx)))
      return blocked("index-observation", entry.table);
  }

  const operations: Operation[] = [];
  for (const entry of FROZEN_KEY_ENTRIES) {
    const view = byTable.get(entry.table)!;
    for (const key of entry.uniqueKeys) {
      if (key.partial || key.deferrable) continue;
      // Without expression provenance, this observation cannot show its
      // relationship to the required key. Refuse rather than infer absence.
      if (view.indexes.some(idx => idx.items.some(row => row.key === 1 && row.cid === -2)))
        return blocked("related-key", entry.table);
      const wanted = [...key.columns];
      const related = view.indexes.filter(idx => {
        const actual = idx.items.filter(row => row.key === 1).map(row => row.name!);
        return actual.length === wanted.length && same([...actual].sort(), [...wanted].sort());
      });
      // A relevant reverse/partial/nonunique/wrong-collation index is a drift
      // input, not an absent key or a proof that it is equivalent.
      if (related.some(idx => idx.unique !== 1 || idx.partial !== 0 || !["u", "c"].includes(idx.origin)
        || !same(idx.items.filter(row => row.key === 1).map(row => row.name!), wanted)
        || idx.items.some(row => row.key === 1 && (row.coll !== "BINARY" || row.desc !== 0))))
        return blocked("related-key", entry.table);
      if (related.length) continue;
      const [ddl, keyColumns] = [buildV25CreateIndexDdl({ table: entry.table, columns: wanted }),
        wanted.map(name => view.columns.find(col => col.name === name)!)];
      if (keyColumns.some(col => !col || col.declaredCollation !== "BINARY")) return blocked("column-declaration", entry.table);
      if (occupiedNames.has(ddl.body.name.toLowerCase())) return blocked("related-key", entry.table);
      occupiedNames.add(ddl.body.name.toLowerCase());
      operations.push(Object.freeze({
        kind: "create-index", table: entry.table, columns: Object.freeze(wanted), ddlDigest: ddl.sqlDigest,
        columnDeclarationDigest: digestJson(view.columns), observedKeysDigest: digestJson(view.indexes),
        keyColumns: Object.freeze(keyColumns.map(col => Object.freeze({ name: col.name, cid: col.cid,
          declaredType: col.declaredType, declaredCollation: "BINARY" as const }))),
      }));
    }
  }
  const observationDigest = sha256(text);
  return operations.length ? Object.freeze({ kind: "key-only-observation", observationDigest, operations: Object.freeze(operations) })
    : Object.freeze({ kind: "equivalent-observation", observationDigest });
}
