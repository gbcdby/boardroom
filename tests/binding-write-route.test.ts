import assert from "node:assert/strict";
import test from "node:test";
import { decideBindingWriteRoute } from "../src/server/identity/binding-write-route.ts";
import type { AuthorityRowValue } from "../src/server/identity/m2-value-contracts.ts";
import type { ProfileCompletionBinding } from "../src/server/identity/profile-terminal-contracts.ts";

const hash = "a".repeat(64);
const legacy: AuthorityRowValue = { singleton: 1, formatVersion: 1, owner: "legacy", activationId: null,
  sourceBinding: { contract: "m2-source-binding/r1", kind: "legacy", physicalSourceRef: { artifactId: "p", digest: hash } } };
const profile: AuthorityRowValue = { singleton: 1, formatVersion: 1, owner: "profile", activationId: "act-1",
  sourceBinding: { contract: "m2-source-binding/r1", kind: "local", physicalSourceRef: { artifactId: "p", digest: hash },
    activation: { activationId: "act-1", digest: hash } } };
const completion: ProfileCompletionBinding = { activation: { activationId: "act-1", digest: hash },
  takeoverPlan: { planId: "plan", digest: hash }, migrationId: "migration", s4PlanDigest: hash,
  sourceIdentityDigest: hash, epochBefore: 2, epochAfter: 3,
  terminal: { record: { artifactId: "journal", digest: hash }, sequence: 9 } };

test("BWR-01: legacy+open 走旧 repo，profile+B 完成走 facade", () => {
  assert.deepEqual(decideBindingWriteRoute({ authority: legacy, admission: "open", protocolVersion: 1, completion: null }),
    { route: "legacy-repo", code: null });
  assert.deepEqual(decideBindingWriteRoute({ authority: profile, admission: "open", protocolVersion: 2, completion }),
    { route: "profile-facade", code: null });
});

test("BWR-02: 封写、缺权威、混合阶段与坏 terminal 一律拒绝", () => {
  const rejections: import("../src/server/identity/binding-write-route.ts").BindingWriteRouteInput[] = [
    { authority: legacy, admission: "sealed", protocolVersion: 1, completion: null },
    { authority: null, admission: "open", protocolVersion: 1, completion: null },
    { authority: legacy, admission: "open", protocolVersion: 2, completion: null },
    { authority: legacy, admission: "open", protocolVersion: 1, completion },
    { authority: profile, admission: "open", protocolVersion: 2, completion: null },
    { authority: profile, admission: "open", protocolVersion: 2,
      completion: { ...completion, activation: { activationId: "other", digest: hash } } },
    { authority: profile, admission: "open", protocolVersion: 2, completion: { ...completion, epochAfter: 4 } },
    { authority: profile, admission: "open", protocolVersion: 1, completion },
  ];
  for (const input of rejections) {
    const decision = decideBindingWriteRoute(input);
    assert.equal(decision.route, "reject");
    assert.match(decision.code ?? "", /^[a-z_]+$/);
  }
});
