import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchDashboard, HubApiError } from "../../lib/query/api-client";

describe("fetchDashboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches a dashboard envelope with scope and sorted params", async () => {
    const envelope = {
      data: { items: ["agent-1"] },
      meta: { generatedAt: "2026-06-12T10:00:00.000Z", workspaceId: "ws-1", projectId: "proj-1" }
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(envelope), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchDashboard("agents", { workspaceId: "ws-1", projectId: "proj-1" }, { q: "echo", page: 2, empty: null });
    expect(result).toMatchObject(envelope);
    expect(result.meta.responseBudget).toMatchObject({ encodedBytes: expect.any(Number), parseMs: expect.any(Number) });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/dashboards/agents?workspaceId=ws-1&projectId=proj-1&page=2&q=echo",
      {
        cache: "no-store",
        credentials: "same-origin"
      }
    );
  });

  it("omits projectId when the scope is workspace-only", async () => {
    const envelope = {
      data: { projects: [] },
      meta: { generatedAt: "2026-06-12T10:00:00.000Z", workspaceId: "ws-1", projectId: null }
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(envelope), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchDashboard("projects", { workspaceId: "ws-1", projectId: null });

    expect(fetchMock).toHaveBeenCalledWith("/api/dashboards/projects?workspaceId=ws-1", {
      cache: "no-store",
      credentials: "same-origin"
    });
  });

  it("throws a typed error using the route error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "auth required" }), { status: 401 }))
    );

    await expect(fetchDashboard("receipts", { workspaceId: "ws-1" })).rejects.toMatchObject({
      name: "HubApiError",
      status: 401,
      message: "auth required"
    });
  });

  it("throws a typed fallback error for malformed error bodies", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not-json", { status: 503 })));

    await expect(fetchDashboard("activity", { workspaceId: "ws-1" })).rejects.toMatchObject({
      status: 503,
      message: "Dashboard request failed with status 503"
    });
  });

  it("rejects malformed success envelopes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { ok: true } }), { status: 200 })));

    await expect(fetchDashboard("memory", { workspaceId: "ws-1" })).rejects.toBeInstanceOf(HubApiError);
    await expect(fetchDashboard("memory", { workspaceId: "ws-1" })).rejects.toMatchObject({
      status: 200,
      message: "Malformed dashboard response"
    });
  });
});
