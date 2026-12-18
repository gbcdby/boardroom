import assert from "node:assert/strict";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { MemoryDocument } from "../../src/shared/memory.ts";
import { withCleanup, type ExpectedMemoryEntry } from "./memory-reader-observer.ts";

export const root = path.resolve(import.meta.dirname, "../..");
export const stdioEntry = path.join(root, "src/server/mcp/stdio.ts");

export function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("AGENT_STUDIO_") || name === "BOARDROOM_HOME" || name === "NODE_OPTIONS") delete env[name];
  return { ...env, ...extra };
}

export async function closeHttpFixture(child: ChildProcess, exited: Promise<unknown>): Promise<void> {
  const force = setTimeout(() => child.kill("SIGKILL"), 3000);
  await withCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve, reject) => {
      child.send({ close: true }, error => error ? reject(error) : resolve());
    });
  }, () => exited, () => clearTimeout(force));
}

export interface StoredMemoryFixture { projectId: string; agentId: string; documentId: string; text: string }
export function expectedMemory(fixture: StoredMemoryFixture): ExpectedMemoryEntry[] {
  return [{ scope: "project-agent", documentId: fixture.documentId, version: 1, markdown: fixture.text }];
}

export async function assertStoredMemory(client: Client, fixture: StoredMemoryFixture, otherProjectId: string): Promise<void> {
  // #108 §6：显式领域读取不依赖首次 join 尽力注入的 500ms 额外等待预算。
  const response = await client.callTool({ name: "read_memory", arguments: { scope: "project-agent", projectId: fixture.projectId } });
  const result = response.structuredContent as { ok: boolean; document: MemoryDocument | null; version: number };
  assert.notEqual(response.isError, true); assert.equal(result.ok, true); assert.ok(result.document);
  assert.deepEqual({ id: result.document.id, key: result.document.key, version: result.document.version, markdown: result.document.markdown },
    { id: fixture.documentId, key: { scope: "project-agent", projectId: fixture.projectId, agentId: fixture.agentId }, version: 1, markdown: fixture.text });
  assert.equal(result.version, 1);
  const denied = await client.callTool({ name: "read_memory", arguments: { scope: "project-agent", projectId: otherProjectId } });
  const failure = denied.structuredContent as { ok: boolean; error: { code: string; details?: { reason?: string } } };
  assert.equal(denied.isError, true); assert.equal(failure.ok, false);
  assert.equal(failure.error.code, "FORBIDDEN"); assert.equal(failure.error.details?.reason, "out_of_connection");
}

