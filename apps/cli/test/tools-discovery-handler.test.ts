import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";

describe("SP-06 tools handler", () => {
  let home: string;
  let handle: typeof import("../src/handlers/extensions.js").handleExtensionsCommand;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "sp06-cli-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_HOST_COMMAND_ENABLED", "0");
    for (const key of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SERAI_STORE_PATH"]) vi.stubEnv(key, "");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-22T00:00:00.000Z"));
    handle = (await import("../src/handlers/extensions.js")).handleExtensionsCommand;
  });
  afterAll(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  async function list(flags: Record<string, unknown>, argv: string[]) {
    const dataset = createDemoDataset();
    const seed = dataset.tools.find((tool) => tool.name === "hub.get_context");
    if (!seed) throw new Error("Missing native context fixture");
    dataset.tools = [
      { ...seed, id: "sp06_alpha", name: "sp06.alpha" },
      { ...seed, id: "sp06_beta", name: "sp06.beta" },
      { ...seed, id: "sp06_disabled", name: "sp06.disabled", status: "disabled" }
    ];
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    const result = await handle({
      command: "tools", argv,
      flags: { surface: "codex", provider: "composio", namespace: "agent.note", ...flags },
      runtimeStore: store, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      invokeGovernedCliTool: async () => { throw new Error("Discovery must not execute a tool"); },
      composioAdapterFromEnv: () => { throw new Error("Discovery must not resolve credentials"); },
      composioToolManifestItems: () => [], projectCliMcpConnection: (connection) => connection
    }) as { total: number; totalMatched: number; returned: number; truncated: boolean; tools: Array<{ tool: { name: string } }>; catalog: unknown; hostCommandRoutes: Array<{ resolverId: string; command: string; available: boolean; gate?: string }> };
    expect(store.snapshot()).toEqual(before);
    return result;
  }

  it("honors --query through the real handler, before bounding", async () => {
    const result = await list({ query: "beta", limit: 1 }, ["tools", "--query=beta"]);
    expect(result.tools.map((plan) => plan.tool.name)).toEqual(["sp06.beta"]);
    expect(result).toMatchObject({ total: 2, totalMatched: 1, returned: 1, truncated: false });
    expect(result.catalog).toMatchObject({ searched: true, kind: "scoped-governed", hostToolsSearched: false });
  });
  it("surfaces the governed SQL host route and its actual runtime gate", async () => {
    const result = await list({ query: "db-q" }, ["tools", "--query=db-q"]);
    expect(result.tools).toEqual([]);
    expect(result.hostCommandRoutes).toEqual([{
      resolverId: "db-q-v1",
      command: "invoke-host-command",
      available: false,
      gate: "SERAI_HOST_COMMAND_ENABLED"
    }]);
  });
  it("honors --name and does not reinterpret absence as a substitute", async () => {
    expect((await list({ name: "sp06.beta" }, ["tools", "--name", "sp06.beta"])).tools[0]?.tool.name).toBe("sp06.beta");
    expect((await list({ name: "sp06.missing" }, ["tools", "--name=sp06.missing"])).tools).toEqual([]);
  });
  it("does not treat --name or --query behind a bare -- as a typed filter", async () => {
    // oclif stops parsing flags at `--`, so flags.name/query stay undefined. Counting the raw token
    // anyway turned them into an explicitly blank filter, which matches nothing: an empty catalog.
    for (const argv of [["tools", "--", "--name", "sp06.beta"], ["tools", "--", "--query=beta"]]) {
      const result = await list({}, argv);
      expect(result).toMatchObject({ total: 2, totalMatched: 2 });
      expect(result.tools.map((plan) => plan.tool.name).sort()).toEqual(["sp06.alpha", "sp06.beta"]);
    }
  });
  it("keeps disabled entries hidden and reports bounded counts", async () => {
    const result = await list({ limit: 1 }, ["tools"]);
    expect(result).toMatchObject({ total: 2, totalMatched: 2, returned: 1, truncated: true });
    expect((await list({ query: "disabled" }, ["tools", "--query=disabled"])).tools).toEqual([]);
    expect((await list({ query: "" }, ["tools", "--query", ""])).tools).toEqual([]);
  });
});
