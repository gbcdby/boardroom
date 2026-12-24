// Fixed F2 source exporter: no arguments, DB, environment input, or effects.
import { createHash } from "node:crypto";
import { migrations } from "../src/server/db/migrations/index.ts";
import { postgresDialect } from "../src/server/db/dialect.ts";
import { checksumOf, migrationSql, validateAndSort } from "../src/server/db/migrate.ts";
import { POSTGRES_GUARD_TABLE_ROWS_SQL, POSTGRES_GUARD_FUNCTION_ROWS_SQL,
  POSTGRES_GUARD_TRIGGER_ROWS_SQL, POSTGRES_STORAGE_GUARD_FUNCTION_SQL } from "../src/server/storage/postgres-guard-plan.ts";
if (process.argv.length !== 2) throw Error("fresh_common_source_args");
process.stdout.write(JSON.stringify({
  ledgerDdl:postgresDialect.migrationTableDdl(),
  migrations:validateAndSort(migrations).map(m=>{
    const sql=migrationSql(m,"postgres");
    return {version:m.version,name:m.name,sql,checksum:checksumOf(sql),sha256:createHash("sha256").update(sql).digest("hex")};
  }),
  guardQueries:[POSTGRES_GUARD_TABLE_ROWS_SQL,POSTGRES_GUARD_FUNCTION_ROWS_SQL,POSTGRES_GUARD_TRIGGER_ROWS_SQL],
  guardFunction:POSTGRES_STORAGE_GUARD_FUNCTION_SQL,
})+"\n");
