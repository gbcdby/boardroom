import { registerCase } from './helpers/decisions-purge-cases.ts';
import { transactionTestPostgresUrl } from './helpers/transaction-test-postgres-url.ts';

registerCase('postgres', transactionTestPostgresUrl());
