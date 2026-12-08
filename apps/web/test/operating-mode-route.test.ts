import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ mutateOperatingMode: vi.fn() }));

vi.mock("../lib/dao/operating-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dao/operating-mode")>(),
  mutateOperatingMode: mocks.mutateOperatingMode
}));

import { POST as postOperatingMode } from "../app/api/tools/operating-mode/route";

describe("POST /api/tools/operating-mode with a non-string body scope", () => {
  const change = (scope: Record<string, unknown>) =>
    postOperatingMode(
      new Request("http://localhost/api/tools/operating-mode", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie" },
        body: JSON.stringify({ action: "set", scope: "project", mode: "safe", ...scope })
      }) as NextRequest
    );

  beforeEach(() => {
    mocks.mutateOperatingMode.mockReset();
    mocks.mutateOperatingMode.mockResolvedValue({ kind: "ok", data: { status: "executed" } });
  });

  it.each([
    [{ workspaceId: 7 }, "Workspace scope must be a string."],
    [{ workspaceId: ["ws_body"] }, "Workspace scope must be a string."],
    [{ projectId: false }, "Project scope must be a string."]
  ] as const)("refuses %j with 400 instead of changing the mode in the cookie scope", async (scope, error) => {
    const response = await change(scope);

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error } });
    expect(mocks.mutateOperatingMode).not.toHaveBeenCalled();
  });

  it("still reads a null body scope as absent and changes the mode in the cookie scope", async () => {
    const response = await change({ workspaceId: null, projectId: null });

    expect(response.status).toBe(200);
    expect(mocks.mutateOperatingMode).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_cookie", projectId: "proj_cookie", action: "set", targetScope: "project" })
    );
  });
});
