import { registerCases } from "./helpers/work-event-lifecycle-cases.ts";

const dedicatedUrl = process.env.AGENT_STUDIO_PG_TEST_URL;
registerCases("postgres", dedicatedUrl);
