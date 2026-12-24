import test from "node:test";
import assert from "node:assert/strict";
import { transactionTestPostgresUrl } from "../../tests/helpers/transaction-test-postgres-url.ts";

const dsn = "postgresql://fixture:fixture@127.0.0.1:55432/boardroom_transaction_pg";
test("transaction PG roots require explicit dedicated test URL or preserve NOT_RUN skips", () => {
  assert.equal(transactionTestPostgresUrl({}), undefined);
  // Never substitute the app URL for the separate test cluster.
  assert.equal(transactionTestPostgresUrl({ AGENT_STUDIO_PG_CONNECTION_STRING: dsn }), undefined);
  assert.equal(transactionTestPostgresUrl({ AGENT_STUDIO_PG_TEST_URL: dsn }), dsn);
  assert.equal(transactionTestPostgresUrl({ AGENT_STUDIO_PG_TEST_URL: dsn.replace("127.0.0.1", "[::1]") }),
    dsn.replace("127.0.0.1", "[::1]"));
  for (const valid of [dsn.replace("postgresql:", "postgres:"), dsn.replace("127.0.0.1", "localhost"),
    dsn.replace("fixture:fixture@", "fixture:p%40ss%23word@"), dsn.replace("fixture:fixture@", "")]) {
    assert.equal(transactionTestPostgresUrl({ AGENT_STUDIO_PG_TEST_URL: valid }), valid);
  }
});
test("transaction PG roots fail closed before connection on unsafe dedicated values", () => {
  for (const value of ["", "not-a-url", "sqlite:///tmp/not-opened", dsn.replace("127.0.0.1", "example.invalid"),
    dsn.replace(":55432", ""), dsn.replace(":55432", ":5432"), dsn.replace("/boardroom_transaction_pg", "/"),
    dsn.replace("/boardroom_transaction_pg", "/foo/bar"), dsn+"?sslmode=require", dsn+"#redirect",
    // URL.search/hash are empty for trailing delimiters and URL.pathname
    // normalizes dot segments; the raw spelling itself must be rejected.
    dsn+"?", dsn+"#", dsn.replace("/boardroom_transaction_pg", "/other/../boardroom_transaction_pg"),
    dsn.replace("/boardroom_transaction_pg", "/./boardroom_transaction_pg"),
    dsn.replace("/boardroom_transaction_pg", "/other/%2e%2e/boardroom_transaction_pg"),
    dsn.replace("/boardroom_transaction_pg", "/%62oardroom_transaction_pg"),
    dsn.replace("/boardroom_transaction_pg", "/boardroom%2ftransaction_pg"),
    dsn.replace("/boardroom_transaction_pg", "//boardroom_transaction_pg"),
    dsn.replace("/boardroom_transaction_pg", "\\boardroom_transaction_pg"),
    dsn.replace("127.0.0.1", "127.1"), dsn.replace("127.0.0.1", "127.000.0.1"),
    dsn.replace(":55432", ":055432"), dsn.replace(":55432", ":0"), dsn.replace(":55432", ":65536"),
    dsn.replace("fixture:fixture@", "fixture:fixture@@"), dsn.replace("fixture:fixture@", "fixture:%zz@"),
    " "+dsn, dsn+"\n", dsn+"\0", dsn+"x".repeat(2048)]) {
    assert.throws(() => transactionTestPostgresUrl({ AGENT_STUDIO_PG_TEST_URL: value }));
  }
  for (const [key, value] of [["PGHOST", "127.0.0.1"], ["PGPORT", "55432"], ["PGDATABASE", "other"],
    ["PGOPTIONS", "-c search_path=other"], ["PGUSER", "other"], ["PGSERVICE", "other"],
    ["AGENT_STUDIO_PG_CONNECTION_STRING", dsn]]) {
    assert.throws(() => transactionTestPostgresUrl({ AGENT_STUDIO_PG_TEST_URL: dsn, [key]: value }));
  }
});
