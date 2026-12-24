import { registerCase } from './helpers/decisions-database-storage-cases.ts';
import { transactionTestPostgresUrl } from './helpers/transaction-test-postgres-url.ts';

registerCase('postgres', transactionTestPostgresUrl());
