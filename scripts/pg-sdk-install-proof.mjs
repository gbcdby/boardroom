// Used solely as a process-local preload for the test's real npm start app.
// npm itself and Vite's prestart process do not get an application hook.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { assertSdkPgIdentity } from "./pg-sdk-fixture.mjs";

const entry = fileURLToPath(new URL("../src/server/index.ts", import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === entry) {
  const env = process.env.BOARDROOM_SDK_PG_PROOF;
  if (!env) throw new Error("SDK npm test proof configuration missing");
  const { expected, receipt, token } = JSON.parse(env);
  if (!path.isAbsolute(receipt) || !/^[0-9a-f-]{36}$/.test(token)) throw new Error("SDK npm test proof configuration invalid");
  const { PostgresDriver } = await import("../src/server/db/drivers/postgres.ts");
  const migrate = PostgresDriver.prototype.migrate;
  const proofs = new WeakMap();
  PostgresDriver.prototype.migrate = async function (migrations) {
    if (!proofs.has(this)) {
      // Await the production driver's own query before allowing migrations.
      const verify = assertSdkPgIdentity(sql => this.query(sql), expected).then(() =>
        writeFile(receipt, JSON.stringify({ token, pid: process.pid, pgIdentityVerified: true }) + "\n", { flag: "wx", mode: 0o600 }));
      proofs.set(this, verify);
    }
    await proofs.get(this);
    return migrate.call(this, migrations);
  };
}
