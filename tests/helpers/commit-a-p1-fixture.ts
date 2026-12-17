import { COMMIT_A_DDL } from "../../src/server/identity/m2-takeover-a-ddl.ts";
import { identityFixture } from "./identity-fixture.ts";

/** Private SQLite source at the accepted pre-A baseline, with the real frozen A-table DDL. */
export async function commitAP1Fixture() {
  const f = await identityFixture("sqlite", 21);
  try {
    await f.db.transaction(async tx => {
      for (const statement of COMMIT_A_DDL) await tx.exec(statement);
    });
    return f;
  } catch (error) {
    await f.close();
    throw error;
  }
}
