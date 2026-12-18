import { randomUUID } from "node:crypto";
import { Client } from "pg";

export function requireSdkPgUrl(env = process.env) {
  if (env.AGENT_STUDIO_DB_DRIVER !== undefined && env.AGENT_STUDIO_DB_DRIVER !== "postgres")
    throw new Error("SDK smoke requires PostgreSQL");
  const raw = env.AGENT_STUDIO_PG_TEST_URL?.trim();
  const url = raw && URL.parse(raw);
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2 ||
      ["options", "host", "port", "database", "dbname"].some(key => url.searchParams.has(key)))
    throw new Error("SDK smoke requires a dedicated AGENT_STUDIO_PG_TEST_URL without address or options overrides");
  return url.href;
}

export async function openSdkPgFixture(raw) {
  const url = new URL(raw);
  const schema = `sdk_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: raw, connectionTimeoutMillis: 5000 });
  let created = false, closing;
  const close = ({ dropSchema = true } = {}) => closing ??= (async () => {
    try { if (created && dropSchema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
    finally { await admin.end(); }
  })();
  try {
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    url.searchParams.set("options", `-c search_path=${schema}`);
    const verify = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
    try {
      await verify.connect();
      if ((await verify.query("SELECT current_schema() AS schema")).rows[0]?.schema !== schema)
        throw new Error("wrong test schema");
    } finally { await verify.end(); }
    return { config: { dbDriver: "postgres", pgConnectionString: url.href }, close };
  } catch {
    await close().catch(() => {});
    throw new Error("SDK could not prepare its dedicated PostgreSQL schema");
  }
}
