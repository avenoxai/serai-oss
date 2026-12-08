import type { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// L10 regression: the non-WebAuthError catch in /api/graph/snapshot returned
// `{ error: (error as Error).message }` — raw PostgREST/Postgres text (table/column/constraint/
// SQLSTATE/RLS). Store hydration runs BEFORE viewer authorization, so any authenticated caller
// could trigger a hydration error and read raw backend internals. The fix logs server-side and
// returns a generic message, mirroring documents/route.ts.

const { snapshotMock } = vi.hoisted(() => ({ snapshotMock: vi.fn() }));
vi.mock("../lib/dao/graph", () => ({
  graphSnapshotRecord: (...args: unknown[]) => snapshotMock(...args)
}));

import { GET } from "../app/api/graph/snapshot/route";

function request(): NextRequest {
  return new Request("http://localhost/api/graph/snapshot?workspaceId=ws&projectId=proj") as NextRequest;
}

describe("/api/graph/snapshot backend-error sanitization", () => {
  afterEach(() => {
    snapshotMock.mockReset();
    vi.restoreAllMocks();
  });

  it("does not reflect raw store/SQL error text to the client", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    snapshotMock.mockRejectedValueOnce(
      new Error("permission denied for table tool_call_receipts (SQLSTATE 42501)")
    );

    const res = await GET(request());
    const raw = JSON.stringify(await res.json());

    expect(raw).not.toContain("SQLSTATE");
    expect(raw).not.toContain("42501");
    expect(raw).not.toContain("permission denied");
    expect(raw).not.toContain("tool_call_receipts");
  });

  it("returns the generic message with a 400 status", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    snapshotMock.mockRejectedValueOnce(new Error('relation "public.agents" does not exist'));

    const res = await GET(request());

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Request failed." });
  });

  it("logs the raw error server-side so debuggability is preserved", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    snapshotMock.mockRejectedValueOnce(new Error("permission denied for table tool_call_receipts"));

    await GET(request());

    expect(errorSpy).toHaveBeenCalledOnce();
  });
});
