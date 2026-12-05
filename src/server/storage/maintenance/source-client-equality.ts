import { sourceClientColumns, sourceClientColumnsFor, type SourceClientFormat } from "./source-clients-read.ts";
import type { Json } from "./types.ts";

const maximum = "9223372036854775807";
function integer(value: Json | undefined): string | null {
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) ? String(value) : null;
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)
    || value.length > maximum.length || value.length === maximum.length && value > maximum) return null;
  return value;
}

function plain(row: Readonly<Record<string, Json>>): boolean {
  return !!row && typeof row === "object" && !Array.isArray(row)
    && [Object.prototype, null].includes(Object.getPrototypeOf(row));
}

function validDigestPair(version: string, digest: Json | undefined): boolean {
  const hex = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (version === "1") return digest === null || Array.isArray(digest) && digest.length === 1 && digest[0] === "null";
  return hex(digest) || Array.isArray(digest) && digest.length === 2 && digest[0] === "text" && hex(digest[1]);
}

/** A row belongs to exactly one physical format. Mixed key sets are never accepted. */
export function sourceClientRowFormat(row: Readonly<Record<string, Json>>): SourceClientFormat | null {
  if (!plain(row)) return null;
  const format: SourceClientFormat = Object.hasOwn(row, "writer_format_digest") ? "v2" : "v1";
  const columns = sourceClientColumnsFor(format);
  if (Reflect.ownKeys(row).length !== columns.length || columns.some(({ name }) => {
    const descriptor = Object.getOwnPropertyDescriptor(row, name);
    return descriptor?.enumerable !== true || !("value" in descriptor);
  })) return null;
  const version = row.protocol_version;
  const allowed = format === "v1" ? ["1"] : ["1", "2"];
  const matched = allowed.find(expected =>
    version === expected || typeof version === "number" && Number.isSafeInteger(version) && String(version) === expected
    || Array.isArray(version) && version.length === 2 && version[0] === "integer" && version[1] === expected);
  return matched !== undefined && (format === "v1" || validDigestPair(matched, row.writer_format_digest)) ? format : null;
}

/** Only the four native integer columns admit exact number/decimal equivalence.
 * Text stays exact, nullable columns alone admit null, and no coercion rounds data. */
export function sameSourceClientCell(column: string, left: Json | undefined, right: Json | undefined,
  format: SourceClientFormat = "v1"): boolean {
  const profile = sourceClientColumnsFor(format).find(item => item.name === column);
  if (!profile) return false;
  if (left === null || right === null) return profile.nullable && left === null && right === null;
  if (column === "writer_format_digest") {
    if (format !== "v2") return false;
    return typeof left === "string" && typeof right === "string" && left === right;
  }
  if (profile.postgres === "25") return typeof left === "string" && typeof right === "string" && left === right;
  const a = integer(left), b = integer(right);
  return a !== null && a === b && (column !== "protocol_version" || format === "v2" || a === "1");
}

/** Both inputs must share exactly one of the two native row profiles. */
export function sameSourceClientRow(left: Readonly<Record<string, Json>>, right: Readonly<Record<string, Json>>): boolean {
  const format = sourceClientRowFormat(left);
  if (format === null || format !== sourceClientRowFormat(right)) return false;
  const columns = sourceClientColumnsFor(format);
  return columns.every(({ name }) => sameSourceClientCell(name, left[name], right[name], format));
}
