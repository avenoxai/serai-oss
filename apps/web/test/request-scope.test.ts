import { describe, expect, it } from "vitest";
import { scopeFromCookieHeader, scopeFromRequest } from "../lib/request-scope";

describe("active request scope", () => {
  it("reads active workspace and project cookies", () => {
    expect(scopeFromCookieHeader("serai_workspace_id=ws_cookie; serai_project_id=proj_cookie")).toEqual({
      workspaceId: "ws_cookie",
      projectId: "proj_cookie"
    });
  });

  it("lets explicit query params override active scope cookies", () => {
    const request = new Request("http://localhost/api/projects?workspaceId=ws_query&projectId=proj_query", {
      headers: {
        cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
      }
    });

    expect(scopeFromRequest(request)).toEqual({
      workspaceId: "ws_query",
      projectId: "proj_query"
    });
  });
});
