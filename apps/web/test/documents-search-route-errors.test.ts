import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/dao/documents", () => ({
  searchDocumentsForViewer: vi.fn()
}));

import { searchDocumentsForViewer } from "../lib/dao/documents";
import { GET as getSearch } from "../app/api/documents/search/route";
import { WebAuthError } from "../lib/actor-auth";

function getReq(qs: string): NextRequest {
  return new Request(`http://localhost/api/documents/search?${qs}`) as NextRequest;
}

describe("/api/documents/search error mapping", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.clearAllMocks();
  });

  it("maps an unexpected backend fault to a static 500 without echoing the raw message", async () => {
    vi.mocked(searchDocumentsForViewer).mockRejectedValue(
      new Error("PostgREST failed: relation document_embeddings missing; service key sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx")
    );

    const res = await getSearch(getReq("workspaceId=ws_demo&q=alpha"));

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Failed to search documents.");
    expect(body.error).not.toContain("PostgREST");
    expect(body.error).not.toContain("sk-FAKE");
    expect(consoleError).toHaveBeenCalledWith("[documents_search] failed", {
      name: "Error",
      message: expect.stringContaining("relation document_embeddings missing")
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("still maps WebAuthError to its own status and domain message", async () => {
    vi.mocked(searchDocumentsForViewer).mockRejectedValue(new WebAuthError(401, "Authentication required."));

    const res = await getSearch(getReq("workspaceId=ws_demo&q=alpha"));

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("Authentication required.");
    expect(consoleError).not.toHaveBeenCalled();
  });
});
