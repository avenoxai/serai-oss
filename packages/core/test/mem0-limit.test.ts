import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  buildMem0MemorySearchRequest,
  buildMem0OffloadPlan,
  resolveMemoryProviderContext
} from "../src/mem0.js";

describe("mem0 limit NaN coercion", () => {
  it("preserves default offload candidates when limit is NaN", () => {
    const dataset = createDemoDataset();
    // In CLI, omitting --limit results in Number(undefined) === NaN
    const context = resolveMemoryProviderContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      limit: Number(undefined)
    });

    expect(context.offloadCandidates.length).toBeGreaterThan(0);
  });

  it("preserves default top_k search limit when limit is NaN", () => {
    const request = buildMem0MemorySearchRequest({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      query: "test query",
      limit: Number(undefined)
    });

    const body = request.body as { top_k?: number } | undefined;
    expect(body).toBeDefined();
    expect(Number.isFinite(body?.top_k)).toBe(true);
    expect(body?.top_k).toBeGreaterThan(0);
    const serialized = JSON.stringify(request.body);
    expect(serialized).not.toContain('"top_k":null');
  });
  it.each([
    { limit: undefined, expected: 10 },
    { limit: Number.NaN, expected: 10 },
    { limit: Number.POSITIVE_INFINITY, expected: 10 },
    { limit: -2, expected: 1 },
    { limit: 0, expected: 1 },
    { limit: 2.9, expected: 2 }
  ])("sends a positive integer top_k for $limit", ({ limit, expected }) => {
    const request = buildMem0MemorySearchRequest({ workspaceId: "ws_demo", actorId: "agent_codex", query: "limit probe", limit });
    expect(request.body?.top_k).toBe(expected);
    expect(JSON.parse(JSON.stringify(request.body)).top_k).toBe(expected);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("keeps offload plan limits finite for %s", (limit) => {
    const dataset = createDemoDataset();
    const input = { dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    const defaultPlan = buildMem0OffloadPlan(input);
    expect(buildMem0OffloadPlan({ ...input, maxCandidates: limit }).maxCandidates).toBe(defaultPlan.maxCandidates);
    const context = resolveMemoryProviderContext(dataset, { ...input, limit });
    expect(context.offloadPlan.maxCandidates).toBe(defaultPlan.maxCandidates);
    expect(JSON.parse(JSON.stringify(context)).offloadPlan.maxCandidates).toBe(defaultPlan.maxCandidates);
  });

});
