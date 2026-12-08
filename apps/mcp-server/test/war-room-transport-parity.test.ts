import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createHubToken, InMemoryHubStore } from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";
import { registerWarRoomTools } from "../src/tools/war-room.js";
import { loadRawStdioHandlers } from "./helpers/raw-stdio-handler.js";

const SECRET = ["sk", "FAKE_TEST_TOKEN_war_room_parity_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

describe("hub_war_room_snapshot stdio/tunnel input parity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-07T00:00:00Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["empty option set", {}],
    ["zero cursor boundary", { sinceSequence: 0 }],
    ["maximum event boundary", { maxEvents: 1000 }],
    ["cursor and limit", { sinceSequence: 1, maxEvents: 1 }],
  ])("accepts %s identically", async (_label, options) => {
    const token = createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId: SCOPE.workspaceId, actorId: SCOPE.actorId, expiresInSeconds: 900 }).token;
    const { handlers } = await loadRawStdioHandlers(registerWarRoomTools, ["hub_war_room_snapshot"]);
    const stdio = JSON.parse((await handlers.hub_war_room_snapshot({ hubToken: token, projectId: SCOPE.projectId, ...options })).content[0]!.text);
    const tunnel = createTunnelMcpHandler({
      store: new InMemoryHubStore(createDemoDataset()),
      config: { required: true, staticToken: token, staticWorkspaceId: SCOPE.workspaceId, staticActorId: SCOPE.actorId }
    });
    const response = await tunnel({ headers: { authorization: `Bearer ${token}` }, body: { tool: "hub_war_room_snapshot", input: { ...SCOPE, ...options } } });

    expect(response.status).toBe(200);
    expect((response.body as { result: unknown }).result).toEqual(stdio);
  });

  it.each([
    ["negative cursor", { sinceSequence: -1 }, /sinceSequence/u],
    ["fractional cursor", { sinceSequence: 1.5 }, /sinceSequence/u],
    ["zero events", { maxEvents: 0 }, /maxEvents/u],
    ["over maximum events", { maxEvents: 1001 }, /maxEvents/u],
    ["malformed event count", { maxEvents: "1" }, /maxEvents/u],
  ])("rejects %s on both transports", async (_label, options, message) => {
    const token = createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId: SCOPE.workspaceId, actorId: SCOPE.actorId, expiresInSeconds: 900 }).token;
    const { handlers } = await loadRawStdioHandlers(registerWarRoomTools, ["hub_war_room_snapshot"]);
    await expect(handlers.hub_war_room_snapshot({ hubToken: token, projectId: SCOPE.projectId, ...options })).rejects.toThrow(message);

    const tunnel = createTunnelMcpHandler({
      store: new InMemoryHubStore(createDemoDataset()),
      config: { required: true, staticToken: token, staticWorkspaceId: SCOPE.workspaceId, staticActorId: SCOPE.actorId }
    });
    const response = await tunnel({ headers: { authorization: `Bearer ${token}` }, body: { tool: "hub_war_room_snapshot", input: { ...SCOPE, ...options } } });
    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toMatch(message);
  });
});
