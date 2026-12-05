import assert from "node:assert/strict";
import test from "node:test";
import { alreadyCommitted } from "../src/server/storage/maintenance/profile-takeover-service.ts";

const committed = { protocol_version: 2, admission: "sealed", profile_takeover_terminal_json: null };
const authority = [{ owner: "profile", activation_id: "activation" }];

test("PT-R01: 只认同一 activation 的 sealed+v2+terminal 空态", () => {
  assert.equal(alreadyCommitted(authority, committed, "activation"), true);
  assert.equal(alreadyCommitted(authority, committed, "other"), false);
  assert.equal(alreadyCommitted([], committed, "activation"), false);
  assert.equal(alreadyCommitted([...authority, ...authority], committed, "activation"), false);
  assert.equal(alreadyCommitted(authority, { ...committed, protocol_version: 1 }, "activation"), false);
  assert.equal(alreadyCommitted(authority, { ...committed, admission: "open" }, "activation"), false);
  assert.equal(alreadyCommitted(authority, { ...committed, profile_takeover_terminal_json: "{}" }, "activation"), false);
});
