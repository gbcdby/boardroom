/** Pure-JS node-postgres client boundary.
 *
 * Node's ESM-to-CJS namespace bridge can eagerly inspect pg's exported
 * optional native getter even if only Client or Pool is requested. Use the
 * package's public CommonJS entry and read only the two required values.
 * Types are erased. Never enumerate the package or access its native getter.
 */
import { createRequire } from "node:module";
import type { Client as PgClient, Pool as PgPool } from "pg";

if (process.env.NODE_PG_FORCE_NATIVE) {
  throw new Error("native PostgreSQL client is not supported");
}

const pg: typeof import("pg") = createRequire(import.meta.url)("pg");
export const Client: typeof PgClient = pg.Client;
export const Pool: typeof PgPool = pg.Pool;
export type Client = PgClient;
export type Pool = PgPool;
