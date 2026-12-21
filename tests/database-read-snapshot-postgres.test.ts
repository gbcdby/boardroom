import { registerCases } from "./helpers/database-read-snapshot-cases.ts";

const dedicatedUrl = process.env.AGENT_STUDIO_PG_TEST_URL;
registerCases("postgres", dedicatedUrl);
