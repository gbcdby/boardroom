// 真实浏览器夹具只用显式指定的测试库；每个实例独占随机 schema。
import { randomUUID } from "node:crypto";
import { Client } from "pg";

export async function openBrowserTestDatabase(env = process.env) {
  const raw = env.AGENT_STUDIO_PG_TEST_URL?.trim();
  if (!raw) throw new Error("browser fixture requires dedicated AGENT_STUDIO_PG_TEST_URL");
  const url = URL.parse(raw);
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2
      || url.searchParams.has("options")) throw new Error("browser fixture requires a dedicated PostgreSQL test database URL without options");
  const schema = `browser_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: raw, connectionTimeoutMillis: 5000 });
  let created = false;
  const close = async () => {
    try {
      if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  };
  try {
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    url.searchParams.set("options", `-c search_path=${schema}`);
    return { config: { dbDriver: "postgres", pgConnectionString: url.href }, close };
  } catch {
    await close().catch(() => {});
    throw new Error("browser fixture could not prepare its dedicated PostgreSQL schema");
  }
}
