import { postgresGuardTriggerSql } from "../src/server/storage/postgres-guard-plan.ts";
if (process.argv.length !== 3) throw Error("fresh_guard_trigger_args");
process.stdout.write(postgresGuardTriggerSql(process.argv[2])+"\n");
