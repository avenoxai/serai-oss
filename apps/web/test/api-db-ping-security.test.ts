import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({
  pingDb: vi.fn()
}));

import { GET } from "../app/api/db/ping/route";
import { pingDb } from "@/lib/db";

const mockedPing = vi.mocked(pingDb);

describe("/api/db/ping public response", () => {
  afterEach(() => {
    mockedPing.mockReset();
    vi.restoreAllMocks();
  });

  it("does not expose the database URL or tenant cardinality", async () => {
    mockedPing.mockResolvedValue({
      kind: "ok",
      url: "https://secret-project.supabase.co",
      // Collision-proof on purpose — see the note in api-ready-security.test.ts. A two-digit
      // count makes `not.toContain(...)` a clock-dependent assertion rather than a leak check.
      workspaceCount: 424242,
      latencyMs: 12
    });

    const response = await GET();
    const raw = JSON.stringify(await response.json());

    expect(response.status).toBe(200);
    expect(raw).not.toContain("secret-project");
    expect(raw).not.toContain("workspaceCount");
    expect(raw).not.toContain("424242");
    expect(raw).toContain('"kind":"ok"');
  });

  it("does not expose raw backend error details", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPing.mockResolvedValue({
      kind: "error",
      url: "https://secret-project.supabase.co",
      message: 'permission denied for table "workspaces" (SQLSTATE 42501)',
      latencyMs: 9
    });

    const response = await GET();
    const raw = JSON.stringify(await response.json());

    expect(response.status).toBe(503);
    expect(raw).not.toContain("secret-project");
    expect(raw).not.toContain("permission denied");
    expect(raw).not.toContain("workspaces");
    expect(raw).not.toContain("42501");
    expect(raw).toContain("database probe failed");
  });

  it("fails closed with a static response when client initialization throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPing.mockRejectedValue(new Error("service-role split-brain at secret-project.supabase.co"));

    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ kind: "error", message: "database probe failed", latencyMs: 0 });
  });
});
