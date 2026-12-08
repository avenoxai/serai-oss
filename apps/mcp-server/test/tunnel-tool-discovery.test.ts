import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { describe, expect, it } from "vitest";
import { createTunnelMcpHandler, tunnelToolExposure } from "../src/http.js";

const token = "tunnel-discovery-fixture-token";
const config = { staticToken: token, staticWorkspaceId: "ws_demo", staticActorId: "agent_codex", required: true };

function handler(legacy = false) {
  return createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config, enableLegacyContextBundle: legacy });
}

function request(tool: string, input: Record<string, unknown> = {}) {
  return { headers: { authorization: `Bearer ${token}` }, body: { tool, input: { projectId: "proj_serai", ...input } } };
}

function objectBody(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Expected an object response body from the tunnel.");
  }
  return body as Record<string, unknown>;
}

describe("the HTTP current direct surface", () => {
  it("returns callable dispatch identities and generic catalog routing through the authenticated wrapper", async () => {
    const response = await handler()(request("hub_session_start", { memoryMode: "wiki" }));
    expect(response.status).toBe(200);
    const body = objectBody(response.body);
    expect(body.transport).toEqual(tunnelToolExposure(false));
    const exposure = body.transport as ReturnType<typeof tunnelToolExposure>;
    // PR #987 adds the bounded continuation handler; pin its exact dispatch identity
    // together with every existing native/catalog route (default 11 -> 12).
    expect(exposure.callableTools).toEqual([
      "hub_get_context_frame", "hub_invoke_host_command", "hub_invoke_tool", "hub_list_memories",
      "hub_list_recipes", "hub_plan_recipe_run", "hub_read_context_resource", "hub_report_tool_issue",
      "hub_search_memories", "hub_session_start", "hub_validate_recipe", "hub_war_room_snapshot"
    ]);
    expect(exposure.callableTools).not.toContain("hub_load_tools");
    expect(exposure.callableTools).not.toContain("hub_get_context");
    expect(exposure).toMatchObject({ permissionCheck: "not_evaluated", genericCatalogRoute: { tool: "hub_invoke_tool", toolNameField: "toolName", inputField: "toolInput" } });
  });

  it("returns useful current exposure when an old or stdio-only name is unsupported", async () => {
    for (const name of ["hub_get_context", "hub_load_tools", "hub_create_document", "toString", "__proto__"]) {
      const response = await handler()(request(name));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: "TUNNEL_TOOL_UNSUPPORTED", transport: tunnelToolExposure(false) });
    }
  });

  it("does not repeat the static transport manifest on ordinary successful calls", async () => {
    const response = await handler()(request("hub_war_room_snapshot"));
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty("transport");
  });

  it("has a real dispatcher for every advertised name and reflects host-controlled legacy availability", async () => {
    for (const name of tunnelToolExposure(true).callableTools) {
      const response = await handler(true)(request(name, { memoryMode: "wiki" }));
      expect(objectBody(response.body).code, name).not.toBe("TUNNEL_TOOL_UNSUPPORTED");
    }
    expect(tunnelToolExposure(true).callableTools).toContain("hub_get_context");
    expect(tunnelToolExposure(true).manifestRevision).not.toBe(tunnelToolExposure(false).manifestRevision);
  });

  it("recommends only direct callable HTTP names without asking the client to load stdio domains", async () => {
    const response = await handler()(request("hub_session_start", { memoryMode: "wiki", sessionId: "http-discovery-fixture" }));
    expect(response.status).toBe(200);
    const result = objectBody(response.body).result as { recommendedToolSets: Array<{ toolNames: string[] }> };
    const advertised = result.recommendedToolSets.flatMap((set) => set.toolNames);
    expect(advertised.length).toBeGreaterThan(0);
    expect(advertised.every((name) => tunnelToolExposure(false).callableTools.includes(name))).toBe(true);
    expect(advertised).not.toContain("hub_skill");
  });

  it("keeps the quality inventory mechanically aligned with the executable handler map", () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const run = spawnSync(process.execPath, ["scripts/surface-parity-inventory.mjs", "--json", "--no-check"], {
      cwd: root, encoding: "utf8", env: { ...process.env, SERAI_IGNORE_DOTENV: "1" }
    });
    expect(run.status, run.stderr).toBe(0);
    const inventory = JSON.parse(run.stdout);
    expect(inventory.nameSets.httpCaseNames).toEqual(tunnelToolExposure(true).callableTools);
    expect(inventory.summary.httpCases).toBe(13);
  });
});
