import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock only the two DAO functions the graph route calls so we can drive its catch-all error mapping.
// WebAuthError stays the REAL class (actor-auth is not mocked) so the route's instanceof check holds.
vi.mock("../lib/dao/documents", () => ({
  getDocumentGraph: vi.fn(),
  getDocumentLocalGraph: vi.fn()
}));

import { getDocumentGraph, getDocumentLocalGraph } from "../lib/dao/documents";
import { GET as getGraph } from "../app/api/documents/graph/route";
import { WebAuthError } from "../lib/actor-auth";

function getReq(qs: string): NextRequest {
  return new Request(`http://localhost/api/documents/graph?${qs}`) as NextRequest;
}

describe("/api/documents/graph error mapping", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.clearAllMocks());

  it("maps an unexpected store/config fault to a STATIC 500 (never echoes the raw message)", async () => {
    vi.mocked(getDocumentGraph).mockRejectedValue(
      new Error("Serai data-source misconfiguration: SUPABASE_SERVICE_ROLE_KEY=sk-leak")
    );
    const res = await getGraph(getReq("workspaceId=ws_demo"));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Failed to build the document graph.");
    // The internal message / any secret-shaped detail must NOT reach the client.
    expect(body.error).not.toContain("misconfiguration");
    expect(body.error).not.toContain("sk-leak");
  });

  it("still maps a WebAuthError to its own status (gating preserved)", async () => {
    vi.mocked(getDocumentGraph).mockRejectedValue(new WebAuthError(403, "Forbidden workspace."));
    const res = await getGraph(getReq("workspaceId=ws_demo"));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Forbidden workspace.");
  });

  it("applies the same static 500 on the local-graph branch", async () => {
    vi.mocked(getDocumentLocalGraph).mockRejectedValue(new Error("boom internal"));
    const res = await getGraph(getReq("local=1&focusDocumentId=doc_1&depth=2"));
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to build the document graph.");
  });
});
