import { registerCase } from './helpers/decisions-database-storage-cases.ts';
import { decisionTestPostgresUrl } from './helpers/decisions-test-postgres-url.ts';

registerCase('postgres', decisionTestPostgresUrl());
