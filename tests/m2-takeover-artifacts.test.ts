import assert from "node:assert/strict";
import test from "node:test";
import { buildM2GuardTransition, buildM2UpgradeDescriptor } from "../src/server/identity/m2-takeover-artifacts.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "../src/server/identity/internal/m2-profile-writer-contract.ts";

const evidence = { sourceBackend: "sqlite" as const, schemaBeforeDigest: "1".repeat(64),
  schemaAfterDigest: "2".repeat(64), guardBeforeDigest: "3".repeat(64), guardAfterDigest: "4".repeat(64) };

test("M2-ART-01: 升级描述符只从真实观察派生摘要，合同引用与 writer pair 固定", () => {
  const descriptor = buildM2UpgradeDescriptor(evidence);
  assert.equal(descriptor.protocolBefore, 1);
  assert.equal(descriptor.protocolAfter, 2);
  assert.equal(descriptor.schemaAfterDigest, evidence.schemaAfterDigest);
  assert.equal(descriptor.guardAfterDigest, evidence.guardAfterDigest);
  assert.equal(descriptor.writerFormatDigest, M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest);
  assert.match(descriptor.sqliteTargetSchemaRef.ref, /^m2-contract\/sha256\//);
  for (const invalid of [{ ...evidence, schemaAfterDigest: "bad" }, { ...evidence, guardBeforeDigest: null }])
    assert.throws(() => buildM2UpgradeDescriptor(invalid as unknown as typeof evidence));
});

test("M2-ART-02: guardTransition 绑定已发布升级引用且摘要与描述符逐项一致", () => {
  const descriptor = buildM2UpgradeDescriptor(evidence);
  const registeredUpgrade = { artifactId: "upgrade-artifact", digest: "5".repeat(64) };
  const transition = buildM2GuardTransition(descriptor, registeredUpgrade);
  assert.equal(transition.guardAfterDigest, descriptor.guardAfterDigest);
  assert.equal(transition.schemaBeforeDigest, descriptor.schemaBeforeDigest);
  assert.deepEqual(transition.registeredUpgrade, registeredUpgrade);
  assert.throws(() => buildM2GuardTransition(descriptor, { artifactId: "x", digest: "bad" }));
});
