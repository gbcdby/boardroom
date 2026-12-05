import { M2_CONTRACT_SOURCES } from "./internal/m2-durable-fixed-sources.ts";
import { M2_PROFILE_WRITER_CONTRACT } from "./internal/m2-profile-writer-contract.ts";

type Digest = string;
type ArtifactRef = { readonly ref: string; readonly sha256: Digest; readonly bytes: string };
type EvidenceRef = { readonly artifactId: string; readonly digest: Digest };
const digest = (value: unknown): value is Digest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function fixed(role: string): ArtifactRef {
  const source = M2_CONTRACT_SOURCES.find(item => (item.roles as readonly string[]).includes(role));
  if (!source) throw new Error(`missing frozen M2 contract role: ${role}`);
  return Object.freeze({ ...source.artifact });
}

export interface M2UpgradeEvidence {
  readonly sourceBackend: "sqlite" | "postgres";
  /** 来自同一物理事务中 DDL 前后对真实 catalog 的观察。 */
  readonly schemaBeforeDigest: Digest;
  readonly schemaAfterDigest: Digest;
  /** 来自同一事务中安装前后对真实 guard 的观察。 */
  readonly guardBeforeDigest: Digest;
  readonly guardAfterDigest: Digest;
}

function requireEvidence(value: M2UpgradeEvidence): void {
  if (value.sourceBackend !== "sqlite" && value.sourceBackend !== "postgres") throw new Error("invalid M2 backend");
  for (const field of ["schemaBeforeDigest", "schemaAfterDigest", "guardBeforeDigest", "guardAfterDigest"] as const)
    if (!digest(value[field])) throw new Error(`invalid M2 ${field}`);
}

/** 纯值构造器：不接受调用方提供的合同引用、writer digest 或协议版本。 */
export function buildM2UpgradeDescriptor(evidence: M2UpgradeEvidence) {
  requireEvidence(evidence);
  return Object.freeze({
    contract: "m2-registered-upgrade-descriptor/r1" as const,
    schemaMigration: 22 as const, configFormat: 1 as const, protocolBefore: 1 as const, protocolAfter: 2 as const,
    writerFormat: M2_PROFILE_WRITER_CONTRACT.writerFormat,
    writerFormatDigest: M2_PROFILE_WRITER_CONTRACT.profileFormatPair.writerFormatDigest,
    sourceBackend: evidence.sourceBackend,
    schemaBeforeDigest: evidence.schemaBeforeDigest, schemaAfterDigest: evidence.schemaAfterDigest,
    guardBeforeDigest: evidence.guardBeforeDigest, guardAfterDigest: evidence.guardAfterDigest,
    sqliteTargetSchemaRef: fixed("RegisteredUpgradeDescriptor.sqliteTargetSchemaRef"),
    postgresTargetSchemaRef: fixed("RegisteredUpgradeDescriptor.postgresTargetSchemaRef"),
    guardTransitionRef: fixed("RegisteredUpgradeDescriptor.guardTransitionRef"),
    strictDecoderContractRef: fixed("RegisteredUpgradeDescriptor.strictDecoderContractRef"),
    sourceClientFormatContractRef: fixed("RegisteredUpgradeDescriptor.sourceClientFormatContractRef"),
  });
}

/** registeredUpgrade 必须是已发布 artifact 的真实引用，不能由调用方自报摘要。 */
export function buildM2GuardTransition(descriptor: ReturnType<typeof buildM2UpgradeDescriptor>, registeredUpgrade: EvidenceRef) {
  if (!registeredUpgrade || typeof registeredUpgrade.artifactId !== "string" || !registeredUpgrade.artifactId
    || !digest(registeredUpgrade.digest)) throw new Error("invalid registered upgrade artifact ref");
  return Object.freeze({
    protocolBefore: 1 as const, protocolAfter: 2 as const,
    guardBeforeDigest: descriptor.guardBeforeDigest, guardAfterDigest: descriptor.guardAfterDigest,
    schemaBeforeDigest: descriptor.schemaBeforeDigest, schemaAfterDigest: descriptor.schemaAfterDigest,
    writerFormat: descriptor.writerFormat, writerFormatDigest: descriptor.writerFormatDigest,
    registeredUpgrade: Object.freeze({ ...registeredUpgrade }),
  });
}
