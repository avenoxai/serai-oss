import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mutateMock } = vi.hoisted(() => ({
  mutateMock: vi.fn()
}));

vi.mock("../lib/dao/graph", () => ({
  applyGraphMutationRecord: (...args: unknown[]) => mutateMock(...args)
}));

import { POST } from "../app/api/graph/mutations/route";

function request(body: unknown): NextRequest {
  return new Request("http://localhost/api/graph/mutations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

describe("/api/graph/mutations error envelopes", () => {
  beforeEach(() => {
    mutateMock.mockReset();
  });

  it("rejects unscoped mutations before the graph DAO can infer demo ids", async () => {
    const response = await POST(request({
      mutationType: "register_context_source",
      params: { name: "Route source", type: "manual-upload" }
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Workspace, project, and actor scope are required."
    });
    expect(mutateMock).not.toHaveBeenCalled();
  });

  it("does not echo raw unexpected graph mutation errors", async () => {
    const raw = "permission denied for function public.apply_graph_mutation";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mutateMock.mockRejectedValueOnce(new Error(raw));

    const response = await POST(request({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "register_context_source",
      params: { name: "Route source", type: "manual-upload" }
    }));

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toBe("Could not apply graph mutation.");
    expect(JSON.stringify(payload)).not.toContain(raw);
    expect(consoleError).toHaveBeenCalledWith("[graph.mutations.POST] failed", { name: "Error", message: expect.any(String) });
  });
});
