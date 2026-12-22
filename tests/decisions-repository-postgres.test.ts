import { registerCase } from './helpers/decisions-repository-cases.ts';
import { decisionTestPostgresUrl } from './helpers/decisions-test-postgres-url.ts';

registerCase('postgres', decisionTestPostgresUrl());
