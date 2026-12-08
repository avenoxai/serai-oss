import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getFleetDashboardRoute } from "../app/api/fleet/route";
import { POST as postFleetReapRoute } from "../app/api/fleet/reap/route";

const fleetDaoMocks = vi.hoisted(() => ({
  getFleetDashboard: vi.fn(),
  reapFleetRunsRecord: vi.fn()
}));

vi.mock("../lib/dao/fleet", () => fleetDaoMocks);

describe("apps/web fleet routes error handling", () => {
  afterEach(() => {
    fleetDaoMocks.getFleetDashboard.mockReset();
    fleetDaoMocks.reapFleetRunsRecord.mockReset();
    vi.restoreAllMocks();
  });

  it("does not return raw non-auth dashboard errors to the client", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fleetDaoMocks.getFleetDashboard.mockRejectedValue(
      new Error("relation public.agent_enrollments_internal does not exist")
    );

    const response = await getFleetDashboardRoute(new Request("http://localhost/api/fleet") as NextRequest);

    expect(fleetDaoMocks.getFleetDashboard).toHaveBeenCalledOnce();
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Unable to load fleet dashboard." });
  }, 10_000);

  it("does not return raw non-auth reap errors to the client", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fleetDaoMocks.reapFleetRunsRecord.mockRejectedValue(
      new Error("permission denied for table workflow_runs_internal")
    );

    const response = await postFleetReapRoute(
      new Request("http://localhost/api/fleet/reap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({})
      }) as NextRequest
    );

    expect(fleetDaoMocks.reapFleetRunsRecord).toHaveBeenCalledOnce();
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Unable to reap fleet runs." });
  }, 10_000);
});

describe("POST /api/fleet/reap with a non-string body scope", () => {
  const reap = (body: Record<string, unknown>) =>
    postFleetReapRoute(
      new Request("http://localhost/api/fleet/reap", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie" },
        body: JSON.stringify({ dryRun: false, ...body })
      }) as NextRequest
    );

  beforeEach(() => {
    fleetDaoMocks.reapFleetRunsRecord.mockResolvedValue({ dryRun: false, reaped: [] });
  });

  afterEach(() => {
    fleetDaoMocks.reapFleetRunsRecord.mockReset();
  });

  it.each([
    [{ workspaceId: 7 }, "Workspace scope must be a string."],
    [{ workspaceId: { id: "ws_body" } }, "Workspace scope must be a string."],
    [{ projectId: ["proj_body"] }, "Project scope must be a string."]
  ] as const)("refuses %j with 400 instead of reaping in the cookie scope", async (scope, error) => {
    const response = await reap(scope);

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error } });
    expect(fleetDaoMocks.reapFleetRunsRecord).not.toHaveBeenCalled();
  });

  it("still reads a null body scope as absent and reaps in the cookie scope", async () => {
    const response = await reap({ workspaceId: null, projectId: null });

    expect(response.status).toBe(200);
    expect(fleetDaoMocks.reapFleetRunsRecord).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: false, workspaceId: "ws_cookie", projectId: "proj_cookie" })
    );
  });
});
