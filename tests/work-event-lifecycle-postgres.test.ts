import { transactionTestPostgresUrl } from "./helpers/transaction-test-postgres-url.ts";
import { registerCases } from "./helpers/work-event-lifecycle-cases.ts";

const dedicatedUrl = transactionTestPostgresUrl();
registerCases("postgres", dedicatedUrl);
