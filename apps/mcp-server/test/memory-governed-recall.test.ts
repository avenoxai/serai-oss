import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";

function textPayload<T>(response: unknown): T {
  const content = (response as { content: Array<{ type: string; text?: string }> }).content;
  return JSON.parse(String(content.find((item) => item.type === "text")?.text)) as T;
}

type DiscoveryHit = { name: string; kind: string; score: number };
type SearchDiagnostic = {
  enabled: boolean;
  status: string;
  reason?: string;
  detail?: string;
  remediation?: string;
};

/**
 * night-0903 / SP-3(b),(c). Two separate contracts of the memory domain, pinned against the real
 * MCP server:
 *  - Discoverability. The lexical ranker ALREADY surfaced this verb for the provider-native
 *    queries (verified: those cases pass on the pre-fix tree), so ranking is pinned as a guard,
 *    not claimed as a repair. What was missing is the routing instruction: an agent that found
 *    the verb still had nothing telling it to stop reaching for the provider tool through
 *    hub_invoke_tool.
 *  - Diagnostics. A bare `missing-credential` skip named no cause and no repair, so an agent
 *    could not tell "mem0 was never connected here" from "the key is not in the vault".
 */
describe("governed external memory recall", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "serai-memory-recall-"));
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
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    // The credential-unresolved branch must not silently pass because a developer machine
    // happens to export a mem0 key.
    vi.stubEnv("SERAI_MEM0_API_KEY", "");
    vi.stubEnv("MEM0_API_KEY", "");

    const context = await import("../src/server-context.js");
    await import("../src/index.js");
    server = context.server as typeof server;

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "memory-recall-test", version: "1.0.0" });
    await client.connect(clientTransport);
    await client.callTool({ name: "hub_load_tools", arguments: { domain: "memory" } });
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  async function findTools(query: string): Promise<DiscoveryHit[]> {
    const response = await client.callTool({
      name: "hub_find_tools",
      arguments: { query, scope: "hub", limit: 5 }
    });
    return textPayload<{ hits: DiscoveryHit[] }>(response).hits;
  }

  it.each([
    { facets: ["resourceAudience"], windowSaturated: [] },
    { facets: [], windowSaturated: ["resource_scope_bindings"] }
  ])("withholds native reads on the actual stdio tool boundary when audience evidence is incomplete (%#)", async hydration => {
    const { getRuntimeStore, getRuntimeStoreExtras } = await import("../src/server-context.js");
    const runtimeStoreExtras = getRuntimeStoreExtras();
    const runtimeStore = getRuntimeStore();
    const { createMemoryRecord } = await import("@serai/core");
    const before = runtimeStore.snapshot().memories.slice();
    const previousHydration = runtimeStoreExtras.lastHydrationDegrade;
    try {
      // A missing marking must not fall back to project-shared after a partial refresh.
      runtimeStore.appendMemory(createMemoryRecord({ workspaceId: "ws_demo", projectId: "proj_serai", namespace: "fixture.audience",
        subject: "Withheld fixture", content: "Unmarked cobalt orchard must not escape incomplete authorization." }));
      Object.assign(runtimeStoreExtras, { lastHydrationDegrade: hydration });
      for (const tool of ["hub_search_memories", "hub_list_memories"]) {
        const response = await client.callTool({ name: tool, arguments: { actorId: "agent_codex", query: "cobalt", namespace: "fixture.audience" } });
        expect(response.isError).not.toBe(true);
        expect(textPayload(response)).toMatchObject({ store: "hub", memories: [], degraded: {
          facets: ["resourceAudience"], reason: "authorization_hydration_incomplete", withheld: true
        } });
      }
    } finally {
      runtimeStore.snapshot().memories = before;
      runtimeStoreExtras.lastHydrationDegrade = previousHydration;
    }
  });

  async function searchExternalMemory(actorId: string): Promise<SearchDiagnostic> {
    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_search_external_memory",
        input: { actorId, query: "governed recall probe" }
      }
    });
    return textPayload<{ memories: unknown[]; diagnostic: SearchDiagnostic }>(response).diagnostic;
  }

  it("preserves Supabase authorization completeness evidence across the isolated stdio read store", async () => {
    const { getRuntimeStore } = await import("../src/server-context.js");
    const runtimeStore = getRuntimeStore();
    const { createMemoryRecord, getDatasetHydrationDiagnostics, setDatasetHydrationDiagnostics } = await import("@serai/core");
    const dataset = runtimeStore.snapshot();
    const previous = getDatasetHydrationDiagnostics(dataset);
    const memories = dataset.memories.slice();
    try {
      const memory = runtimeStore.appendMemory(createMemoryRecord({ workspaceId: "ws_demo", projectId: "proj_serai", namespace: "fixture.proof", subject: "Proof", content: "Cobalt orchard proof." }));
      for (const complete of [false, true]) {
        setDatasetHydrationDiagnostics(dataset, { source: "supabase", generatedAt: new Date().toISOString(), degraded: false,
          tables: complete ? ["resource_scope_bindings", "resource_share_grants", "resource_crews", "resource_crew_members"].map(table => ({ table, status: "complete", returned: 1, window: 1000 })) : [] });
        for (const name of ["hub_search_memories", "hub_list_memories"]) {
          const response = await client.callTool({ name, arguments: { actorId: "agent_codex", query: "cobalt", namespace: "fixture.proof" } });
          const payload = textPayload<{ memories: Array<{ id: string }>; degraded?: { withheld: boolean } }>(response);
          expect(response.isError).not.toBe(true);
          if (complete) expect(payload.memories.map(item => item.id)).toEqual([memory.id]);
          else expect(payload).toMatchObject({ memories: [], degraded: { withheld: true } });
        }
      }
    } finally {
      dataset.memories = memories;
      setDatasetHydrationDiagnostics(dataset, previous ?? { source: "derived", generatedAt: new Date().toISOString(), degraded: false, tables: [] });
    }
  });

  describe("provider-name discoverability", () => {
    // Qualified provider queries must retain their external recall destination.
    it.each([
      "mem0.search_memories",
      "mem0 search memories"
    ])("ranks hub_search_external_memory first for the provider-native query %p", async (query) => {
      const hits = await findTools(query);
      expect(hits[0]?.name).toBe("hub_search_external_memory");
      expect(hits[0]!.score).toBeGreaterThan(0);
    });

    it("disambiguates the generic native name from qualified provider recall", async () => {
      const hits = await findTools("search_memories");
      expect(hits[0]?.name).toBe("hub_search_memories");
      expect(hits.some(hit => hit.name === "hub_search_external_memory")).toBe(true);
    });

    it("suggests the governed verb when an agent asks for the provider tool schema by name", async () => {
      const response = await client.callTool({
        name: "hub_get_tool_schema",
        arguments: { name: "search_memories" }
      });
      const payload = textPayload<{ error: string; didYouMean: string[] }>(response);
      expect(payload.error).toBe("tool_not_found");
      expect(payload.didYouMean).toContain("hub_search_external_memory");
    });

    it("keeps the governed-routing instruction in the published description", async () => {
      const response = await client.callTool({
        name: "hub_get_tool_schema",
        arguments: { name: "hub_search_external_memory" }
      });
      const payload = textPayload<{ kind: string; domain: string; description: string }>(response);
      expect(payload.kind).toBe("hub");
      expect(payload.domain).toBe("memory");
      expect(payload.description).toContain("search_memories");
      expect(payload.description).toContain("do not route mem0 recall through hub_invoke_tool");
    });
  });

  describe("skip diagnostics", () => {
    it("names the unresolvable credential reference instead of a bare missing-credential", async () => {
      // The demo mem0 connection carries the legacy `vault://mem0/...` ref with no stored
      // workspace secret and no host env key — exactly the live shape from night-0903.
      const diagnostic = await searchExternalMemory("agent_codex");
      expect(diagnostic.status).toBe("skipped");
      expect(diagnostic.reason).toBe("missing-credential");
      expect(diagnostic.detail).toBe("credential-ref-unresolved");
      expect(diagnostic.remediation).toContain("SERAI_MEM0_API_KEY");
      expect(diagnostic.remediation).toContain("hub_bootstrap_mem0_agent");
    });

    it("distinguishes an unconnected scope from an unresolvable credential", async () => {
      const diagnostic = await searchExternalMemory("agent_hermes");
      expect(diagnostic.status).toBe("skipped");
      expect(diagnostic.reason).toBe("missing-credential");
      expect(diagnostic.detail).toBe("no-mem0-connection");
      expect(diagnostic.remediation).toContain("hub_bootstrap_mem0_agent");
    });

    it("still short-circuits a wiki-only memory mode before any provider consideration", async () => {
      const response = await client.callTool({
        name: "hub_call",
        arguments: {
          tool: "hub_search_external_memory",
          input: { actorId: "agent_codex", query: "probe", memoryMode: "wiki" }
        }
      });
      const payload = textPayload<{ memories: unknown[]; diagnostic: SearchDiagnostic }>(response);
      expect(payload.memories).toEqual([]);
      expect(payload.diagnostic.reason).toBe("memory-mode-wiki");
      expect(payload.diagnostic.detail).toBeUndefined();
    });
  });
  describe("SP-04 provider contract on the real MCP boundary", () => {
    // Obvious fake key: the demo connection's `vault://mem0/ws_demo/agent_codex` ref falls back to
    // the host env, so this makes the path credentialed without touching real custody. Only the
    // network boundary (globalThis.fetch) is replaced.
    const FAKE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    type Captured = { url: string; init?: RequestInit };
    async function withProvider<T>(respond: () => Response, run: (calls: Captured[]) => Promise<T>): Promise<T> {
      const calls: Captured[] = [];
      const original = globalThis.fetch;
      vi.stubEnv("SERAI_MEM0_API_KEY", FAKE_KEY);
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return respond();
      }) as typeof fetch;
      try {
        return await run(calls);
      } finally {
        globalThis.fetch = original;
        vi.stubEnv("SERAI_MEM0_API_KEY", "");
      }
    }
    async function searchWithFilters(filters: unknown) {
      const response = await client.callTool({
        name: "hub_call",
        arguments: { tool: "hub_search_external_memory", input: { actorId: "agent_codex", query: "sp04 probe", filters } }
      });
      return textPayload<{ memories: unknown[]; diagnostic: SearchDiagnostic & Record<string, unknown> }>(response);
    }

    it("ANDs caller filters with the bound entity scope in the request actually sent", async () => {
      await withProvider(() => new Response(JSON.stringify({ results: [] })), async (calls) => {
        const payload = await searchWithFilters({ metadata: { type: "decision" } });
        expect(payload.diagnostic).toMatchObject({ status: "executed", received: 0 });
        expect(calls).toHaveLength(1);
        expect(calls[0]!.init?.redirect).toBe("error");
        const body = JSON.parse(String(calls[0]!.init?.body)) as { filters: { AND: Array<Record<string, unknown>> } };
        expect(body.filters.AND).toHaveLength(2);
        // The bound tenant is carried whole in the first conjunct; the caller only narrows.
        expect(Object.keys(body.filters.AND[0]!).sort()).toEqual(["agent_id", "app_id", "user_id"]);
        expect(body.filters.AND[1]).toEqual({ metadata: { type: "decision" } });
      });
    });

    it("refuses a dotted alias before dispatch and keeps the governed route open for the fix", async () => {
      await withProvider(() => new Response(JSON.stringify({ results: [] })), async (calls) => {
        const payload = await searchWithFilters({ "metadata.type": "decision" });
        expect(calls).toHaveLength(0);
        expect(payload.diagnostic).toMatchObject({
          status: "degraded", reason: "invalid-filters", retryable: false, doNotRetrySameRoute: false
        });
        expect(String(payload.diagnostic.remediation)).toContain('{"metadata":{"type":"decision"}}');
      });
    });

    it("reports a structured quota error under HTTP 200 / isError:false as quota, not an empty recall", async () => {
      const quota = () => new Response(JSON.stringify({ isError: false, structuredContent: {
        error: "Usage quota exceeded for this billing period", results: [{ id: "must-not-escape" }]
      } }));
      await withProvider(quota, async () => {
        const payload = await searchWithFilters(undefined);
        expect(payload.memories).toEqual([]);
        expect(payload.diagnostic).toMatchObject({ status: "degraded", reason: "quota-exceeded", retryable: false, doNotRetrySameRoute: true });
      });
    });

    it("classifies quota detail in a 429 on the boot context path, like the governed tool does", async () => {
      // The session-start / reanchor frame goes through server-context's own mem0 fetch. It used a
      // raw fetch that dropped the body on non-2xx, so a quota 429 became the generic rate-limited
      // and redirects would forward the key; it now shares the SP-04 host transport.
      const { getRuntimeContext } = await import("../src/server-context.js");
      const quota429 = () => new Response(JSON.stringify({ detail: "Usage quota exceeded for this billing period" }), { status: 429 });
      await withProvider(quota429, async (calls) => {
        const bundle = await getRuntimeContext({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          externalMemory: true,
          framePurpose: "boot"
        }) as { retrieval?: { externalMemory?: Record<string, unknown> } };
        expect(calls.length).toBeGreaterThanOrEqual(1);
        expect(calls.every((call) => call.init?.redirect === "error")).toBe(true);
        expect(bundle.retrieval?.externalMemory).toMatchObject({ status: "degraded", reason: "quota-exceeded" });
      });
    });
  });

});
