import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const pageMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/dao/graph", async () => {
  const actual = await vi.importActual<typeof import("../lib/dao/graph")>("../lib/dao/graph");
  return { ...actual, graphVersionHeadPageRecord: (...args: unknown[]) => pageMock(...args) };
});

import { WebAuthError } from "../lib/actor-auth";
import { GraphVersionHeadPageError } from "../lib/dao/graph";
import { GraphVersionHeadCursorError } from "../lib/graph/version-head-cursor";
import { GET } from "../app/api/graph/version-heads/route";

const validUrl = "http://localhost/api/graph/version-heads?workspaceId=ws&projectId=proj&cursor=opaque-cursor-token";
const request = (url = validUrl, signal?: AbortSignal) => new Request(url, { signal }) as NextRequest;

describe("/api/graph/version-heads", () => {
  beforeEach(() => pageMock.mockReset());

  it("returns only the continuation page envelope", async () => {
    const page = {
      resourceVersionHeads: {},
      resourceVersionHeadsAuthority: { status: "complete", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: false },
      resourceVersionHeadsContinuation: { status: "complete" }
    };
    pageMock.mockResolvedValue(page);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(pageMock).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws", projectId: "proj", cursor: "opaque-cursor-token" }));
  });

  it("requires explicit workspace, project and cursor selectors", async () => {
    const response = await GET(request("http://localhost/api/graph/version-heads?projectId=proj&cursor=x"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_continuation" });
    expect(pageMock).not.toHaveBeenCalled();
  });

  it.each([
    ["cursor", 400, "invalid_continuation"],
    ["unauthenticated", 401, "Authentication required."],
    ["forbidden", 403, "Denied."],
    ["stale", 409, "stale_continuation"],
    ["unavailable", 503, "continuation_temporarily_unavailable"]
  ])("maps bounded continuation failures without backend detail", async (kind, status, message) => {
    pageMock.mockImplementationOnce(async () => {
      if (kind === "cursor") throw new GraphVersionHeadCursorError();
      if (kind === "unauthenticated") throw new WebAuthError(401, "Authentication required.");
      if (kind === "forbidden") throw new WebAuthError(403, "Denied.");
      throw new GraphVersionHeadPageError(kind as "stale" | "unavailable");
    });
    const response = await GET(request());
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: message });
    expect(response.headers.get("Retry-After")).toBe(status === 503 ? "1" : null);
  });

  it("sanitizes unexpected dependency failures and marks the 503 retryable", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    pageMock.mockRejectedValueOnce(new Error("private backend detail"));

    const response = await GET(request());

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await response.json()).toEqual({ error: "continuation_temporarily_unavailable" });
    expect(consoleError).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  it("passes request cancellation through and returns a generic cancelled response", async () => {
    pageMock.mockImplementationOnce(async () => { throw new DOMException("private backend detail", "AbortError"); });
    const response = await GET(request());
    expect(response.status).toBe(499);
    expect(await response.json()).toEqual({ error: "request_cancelled" });
  });
});
