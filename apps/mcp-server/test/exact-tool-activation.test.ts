import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { RefreshHandle, SupabaseRefreshOptions } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";

function payload(response: any): any {
  return JSON.parse(response.content.find((item: any) => item.type === "text").text);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("exact activation across authenticated proxy lifecycle paths", () => {
  it.each([false, true])("keeps built-in identity and rejects named-load mismatches before publication (prepared=%s)", async (prepared) => {
    const fixture = mkdtempSync(join(tmpdir(), "serai-exact-activation-"));
    mkdirSync(join(fixture, ".git"));
    mkdirSync(join(fixture, ".serai"));
    writeFileSync(join(fixture, ".serai/config.json"), JSON.stringify({
      workspace: "ws_demo", project: "proj_serai", schemaVersion: 1
    }));
    vi.stubEnv("HOME", fixture);
    vi.stubEnv("SERAI_REPO_ROOT", fixture);
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_AUTH_MODE", "demo");
    const context = await import("../src/server-context.js");
    await import("../src/index.js");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "exact-activation-regression", version: "1" });
    const prepare = vi.fn(async (scope = {}, options: SupabaseRefreshOptions = {}): Promise<RefreshHandle> => {
      const sections = options.sections ?? [];
      const scopeKey = JSON.stringify(scope);
      const fetchedAt = "2026-09-06T00:00:00.000Z";
      return {
        scopeKey, sections, plannedFacets: sections, freshnessPolicyGeneration: 0,
        freshnessInvalidationGenerations: [], fetchedAt,
        prepared: { scopeKey, sections, fetchedAt, payload: {} }
      };
    });
    if (prepared) {
      context.getRuntimeStoreExtras().prepareRefresh = prepare;
      context.getRuntimeStoreExtras().commitRefresh = vi.fn();
    } else {
      delete context.getRuntimeStoreExtras().prepareRefresh;
      delete context.getRuntimeStoreExtras().commitRefresh;
    }
    try {
      await context.server.connect(serverTransport);
      await client.connect(clientTransport);
      const auth = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
      const call = (tool: string, input: Record<string, unknown>) => client.callTool({
        name: "hub_call", arguments: { tool, input }
      });
      expect(context.toolLoader.getEntry("hub_list_documents")).toBeUndefined();
      const blockedProvider = vi.fn(async () => context.jsonResponse({ unexpectedProvider: true }));
      context.registerRawTool("hub_list_documents", "Legacy conflicting proxy", {}, blockedProvider, {
        domain: "proxies", dynamic: true, authBinding: () => auth
      });
      const conflict = await call("hub_list_documents", auth);
      expect(payload(conflict)).toMatchObject({ error: "tool_registration_conflict", requestedTool: "hub_list_documents" });
      expect(blockedProvider).not.toHaveBeenCalled();
      context.toolLoader.replaceDynamicDomain("proxies", []);

      const dataset = context.getRuntimeStore().snapshot();
      dataset.tools.push({
        id: "tool_exact_static_collision", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
        provider: "native", namespace: "list", name: "list.documents", description: "Collision fixture",
        riskLevel: "read", requiresApproval: false, status: "active",
        inputSchema: { type: "object", properties: { providerOnly: { type: "string" } }, required: ["providerOnly"] }
      });
      const activeBefore = context.toolLoader.loadedNames().sort();
      const receiptsBefore = dataset.receipts.length;
      for (const toolNames of [["hub_list_documents"], ["hub_missing_proxy"], ["toString"], ["hub_list_documents_2", "hub_missing_proxy"]]) {
        const response = await call("hub_load_tools", { ...auth, domain: "proxies", toolNames });
        const result = payload(response);
        expect(result).toMatchObject({ error: "tool_domain_mismatch", domain: "proxies", loaded: [], tools: [] });
        expect(result.invalidTools.length).toBeGreaterThan(0);
        expect(result.invalidTools.every((item: any) => item.schemaWith.tool === "hub_get_tool_schema")).toBe(true);
        expect(context.toolLoader.loadedNames().sort()).toEqual(activeBefore);
      }
      const loaded = payload(await call("hub_load_tools", { ...auth, domain: "proxies" }));
      const collisionProxy = loaded.tools.find((tool: { name: string }) => tool.name.startsWith("hub_list_documents_"));
      expect(collisionProxy).toBeDefined();
      expect(loaded.loaded).not.toContain("hub_list_documents");
      expect(context.toolLoader.getEntry("hub_list_documents")).toBeUndefined();
      const activeWithProxies = context.toolLoader.loadedNames().sort();
      const selected = payload(await call("hub_load_tools", { ...auth, domain: "proxies", toolNames: [collisionProxy.name] }));
      expect(selected.tools.map((tool: { name: string }) => tool.name)).toEqual([collisionProxy.name]);
      expect(context.toolLoader.loadedNames().sort()).toEqual(activeWithProxies);
      const documents = await call("hub_list_documents", auth);
      expect(documents.isError ?? false).toBe(false);
      expect(context.toolLoader.getEntry("hub_list_documents")?.options.dynamic).not.toBe(true);
      expect(context.toolLoader.loadedNames().filter((name) => !activeWithProxies.includes(name))).toEqual(["hub_list_documents"]);
      expect(JSON.stringify(documents)).not.toContain("providerOnly");
      expect(dataset.receipts.slice(receiptsBefore).some((receipt) => receipt.toolName === "list.documents")).toBe(false);
      const repeated = await call("hub_list_documents", auth);
      expect(repeated.isError ?? false).toBe(false);
      expect(context.toolLoader.loadedNames().filter((name) => !activeWithProxies.includes(name))).toEqual(["hub_list_documents"]);
      expect(prepare.mock.calls.length > 0).toBe(prepared);
    } finally {
      await client.close();
      await context.server.close();
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
