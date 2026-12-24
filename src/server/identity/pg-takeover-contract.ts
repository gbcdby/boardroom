import { types } from "node:util";
import { isIP } from "node:net";
import { z } from "zod";
import { canonicalJson, digestJson } from "../storage/maintenance/canonical.ts";

// DRAFT pure EV-PG-C contracts. These identifiers are proposals for independent
// reader/registry review, not registered ObjectKind values, nor authority/readback.
export const PG_TAKEOVER_DRAFT_ENCODING = "canonical-pg-json/r1" as const;
export const PG_TAKEOVER_DRAFT_KINDS = Object.freeze({
  expectedAfter: "m2-maintenance-pg-expected-after",
  plan: "m2-maintenance-pg-takeover-plan",
  physical: "m2-maintenance-pg-physical-observation",
} as const);
export type PgTakeoverDraftKind = typeof PG_TAKEOVER_DRAFT_KINDS[keyof typeof PG_TAKEOVER_DRAFT_KINDS];
export const PG_TAKEOVER_MAX_BYTES = 1024 * 1024;
const maxUint64 = 18446744073709551615n;
const maxOid = 4294967295n;
const hash = z.string().length(64).refine(value => !/[^a-f0-9]/.test(value));
const id = z.string().min(1).max(100).refine(value => !/[^A-Za-z0-9_-]/.test(value));
const name = z.string().min(1).max(256).refine(value => !value.includes("\0"));
function unsigned(maximum: bigint, positive = false) {
  return z.string().min(1).max(20).refine(value => !/[^0-9]/.test(value) &&
    (value === "0" || value[0] !== "0") && (!positive || value !== "0") && BigInt(value) <= maximum);
}
const uint = unsigned(maxUint64);
const positive = unsigned(maxUint64, true);
const oid = unsigned(maxOid, true);
const boundedBytes = unsigned(BigInt(PG_TAKEOVER_MAX_BYTES), true);
const source = z.object({ kind: z.literal("postgres"), databaseInstanceId: id, identityDigest: hash }).strict();
const predecessor = z.object({ sequence: positive, ref: z.string().min(1).max(256), sha256: hash, bytes: positive }).strict();
export const pgTakeoverContextSchema = z.object({
  source, activationId: id, requestId: id, planId: id, migrationId: id,
  rootDigest: hash, baselineDigest: hash, policyDigest: hash, sourcePlanDigest: hash,
  predecessor, fenceEpoch: uint, ownerGeneration: uint,
}).strict().refine(value => value.predecessor.ref ===
  `journals/${value.migrationId}/${value.predecessor.sequence}-${value.predecessor.sha256}.json`);
export type PgTakeoverContext = z.infer<typeof pgTakeoverContextSchema>;

const envelope = { formatVersion: z.literal(1), backend: z.literal("postgres"), encoding: z.literal(PG_TAKEOVER_DRAFT_ENCODING) };
const semanticState = z.object({ catalogDigest: hash, guardDigest: hash, rowsDigest: hash }).strict();
export const pgExpectedAfterSchema = z.object({ ...envelope,
  contract: z.literal("m2-maintenance-pg-expected-after/r1"), context: pgTakeoverContextSchema,
  before: semanticState, after: semanticState,
}).strict();
export type PgExpectedAfter = z.infer<typeof pgExpectedAfterSchema>;

export function pgDraftRefSchema<K extends PgTakeoverDraftKind>(kind: K) {
  return z.object({ kind: z.literal(kind), contract: z.literal(`${kind}/r1` as const),
    encoding: z.literal(PG_TAKEOVER_DRAFT_ENCODING), ref: z.string().min(1).max(256), sha256: hash, bytes: boundedBytes,
  }).strict().refine(value => value.ref === `snapshots/${value.sha256}/${kind}.json`);
}
// Deliberately distinct from ArtifactRef/ObjectKind: no registry/publication.
export interface PgDraftRef<K extends PgTakeoverDraftKind> {
  readonly kind: K;
  readonly contract: `${K}/r1`;
  readonly encoding: typeof PG_TAKEOVER_DRAFT_ENCODING;
  readonly ref: string;
  readonly sha256: string;
  readonly bytes: string;
}
const jsonRecord = z.record(z.string(), z.unknown());
const profiles = z.array(z.object({ agentId: id, legacyRuntimeId: id, content: jsonRecord }).strict()).min(1).max(4096);
const bindings = z.array(z.object({ bindingId: id, agentId: id, projectId: id, groupId: id, memberId: id,
  originalLegacyBindingId: id, content: jsonRecord }).strict()).min(1).max(4096);
// DR-13 draft projection only: these four fields are source-backed by the
// existing producer. Full receipt references, upgrade/guard transition and
// target manifests are intentionally NOT accepted until their PG schemas and
// source binding are independently reviewed. Unknown fields fail closed.
const pgReceiptProjectionSchema = z.object({ requestId: id, schemaBeforeDigest: hash,
  schemaAfterDigest: hash, committedAuthority: z.literal("profile") }).strict();
export const pgTakeoverPlanSchema = z.object({ ...envelope,
  contract: z.literal("m2-maintenance-pg-takeover-plan/r1"), context: pgTakeoverContextSchema,
  expectedAfterRef: pgDraftRefSchema(PG_TAKEOVER_DRAFT_KINDS.expectedAfter),
  profiles, bindings, receiptBody: pgReceiptProjectionSchema, planDigest: hash, payloadDigest: hash, requestDigest: hash,
}).strict();
export type PgTakeoverPlan = z.infer<typeof pgTakeoverPlanSchema>;

// Matches the stable Postgres source-identity projection, excluding transient
// postmaster/PID/time fields. The collector must still prove the actual values.
const physicalIdentity = z.object({ formatVersion: z.literal(1), kind: z.literal("postgres"),
  systemIdentifier: positive, databaseOid: oid, databaseName: name, schemaOid: oid, schemaName: name,
  serverAddress: z.string().max(64).refine(value => isIP(value) !== 0).nullable(),
  serverPort: z.number().int().min(1).max(65535).nullable(),
  descriptorDigest: hash, databaseInstanceId: id,
}).strict().refine(value => (value.serverAddress === null) === (value.serverPort === null));
export const pgPhysicalEvidenceSchema = z.object({ ...envelope,
  contract: z.literal("m2-maintenance-pg-physical-observation/r1"), context: pgTakeoverContextSchema,
  observedAfterRef: pgDraftRefSchema(PG_TAKEOVER_DRAFT_KINDS.expectedAfter),
  sourceIdentity: physicalIdentity, transactionId: positive, physicalCatalogDigest: hash,
}).strict();
export type PgPhysicalEvidence = z.infer<typeof pgPhysicalEvidenceSchema>;
const planRef = z.object({ planId: id, digest: hash }).strict();
export const pgPlanBindingSchema = z.object({ receiptPlanRef: planRef, journalTakeoverPlan: planRef,
  takeoverPlanArtifactSha256: hash, payloadDigest: hash, requestDigest: hash,
}).strict();

export function failPgContract(): never { throw new Error("invalid_pg_takeover_contract"); }

/** A bounded detach before any schema/hash: own enumerable data only, no exotic
 * objects, accessors, proxies, sparse arrays, cycles or malformed Unicode. */
function copyPlain(input: unknown): unknown {
  let nodes = 0, textBytes = 0;
  const seen = new Set<object>();
  function text(value: string): string {
    if (value.length > PG_TAKEOVER_MAX_BYTES) return failPgContract();
    const bytes = Buffer.from(value, "utf8");
    textBytes += bytes.length;
    if (textBytes > PG_TAKEOVER_MAX_BYTES || bytes.toString("utf8") !== value) return failPgContract();
    return value;
  }
  function copy(value: unknown, depth: number): unknown {
    if (++nodes > 32000 || depth > 16) return failPgContract();
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") return text(value);
    if (typeof value === "number") {
      if (!Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return failPgContract();
      return value;
    }
    if (typeof value !== "object" || types.isProxy(value) || seen.has(value)) return failPgContract();
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 4096 || Reflect.ownKeys(value).length !== value.length + 1)
          return failPgContract();
        return Array.from({ length: value.length }, (_, index) => {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor?.enumerable || !("value" in descriptor)) return failPgContract();
          return copy(descriptor.value, depth + 1);
        });
      }
      if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return failPgContract();
      const keys = Reflect.ownKeys(value);
      if (keys.length > 32000) return failPgContract();
      const result: Record<string, unknown> = Object.create(null);
      for (const key of keys) {
        if (typeof key !== "string" || key === "__proto__") return failPgContract();
        text(key);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !("value" in descriptor)) return failPgContract();
        result[key] = copy(descriptor.value, depth + 1);
      }
      return result;
    } finally { seen.delete(value); }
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
export function checkedPgValue<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(copyPlain(input));
  if (!parsed.success) return failPgContract();
  return freezeData(parsed.data);
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const actualLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
const actualBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
const copyBytes = Uint8Array.prototype.set;
/** Intrinsic byte bounds before allocation, not shadowable length properties. */
export function boundedPgByteCopy(input: Uint8Array): Uint8Array {
  if (types.isProxy(input) || !types.isUint8Array(input)) return failPgContract();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Uint8Array.prototype && prototype !== Buffer.prototype) return failPgContract();
  for (const key of ["length", "byteLength", "byteOffset", "buffer"])
    if (Object.getOwnPropertyDescriptor(input, key) !== undefined) return failPgContract();
  const size: number = actualLength.call(input);
  if (!Number.isSafeInteger(size) || size <= 0 || size > PG_TAKEOVER_MAX_BYTES || types.isSharedArrayBuffer(actualBuffer.call(input)))
    return failPgContract();
  const result = new Uint8Array(size);
  try { copyBytes.call(result, input); } catch { return failPgContract(); }
  if (actualLength.call(result) !== size || actualLength.call(input) !== size) return failPgContract();
  return result;
}

export function assertSamePgDraft(left: unknown, right: unknown): void {
  if (canonicalJson(left) !== canonicalJson(right)) return failPgContract();
}
export function assertPgPlanDigests(value: PgTakeoverPlan): void {
  const { activationId, requestId, planId, migrationId, source } = value.context;
  const { profiles, bindings, receiptBody } = value;
  for (const list of [profiles.map(row => row.agentId), bindings.map(row => row.bindingId)]) {
    // P uses the array's explicit canonical order, not a silent reordering.
    if (list.some((id, index) => index > 0 && id <= list[index - 1]!)) return failPgContract();
  }
  // Frozen source intent: legacy_runtime_id and original_legacy_binding_id
  // unique; group binding member/group unique; binding.agent_id references
  // the mapped profile. Nonempty lists are enforced by the strict schema.
  const mappedAgentIds = new Set(profiles.map(row => row.agentId));
  if (new Set(profiles.map(row => row.legacyRuntimeId)).size !== profiles.length ||
      new Set(bindings.map(row => row.originalLegacyBindingId)).size !== bindings.length ||
      new Set(bindings.map(row => JSON.stringify([row.memberId, row.groupId]))).size !== bindings.length ||
      bindings.some(row => !mappedAgentIds.has(row.agentId))) return failPgContract();
  const P = digestJson({ activationId, requestId, planId, migrationId, profiles, bindings });
  if (value.planDigest !== P || value.payloadDigest !== digestJson({ ...receiptBody, planRef: { planId, digest: P } }) ||
      value.requestDigest !== digestJson({ operation: "commit-profile-takeover", source, takeoverPlan: { planId, digest: P }, requestId }))
    return failPgContract();
}

/** A receipt projection is not a full activation receipt. Do not silently
 * replace conflicting caller fields or infer the not-yet-reviewed references. */
export function assertPgReceiptProjection(plan: PgTakeoverPlan, expected: PgExpectedAfter): void {
  const receipt = plan.receiptBody;
  if (receipt.requestId !== plan.context.requestId || receipt.schemaBeforeDigest !== expected.before.catalogDigest ||
      receipt.schemaAfterDigest !== expected.after.catalogDigest || receipt.committedAuthority !== "profile") return failPgContract();
}
