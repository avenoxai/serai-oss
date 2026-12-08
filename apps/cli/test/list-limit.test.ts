import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleRunsCommand } from "../src/handlers/runs.js";
import { parseOptionalListLimit } from "../src/cli-validators.js";
import { handleAdminCommand } from "../src/handlers/admin.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

describe("optional CLI list limits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-06-10T12:00:00.000Z");
  });
  afterEach(() => vi.useRealTimers());

  it.each([[undefined, undefined], [0, 0], ["2", 2], [1.9, 1], [-1, 0]])("parses optional list limit %s as %s", (value, expected) => {
    expect(parseOptionalListLimit(value)).toBe(expected);
  });

  it.each([undefined, 0, 1, 16])("lists runs with limit %s without losing omitted limits", async (limit) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    const expected = store.listRuns({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR });
    expect(expected.length).toBeGreaterThanOrEqual(2);
    const result = await handleRunsCommand({
      command: "runs", flags: { limit }, runtimeStore: store,
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, argv: [],
      invokeGovernedTool: async () => ({}), withDoctorHubRoundTrip: async (wiring) => wiring
    }) as { runs: typeof expected };
    expect(result.runs).toEqual(expected.slice(0, limit));
  });

  it.each([undefined, 0, 1, 16])("loads source listings with limit %s", async (limit) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const expected = store.loadSources({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR }).sources;
    expect(expected.length).toBeGreaterThan(1);
    const result = await handleRunsCommand({
      command: "load", flags: { limit }, runtimeStore: store,
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, argv: [],
      invokeGovernedTool: async () => ({}), withDoctorHubRoundTrip: async (wiring) => wiring
    }) as { sources: typeof expected };
    expect(result.sources).toEqual(expected.slice(0, limit));
  });

  it.each([undefined, 0, 1, 16])("lists version heads with limit %s", async (limit) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleAdminCommand({
      command: "versions", flags: { limit }, runtimeStore: store,
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, argv: [],
      invokeGovernedCliTool: async () => ({})
    }) as { versions: unknown[] };
    const all = await handleAdminCommand({
      command: "versions", flags: {}, runtimeStore: store,
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, argv: [],
      invokeGovernedCliTool: async () => ({})
    }) as { versions: unknown[] };
    expect(all.versions.length).toBeGreaterThan(1);
    expect(result.versions).toEqual(all.versions.slice(0, limit));
  });
});
