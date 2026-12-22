import { registerCases } from './helpers/decisions-migrations-cases.ts';

registerCases('postgres', process.env.AGENT_STUDIO_PG_TEST_URL);
