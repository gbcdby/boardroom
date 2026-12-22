import { registerCase } from './helpers/decisions-purge-cases.ts';
import { decisionTestPostgresUrl } from './helpers/decisions-test-postgres-url.ts';

registerCase('postgres', decisionTestPostgresUrl());
