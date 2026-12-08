import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore, type HubStore } from "@serai/core";
import { changeJevConsent, JEV_DISCLOSURE_VERSION } from "@serai/core/jev";
import { createTunnelMcpHandler } from "../src/http.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

// Review finding F5 (prland-0923): the three MCP sites that serve the agent-first contract pass the
// workspace's Jev consent as an OPTIONAL argument, so deleting any of them kept typecheck and every
// suite green while the contract silently denied an arm that runs. Each site is pinned here with
// consent on and off against the real store, so removing its consent read turns a test red.

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
const flush = async () => undefined;
type Contract = { hubLlmExecutionMode: string; policy: { hubExecutesLlmCalls: boolean }; delegatedIntelligence: Array<{ provider: string }> };

async function turnOn(store: HubStore) {
  await changeJevConsent(store as HubStore & InMemoryHubStore, flush, { workspaceId: SCOPE.workspaceId, actorId: SCOPE.actorId, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
}
async function turnOff(store: HubStore) {
  await changeJevConsent(store as HubStore & InMemoryHubStore, flush, { workspaceId: SCOPE.workspaceId, actorId: SCOPE.actorId, enabled: false });
}
function expectOn(contract: Contract | undefined) {
  expect(contract?.hubLlmExecutionMode).toBe("opt-in-shadow-numeric-scorer");
  expect(contract?.policy.hubExecutesLlmCalls).toBe(true);
  expect(contract?.delegatedIntelligence.map((entry) => entry.provider)).toEqual(["mem0", "typesafe-jev"]);
}
function expectOff(contract: Contract | undefined) {
  expect(contract?.hubLlmExecutionMode).toBe("none");
  expect(contract?.policy.hubExecutesLlmCalls).toBe(false);
  expect(contract?.delegatedIntelligence.map((entry) => entry.provider)).toEqual(["mem0"]);
}

describe("HTTP hub_session_start (http.ts) serves the consent-derived contract", () => {
  const config: TunnelOAuthConfig = { staticToken: "tunnel-test-token", staticWorkspaceId: SCOPE.workspaceId, staticActorId: SCOPE.actorId, required: true };
  async function sessionStart(store: InMemoryHubStore): Promise<Contract | undefined> {
    const handler = createTunnelMcpHandler({ store, config });
    const response = await handler({
      headers: { authorization: `Bearer ${config.staticToken}` },
      body: { method: "tools/call", params: { name: "hub_session_start", arguments: { ...SCOPE, task: "jev contract pin", include: ["tools"], maxFrameTokens: 999999 } } }
    });
    expect(response.status).toBe(200);
    return (response.body as { result: { agentFirst: { agentFirst?: Contract } } }).result.agentFirst.agentFirst;
  }
  it("names the scorer while consent is on and not after it is turned off", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expectOff(await sessionStart(store));
    await turnOn(store);
    expectOn(await sessionStart(store));
    await turnOff(store);
    expectOff(await sessionStart(store));
  });
});

describe("stdio tools (tools/context.ts, tools/souls.ts) serve the consent-derived contract", () => {
  const keys = ["SERAI_RUNTIME_MODE", "SERAI_STORE_PATH", "SERAI_CONTEXT_CACHE_PATH", "SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SERAI_HUB_TOKEN", "SERAI_HUB_TOKEN_SECRET", "SUPABASE_JWT_SECRET"] as const;
  const previous = new Map<string, string | undefined>();
  let serverContext: typeof import("../src/server-context.js");
  beforeAll(async () => {
    for (const key of keys) previous.set(key, process.env[key]);
    for (const key of keys) process.env[key] = "";
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_CONTEXT_CACHE_PATH = "off";
    serverContext = await import("../src/server-context.js");
    const { registerContextTools } = await import("../src/tools/context.js");
    const { registerSoulsTools } = await import("../src/tools/souls.js");
    registerContextTools();
    registerSoulsTools();
  });
  afterAll(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  async function call(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const entry = serverContext.toolLoader.getEntry(name);
    expect(entry, `${name} should be registered`).toBeDefined();
    const response = await entry!.handler(input) as { content: Array<{ text: string }> };
    return JSON.parse(response.content[0]?.text ?? "{}") as Record<string, unknown>;
  }
  it("hub_get_agent_first_contract and hub_session_start both follow the runtime store's consent", async () => {
    const store = serverContext.getRuntimeStore();
    const contract = async () => (await call("hub_get_agent_first_contract", { ...SCOPE, surface: "mcp" })).agentFirst as Contract | undefined;
    const bootstrap = async () => ((await call("hub_session_start", { ...SCOPE, surface: "codex", noExternalMemory: true })).agentFirst as { agentFirst?: Contract }).agentFirst;
    expectOff(await contract());
    expectOff(await bootstrap());
    await turnOn(store);
    try {
      expectOn(await contract());
      expectOn(await bootstrap());
    } finally {
      await turnOff(store);
    }
    expectOff(await contract());
  });
});
