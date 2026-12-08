import { describe, expect, it, vi } from "vitest";
import { submitApprovalDecision } from "../../app/app/approvals/approval-decision-controls.js";

const request = {
  approvalId: "approval/with space",
  workspaceId: "workspace_test",
  projectId: "project_test",
  actorId: "actor_test",
  decision: "approved" as const,
  toolName: "hub.write"
};

describe("approval decision requests", () => {
  it("returns the durable server status and sends the active scope", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ approval: { status: "approved" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    await expect(submitApprovalDecision(request, fetchImpl as typeof fetch)).resolves.toEqual({
      ok: true,
      status: "approved",
      // A response with no warnings still reports the empty list, so callers never read undefined.
      warnings: []
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("/api/approvals/approval%2Fwith%20space/decision");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      workspaceId: "workspace_test",
      projectId: "project_test",
      actorId: "actor_test",
      decision: "approved"
    });
  });

  it("keeps an HTTP failure retryable with the server's safe error", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ error: "Approval expired." }), {
        status: 409,
        statusText: "Conflict",
        headers: { "content-type": "application/json" }
      })
    );

    await expect(submitApprovalDecision(request, fetchImpl as typeof fetch)).resolves.toEqual({
      ok: false,
      error: "Approval expired."
    });
  });

  it("turns a rejected fetch into a handled result instead of leaving the UI promise stuck", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      throw new Error("network offline");
    });

    await expect(submitApprovalDecision(request, fetchImpl as typeof fetch)).resolves.toEqual({
      ok: false,
      error: "network offline"
    });
  });
});
