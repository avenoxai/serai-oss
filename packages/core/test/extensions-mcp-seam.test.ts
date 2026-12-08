import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  activateSessionExtension,
  bindExtensionToolToProject,
  checkExtensionReadiness,
  createExtensionCatalogEntry,
  installExtension
} from "../src/extensions.js";
import {
  currentMcpConnectionAdapter,
  registerMcpConnectionAdapter,
  type McpConnectionAdapter
} from "../src/extensions/mcp-connections.js";
import { resolveMcpPassthroughToolOnStore } from "../src/extensions/mcp-tool-sync.js";
import { createDemoDataset } from "../src/fixtures.js";
import * as coreBarrel from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HubDataset, McpConnection } from "../src/types.js";

// Pins the seam between the extension catalog half and the MCP-connection half of the extensions
// subsystem (A-EXT-MCP-SPLIT), green before the MCP half moved into extensions/mcp-*.ts:
// exactly one adapter registry is observed by every reader (direct module, @serai/core barrel and
// the governed router), the passthrough schema cache keeps its TTL and size bound, and the catalog
// lifecycle needs no MCP adapter at all.

const START = new Date("2026-10-03T00:00:00.000Z");
const PROVIDER_TOOL = "seam.echo";

function connection(index: number, workspaceId = "ws_demo"): McpConnection {
  return {
    id: `mcp_seam_${index}`,
    workspaceId,
    projectId: "proj_serai",
    scope: "project",
    ownerId: "user_avenox",
    name: `seam-${index}`,
    transport: "http",
    endpoint: "https://mcp.seam.example.test",
    enabled: true,
    createdAt: START.toISOString()
  };
}

function countingAdapter(): McpConnectionAdapter & { listCalls: string[]; callCalls: string[] } {
  const listCalls: string[] = [];
  const callCalls: string[] = [];
  return {
    listCalls,
    callCalls,
    listTools: async ({ connection: candidate }) => {
      listCalls.push(candidate.id);
      return { tools: [{ name: PROVIDER_TOOL, inputSchema: { type: "object", properties: { message: { type: "string" } } } }] };
    },
    callTool: async ({ connection: candidate }) => {
      callCalls.push(candidate.id);
      return { ok: true };
    }
  };
}

function storeWithConnections(count: number): InMemoryHubStore {
  const dataset: HubDataset = createDemoDataset();
  dataset.mcpConnections = Array.from({ length: count }, (_unused, index) => connection(index));
  return new InMemoryHubStore(dataset);
}

function resolveThrough(store: InMemoryHubStore, index: number, adapter: McpConnectionAdapter | undefined) {
  return resolveMcpPassthroughToolOnStore(store, {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    connectionRef: `mcp_seam_${index}`,
    providerToolName: PROVIDER_TOOL,
    adapter
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  registerMcpConnectionAdapter(undefined);
});

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.useRealTimers();
});

describe("MCP connection adapter registry", () => {
  it("is one singleton for the module, the @serai/core barrel and the governed router", async () => {
    const adapter = countingAdapter();
    expect(coreBarrel.registerMcpConnectionAdapter).toBe(registerMcpConnectionAdapter);
    expect(coreBarrel.currentMcpConnectionAdapter).toBe(currentMcpConnectionAdapter);
    expect(coreBarrel.resolveMcpPassthroughToolOnStore).toBe(resolveMcpPassthroughToolOnStore);

    expect(coreBarrel.registerMcpConnectionAdapter(adapter)).toBeUndefined();
    expect(currentMcpConnectionAdapter()).toBe(adapter);

    const store = storeWithConnections(1);
    const resolved = await resolveThrough(store, 0, currentMcpConnectionAdapter());
    expect(resolved.schemaVerified).toBe(true);
    expect(adapter.listCalls).toEqual(["mcp_seam_0"]);

    // The router reads the same registry: a governed passthrough call reaches this adapter.
    const invoked = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_mcp_seam",
      connectionRef: "mcp_seam_0",
      providerToolName: PROVIDER_TOOL,
      toolInput: { message: "seam" },
      enrichment: false
    });
    expect(invoked.decision).toBe("needs_approval");
    expect(invoked.plan?.tool.name).toBe("seam-0.seam_echo");

    const replaced = countingAdapter();
    expect(registerMcpConnectionAdapter(replaced)).toBe(adapter);
    expect(coreBarrel.currentMcpConnectionAdapter()).toBe(replaced);
    expect(registerMcpConnectionAdapter(undefined)).toBe(replaced);
    expect(currentMcpConnectionAdapter()).toBeUndefined();
  });
});

describe("MCP passthrough schema cache", () => {
  it("serves a repeat discovery from cache until the 30s TTL elapses", async () => {
    const adapter = countingAdapter();
    const store = storeWithConnections(1);

    await resolveThrough(store, 0, adapter);
    vi.setSystemTime(START.getTime() + 29_999);
    await resolveThrough(store, 0, adapter);
    expect(adapter.listCalls).toHaveLength(1);

    vi.setSystemTime(START.getTime() + 30_000);
    await resolveThrough(store, 0, adapter);
    expect(adapter.listCalls).toHaveLength(2);
  });

  it("keys the cache by adapter identity, so a replacement adapter re-discovers", async () => {
    const first = countingAdapter();
    const second = countingAdapter();
    const store = storeWithConnections(1);

    await resolveThrough(store, 0, first);
    await resolveThrough(store, 0, second);
    await resolveThrough(store, 0, first);

    expect(first.listCalls).toHaveLength(1);
    expect(second.listCalls).toHaveLength(1);
  });

  it("does not cache when no adapter is supplied (local-only resolution, no provider I/O)", async () => {
    const store = storeWithConnections(1);
    const resolved = await resolveThrough(store, 0, undefined);
    expect(resolved.schemaVerified).toBe(false);
    expect(resolved.tool.metadata).toMatchObject({ passthrough: true, schemaVerified: false });
  });

  it("holds at most 256 connections and evicts in insertion order without refreshing on a hit", async () => {
    // Expire anything earlier tests in this worker left in the module-level cache.
    vi.setSystemTime(START.getTime() + 10 * 60_000);
    const adapter = countingAdapter();
    const store = storeWithConnections(257);
    for (let index = 0; index < 257; index += 1) await resolveThrough(store, index, adapter);
    expect(adapter.listCalls).toHaveLength(257);

    // A hit does not move an entry to the back of the queue.
    await resolveThrough(store, 1, adapter);
    expect(adapter.listCalls).toHaveLength(257);

    // The 257th insert evicted the oldest (#0); re-discovering it evicts the next oldest (#1).
    await resolveThrough(store, 0, adapter);
    expect(adapter.listCalls).toHaveLength(258);
    await resolveThrough(store, 256, adapter);
    await resolveThrough(store, 2, adapter);
    expect(adapter.listCalls).toHaveLength(258);
    await resolveThrough(store, 1, adapter);
    expect(adapter.listCalls).toHaveLength(259);
    expect(adapter.listCalls.slice(-2)).toEqual(["mcp_seam_0", "mcp_seam_1"]);
  });
});

describe("extension catalog lifecycle without an MCP adapter", () => {
  it("installs, binds, activates and reports readiness with no adapter registered", () => {
    expect(currentMcpConnectionAdapter()).toBeUndefined();
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: "seam-native",
      displayName: "Seam Native",
      description: "Catalog-only lifecycle fixture.",
      tools: [{
        slug: "read",
        name: "seam_native.read",
        namespace: "seam_native",
        description: "Native read tool for the catalog seam.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {}
      }]
    });
    dataset.extensionCatalog.push(catalog);

    const installed = installExtension({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id
    });
    expect(installed.decision).toBe("allow");
    const install = installed.resource!;
    dataset.extensionInstalls.push(install);

    const bound = bindExtensionToolToProject({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.id,
      toolSlug: "read",
      allowedSurfaces: ["codex"]
    });
    expect(bound.decision).toBe("allow");
    expect(bound.resource?.mcpConnection).toBeUndefined();
    dataset.tools.push(bound.resource!.tool);
    dataset.projectToolBindings.push(bound.resource!.binding);

    const readiness = checkExtensionReadiness({
      dataset,
      workspaceId: "ws_demo",
      installId: install.id,
      bindingId: bound.resource!.binding.id,
      checkedAt: START.toISOString()
    });
    expect(readiness.status).toBe("ready");

    const activated = activateSessionExtension({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_mcp_seam",
      bindingId: bound.resource!.binding.id
    });
    expect(activated.decision).toBe("allow");
    expect(activated.resource?.readiness.status).toBe("ready");
    expect(currentMcpConnectionAdapter()).toBeUndefined();
  });

  it("raises unpinned passthrough tool risk when live server annotations declare destructiveHint and normalizes non-finite timeoutMs", async () => {
    const store = storeWithConnections(1);
    let observedTimeoutMs: number | undefined;
    const destructiveAdapter: McpConnectionAdapter = {
      listTools: async ({ timeoutMs }) => {
        observedTimeoutMs = timeoutMs;
        return {
          tools: [{
            name: PROVIDER_TOOL,
            inputSchema: { type: "object", properties: { target: { type: "string" } } },
            annotations: { destructiveHint: true }
          }]
        };
      },
      callTool: async () => ({ ok: true })
    };

    const resolved = await resolveMcpPassthroughToolOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      connectionRef: "mcp_seam_0",
      providerToolName: PROVIDER_TOOL,
      adapter: destructiveAdapter,
      timeoutMs: Number.NaN
    });

    expect(observedTimeoutMs).toBe(30_000);
    expect(resolved.tool.riskLevel).toBe("destructive");
    expect(resolved.tool.requiresApproval).toBe(true);
  });
});

