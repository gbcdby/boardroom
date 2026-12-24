// Fixed pure helper for trusted F2 controller only; stdin JSON is detached
// catalog data. No DB, credentials, arbitrary executable, or SQL invocation.
import { planFreshPostgresGuardCatalog } from "../src/server/storage/postgres-guard-plan.ts";
const LIMIT = 2 * 1024 * 1024;
try {
  if (process.argv.length !== 2) throw Error();
  let size = 0;
  const buffers: Buffer[] = [];
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw Error();
    size += chunk.length;
    if (size > LIMIT) throw Error();
    buffers.push(chunk);
  }
  const bytes = Buffer.concat(buffers);
  // Decoder default silently strips a leading UTF-8 BOM. Reject raw BOM
  // explicitly; never normalize a non-identical transport input.
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw Error();
  const text = new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(bytes);
  const input: unknown = JSON.parse(text);
  // Controller supplies exactly compact JSON UTF-8 bytes, no duplicate keys,
  // BOM, whitespace/alternate encoding, or malformed surrogate coercion.
  if (JSON.stringify(input) !== text) throw Error();
  process.stdout.write(JSON.stringify(planFreshPostgresGuardCatalog(input))+"\n");
} catch {
  process.stderr.write("fresh_pg_guard_plan_blocked\n");
  process.exitCode = 1;
}
