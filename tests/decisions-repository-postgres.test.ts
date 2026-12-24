import { registerCase } from './helpers/decisions-repository-cases.ts';
import { transactionTestPostgresUrl } from './helpers/transaction-test-postgres-url.ts';

registerCase('postgres', transactionTestPostgresUrl());
