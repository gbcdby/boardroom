import { ArtifactStore } from "../storage/maintenance/objects.ts";
import { canonicalJson } from "../storage/maintenance/canonical.ts";
import type { SourceRef } from "../storage/maintenance/types.ts";
import { buildV25KeyOnlyPayload, decodeV25KeyOnlyPayload, validateV25KeyOnlyBinding } from "./v25-takeover-key-only-r2.ts";

const kind = "v25-takeover-migration" as const;

/** Reopen only the exact passed control root to confirm its source binding.
 * Continue using the original guarded store, retaining its current-owner
 * callbacks. This does not prove the live database or its catalog. */
async function assertStoreSource(store: ArtifactStore, source: SourceRef): Promise<void> {
  const checked = await ArtifactStore.open(store.root, source);
  if (canonicalJson(checked.identity) !== canonicalJson(store.identity))
    throw new Error("invalid_v25_key_only_r2");
}

/** A 3B-specific reader for a validated r2 projection, not a journal reader.
 * Call independently wherever actual bytes must be checked. Never infer an
 * object from an r1 digest, search for alternatives or advance any anchor. */
export async function readV25KeyOnlyArtifact(store: ArtifactStore, journalBinding: unknown) {
  const route = validateV25KeyOnlyBinding(journalBinding);
  await assertStoreSource(store, route.source);
  if (store.kindFor(route.artifactRef) !== kind) throw new Error("invalid_v25_key_only_r2");
  const bytes = await store.readBytes(route.artifactRef);
  return decodeV25KeyOnlyPayload(bytes, route);
}

/** Publish the canonical r2 payload, expressly confirm durability, and read
 * back exact bytes before returning the binding. Presence after an interrupted
 * call is not success. No journal, CAS, trusted observation or completion
 * proof is created by this adapter; its caller must establish those separately. */
export async function publishV25KeyOnlyArtifact(store: ArtifactStore, input: unknown) {
  const built = buildV25KeyOnlyPayload(input);
  const { source, planDigest, predecessorDigest, beforeCatalogDigest, afterCatalogDigest,
    guardBeforeDigest, guardAfterDigest } = built.value;
  await assertStoreSource(store, source);
  const artifactRef = await store.putJson(kind, built.value);
  // The store's real ref, never an envelope hash or synthesized pointer.
  if (artifactRef.sha256 !== built.sha256 || artifactRef.bytes !== String(built.bytes.length))
    throw new Error("invalid_v25_key_only_r2");
  const route = validateV25KeyOnlyBinding({
    outerFormatVersion: 4, bodyFormatVersion: 2, encoding: "canonical-payload/r2",
    eventKind: "v25_takeover_completed", phase: "v25_takeover_completed", kind,
    artifactRef, contractDigest: artifactRef.sha256, source, planDigest, predecessorDigest,
    beforeCatalogDigest, afterCatalogDigest, guardBeforeDigest, guardAfterDigest,
  });
  await store.confirmDurable(route.artifactRef);
  await readV25KeyOnlyArtifact(store, route);
  return route;
}
