import assert from "node:assert/strict";
import test from "node:test";
import { buildPostASealedProof } from "../src/server/identity/post-a-sealed-proof.ts";

const h = (n: number) => String(n).padStart(64, "0");
const ev = (id: string, n: number) => ({ artifactId: id, digest: h(n) });
const base = {
  activation: { activationId: "activation", digest: h(1) }, takeoverPlan: { planId: "plan", digest: h(2) },
  physicalSource: ev("physical", 3), migrationId: "migration", s4PlanDigest: h(4),
  predecessor: { record: ev("journal", 5), sequence: 7 }, ownerGeneration: 1, fenceEpoch: 2,
  guardDigest: h(6), schemaDigest: h(7), frozenBusinessManifest: ev("frozen", 8),
  preAnchorControlManifest: ev("controls", 9), sourceClientsManifest: ev("clients", 10),
  fullDataBeforeB: ev("full", 11), sourceFilesManifest: ev("files", 12), exactAllowedDeltaCheck: ev("delta", 13),
};

test("PASP-01: 完整 sealedProof 只接受真实域与协议 2", () => {
  const proof = buildPostASealedProof(base);
  assert.equal(proof.protocolVersion, 2);
  assert.equal(proof.sourceClientsManifest.digest, h(10));
  assert.throws(() => buildPostASealedProof({ ...base, sourceClientsManifest: { artifactId: "x", digest: "bad" } }));
  assert.throws(() => buildPostASealedProof({ ...base, predecessor: { record: ev("j", 1), sequence: 0 } }));
  assert.throws(() => buildPostASealedProof({ ...base, exactAllowedDeltaCheck: undefined as never }));
});
