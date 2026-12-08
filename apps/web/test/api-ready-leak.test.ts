import { afterEach, describe, expect, it, vi } from "vitest";

// L21 regression: /api/ready is unauthenticated and returned pingDb()'s result verbatim. On the
// ordinary query-error path the database message is raw Supabase/PostgREST text, leaking backend
// internals (table/column/SQLSTATE/RLS) to anyone hitting the readiness probe. The fix sanitizes
// only backend-marker messages while leaving benign transport errors surfaced.

vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  pingDb: vi.fn(),
  resolveDbProbeTimeoutMs: () => 5000
}));

import { GET } from "../app/api/ready/route";
import { pingDb } from "@/lib/db";

const mockedPing = vi.mocked(pingDb);

describe("/api/ready unauthenticated backend-error sanitization", () => {
  afterEach(() => {
    mockedPing.mockReset();
    vi.restoreAllMocks();
  });

  it("does not echo raw backend error text to an unauthenticated caller", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPing.mockResolvedValue({
      kind: "error",
      url: "https://x.supabase.co",
      message: "permission denied for table workspaces (SQLSTATE 42501)",
      latencyMs: 1
    });

    const res = await GET();
    expect(res.status).toBe(503);

    const raw = JSON.stringify(await res.json());
    expect(raw).not.toContain("permission denied");
    expect(raw).not.toContain("SQLSTATE");
    expect(raw).not.toContain("42501");
    expect(raw).not.toContain("workspaces");
  });

  it("replaces the backend message with a static probe-failure string", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPing.mockResolvedValue({
      kind: "error",
      url: "https://x.supabase.co",
      message: 'relation "public.workspaces" does not exist',
      latencyMs: 3
    });

    const body = (await (await GET()).json()) as { checks: { database: { message: string } } };
    expect(body.checks.database.message).toBe("database probe failed");
  });

  it("still surfaces a benign transport error (ECONNREFUSED) as-is on a 503", async () => {
    mockedPing.mockResolvedValue({ kind: "error", url: "https://x.supabase.co", message: "ECONNREFUSED", latencyMs: 2 });

    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; checks: { database: { message: string } } };
    expect(body.status).toBe("not_ready");
    expect(body.checks.database.message).toBe("ECONNREFUSED");
  });
});
