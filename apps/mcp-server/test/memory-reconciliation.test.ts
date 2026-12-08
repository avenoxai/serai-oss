import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

function textPayload<T>(response: unknown): T {
  const content = (response as { content: Array<{ type: string; text?: string }> }).content;
  return JSON.parse(String(content.find((item) => item.type === "text")?.text)) as T;
}

describe("MCP atomic memory reconciliation contract", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "serai-memory-reconcile-"));
  let client: Client;
  let server: { connect(transport: unknown): Promise<void>; close(): Promise<void> };

  beforeAll(async () => {
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }));
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_AUTH_MODE", "demo");
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");

    const context = await import("../src/server-context.js");
    await import("../src/index.js");
    server = context.server as typeof server;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "memory-reconciliation-test", version: "1.0.0" });
    await client.connect(clientTransport);
    await client.callTool({ name: "hub_load_tools", arguments: { domain: "memory" } });
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("publishes the typed operation, prior, evidence, and rationale schema", async () => {
    const response = await client.callTool({
      name: "hub_get_tool_schema",
      arguments: { name: "hub_record_memory" }
    });
    const payload = textPayload<{ schema: unknown }>(response);
    const serialized = JSON.stringify(payload);
    for (const field of ["operation", "candidate", "priors", "expectedRevision", "relation", "sourceReceiptIds", "rationale", "idempotencyKey"]) {
      expect(serialized).toContain(field);
    }
  });

  it("rejects a mutation without the caller-supplied idempotency key", async () => {
    const response = await client.callTool({
      name: "hub_record_memory",
      arguments: {
        actorId: "agent_codex",
        operation: "NOOP",
        priors: [],
        sourceReceiptIds: ["receipt_context"],
        rationale: "Missing idempotency key must fail before mutation."
      }
    });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response)).toMatch(/idempotencyKey/i);
  });
});
