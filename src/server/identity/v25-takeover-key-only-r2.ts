import { types } from "node:util";
import { z } from "zod";
import { canonicalJson, parseCanonical, sha256 } from "../storage/maintenance/canonical.ts";
import { buildP1SqliteColumnContract } from "./m2-history-column-contracts.ts";
import { buildV25CreateIndexDdl } from "./v25-create-index-ddl.ts";
import { FROZEN_KEY_ENTRIES } from "./v25-key-views.ts";
import { FROZEN_P1_UNIVERSE_DIGEST } from "./v25-takeover-migration.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,255}$/);
const source = z.object({
  kind: z.literal("sqlite"), databaseInstanceId: z.string().regex(/^[a-f0-9]{32}$/), identityDigest: hash,
}).strict();
const context = {
  source, planDigest: hash, predecessorDigest: hash,
  beforeCatalogDigest: hash, afterCatalogDigest: hash, guardBeforeDigest: hash, guardAfterDigest: hash,
};
const keyColumn = z.object({
  name: identifier, cid: z.number().int().nonnegative().max(4096),
  declaredType: z.string().regex(/^[A-Z][A-Z0-9_ ]{0,63}$/),
  // This is independently observed declaration evidence, not index_xinfo's collation.
  declaredCollation: z.literal("BINARY"),
}).strict();
const operation = z.object({
  kind: z.literal("create-index"), table: identifier, columns: z.array(identifier).min(1).max(32),
  ddlDigest: hash, columnDeclarationDigest: hash, observedKeysDigest: hash,
  keyColumns: z.array(keyColumn).min(1).max(32),
}).strict();
const payload = z.object({
  contract: z.literal("m2-v25-takeover-migration/r2"), mode: z.literal("key-only"),
  backend: z.literal("sqlite"), baseVersion: z.literal(25),
  targetUniverseDigest: z.literal(FROZEN_P1_UNIVERSE_DIGEST), ...context,
  operations: z.array(operation).min(1).max(256),
}).strict();
// Projection of a future 3B-specific journal reader, NOT a general journal parser
// and NOT a new outer format. A v1 journal must never call this decoder.
const binding = z.object({
  outerFormatVersion: z.literal(4), bodyFormatVersion: z.literal(2),
  encoding: z.literal("canonical-payload/r2"), eventKind: z.literal("v25_takeover_completed"),
  phase: z.literal("v25_takeover_completed"), kind: z.literal("v25-takeover-migration"),
  contractDigest: hash, artifactRef: z.object({
    ref: z.string().max(256), sha256: hash, bytes: z.string().regex(/^(0|[1-9][0-9]{0,15})$/),
  }).strict(), ...context,
}).strict();

type KeyOnlyPayload = z.infer<typeof payload>;
const maxBytes = 1024 * 1024;
const frozenKeys = FROZEN_KEY_ENTRIES.flatMap(entry => entry.uniqueKeys
  .filter(key => !key.partial && !key.deferrable)
  .map(key => ({ table: entry.table, columns: [...key.columns] })));

function fail(): never { throw new Error("invalid_v25_key_only_r2"); }

/** Copy only plain own data before schema validation: no accessors, proxies,
 * sparse arrays, exotic objects or unbounded recursive input. */
function copyData(input: unknown): unknown {
  let nodes = 0, textBytes = 0;
  function checkedText(value: string): boolean {
    if (value.length > maxBytes) return false;
    const bytes = Buffer.from(value, "utf8");
    textBytes += bytes.length;
    return textBytes <= maxBytes && bytes.toString("utf8") === value;
  }
  const active = new Set<object>();
  function copy(value: unknown, depth: number): unknown {
    if (++nodes > 32_000 || depth > 16) return fail();
    if (value === null || typeof value === "boolean" || typeof value === "string") {
      if (typeof value === "string" && !checkedText(value)) return fail();
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) return fail();
      return value;
    }
    if (typeof value !== "object" || types.isProxy(value) || active.has(value)) return fail();
    active.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 4096
          || Reflect.ownKeys(value).length !== value.length + 1) return fail();
        return Array.from({ length: value.length }, (_, index) => {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return fail();
          return copy(descriptor.value, depth + 1);
        });
      }
      if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return fail();
      const result: Record<string, unknown> = Object.create(null);
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string" || !checkedText(key)) return fail();
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return fail();
        result[key] = copy(descriptor.value, depth + 1);
      }
      return result;
    } finally { active.delete(value); }
  }
  return copy(input, 0);
}

function freezeData<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeData(child);
    Object.freeze(value);
  }
  return value;
}

function sameTuple(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}
function checkedPayload(input: unknown): KeyOnlyPayload {
  const parsed = payload.safeParse(copyData(input));
  if (!parsed.success) return fail();
  const value = parsed.data;
  let previousIndex = -1;
  for (const action of value.operations) {
    // The ordered tuple and operation order are derived from the frozen
    // catalog, not the caller, so reverse/duplicate/partial keys cannot enter.
    const index = frozenKeys.findIndex(key => key.table === action.table && sameTuple(key.columns, action.columns));
    if (index <= previousIndex) return fail();
    previousIndex = index;
    if (new Set(action.columns).size !== action.columns.length || action.keyColumns.length !== action.columns.length) return fail();
    const frozenColumns = buildP1SqliteColumnContract(action.table).value.columns;
    for (const [keyIndex, name] of action.columns.entries()) {
      const fixed = frozenColumns.find(column => column.name === name);
      const observed = action.keyColumns[keyIndex];
      // Under the frozen DDL rules null is the target's implicit BINARY
      // collation (materializer emits no COLLATE clause). The live declaration
      // must nevertheless independently establish BINARY; never infer it from
      // missing table_xinfo data or from an index. Unknown/non-BINARY fail closed.
      if (!fixed || !observed || (fixed.collation !== null && fixed.collation !== "BINARY")
        || observed.name !== name || observed.cid !== fixed.ordinal - 1
        || observed.declaredType !== fixed.declaredType || observed.declaredCollation !== "BINARY") return fail();
    }
    if (buildV25CreateIndexDdl({ table: action.table, columns: action.columns }).sqlDigest !== action.ddlDigest) return fail();
  }
  return freezeData(value);
}

/** Pure contract only: the caller's observation digests are shape-checked and
 * bound, NOT a finding that keys are absent or a trusted-source qualification.
 * A future sealed collector must independently prove the declaration and
 * ordered index_xinfo evidence, and recompute this same payload before CAS. */
export function buildV25KeyOnlyPayload(input: unknown) {
  const value = checkedPayload(input);
  const bytes = Buffer.from(canonicalJson(value), "utf8");
  if (bytes.length > maxBytes) return fail();
  return Object.freeze({ value, bytes, sha256: sha256(bytes) });
}


const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteLengthOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
const bufferOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
const setBytes = Uint8Array.prototype.set;

/** Check the actual internal byte length before any allocation, never a public
 * length/byteLength property. Own shadows, subclasses, proxies and mutable
 * shared buffers are not the store's ordinary Buffer/Uint8Array shape. */
function copyBoundedBytes(input: Uint8Array): Uint8Array {
  if (types.isProxy(input) || !types.isUint8Array(input)) return fail();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Uint8Array.prototype && prototype !== Buffer.prototype) return fail();
  for (const key of ["length", "byteLength", "byteOffset", "buffer"]) {
    if (Object.getOwnPropertyDescriptor(input, key) !== undefined) return fail();
  }
  const size: number = byteLengthOf.call(input);
  if (!Number.isSafeInteger(size) || size === 0 || size > maxBytes
    || types.isSharedArrayBuffer(bufferOf.call(input))) return fail();
  // A fixed-size destination prevents allocation based on a possibly changed
  // source length; the intrinsic set reads typed-array internal slots only.
  const actual = new Uint8Array(size);
  try { setBytes.call(actual, input); } catch { return fail(); }
  if (byteLengthOf.call(actual) !== size || byteLengthOf.call(input) !== size) return fail();
  return actual;
}

/** Validate a detached r2 projection and its declared byte bound before
 * storage access. It is not a journal parser or proof of an existing object. */
export function validateV25KeyOnlyBinding(journalBinding: unknown) {
  const route = binding.safeParse(copyData(journalBinding));
  if (!route.success) return fail();
  const ref = route.data.artifactRef;
  // Reject invalid routes and unbounded sizes before a caller opens a file.
  if (ref.sha256 !== route.data.contractDigest
    || ref.ref !== `snapshots/${ref.sha256}/v25-takeover-migration.json`
    || Number(ref.bytes) < 1 || Number(ref.bytes) > maxBytes) return fail();
  return freezeData(route.data);
}

/** Read exactly the stored payload bytes, hash those bytes (not an envelope),
 * and correlate the supplied r2 journal binding. Does not access storage,
 * trust a head, run DDL, publish a ref, or change the historical r1 reader. */
export function decodeV25KeyOnlyPayload(bytes: Uint8Array, journalBinding: unknown): KeyOnlyPayload {
  const route = validateV25KeyOnlyBinding(journalBinding);
  const actual = copyBoundedBytes(bytes);
  const ref = route.artifactRef, digest = sha256(actual);
  // Ref is supplied by the future store read, not synthesized by the builder.
  if (digest !== route.contractDigest || ref.sha256 !== digest
    || ref.bytes !== String(actual.byteLength)
    || ref.ref !== `snapshots/${digest}/v25-takeover-migration.json`) return fail();
  const value = checkedPayload(parseCanonical(actual));
  if (!Buffer.from(actual).equals(Buffer.from(canonicalJson(value), "utf8"))) return fail();
  for (const key of Object.keys(context) as (keyof typeof context)[]) {
    if (canonicalJson(value[key]) !== canonicalJson(route[key])) return fail();
  }
  return value;
}
