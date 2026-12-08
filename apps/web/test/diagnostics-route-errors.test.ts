import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/dao/diagnostics", () => ({
  diagnosticsRecord: vi.fn()
}));

import { POST as postDiagnostics } from "../app/api/diagnostics/route";
import { WebAuthError } from "../lib/actor-auth";
import { diagnosticsRecord } from "../lib/dao/diagnostics";

function postReq(): NextRequest {
  return new Request("http://localhost/api/diagnostics", { method: "POST" }) as NextRequest;
}

describe("/api/diagnostics error mapping", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.clearAllMocks();
  });

  it("maps an unexpected diagnostics failure to a static 500 without echoing raw backend details", async () => {
    vi.mocked(diagnosticsRecord).mockRejectedValue(
      new Error("PostgREST failed: relation agent_enrollments missing; service key sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx")
    );

    const response = await postDiagnostics(postReq());

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Failed to generate diagnostics bundle.");
    expect(body.error).not.toContain("PostgREST");
    expect(body.error).not.toContain("agent_enrollments");
    expect(body.error).not.toContain("sk-FAKE");
    expect(consoleError).toHaveBeenCalledWith("[diagnostics] failed", {
      name: "Error",
      message: expect.stringContaining("relation agent_enrollments missing")
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("preserves WebAuthError status and domain message", async () => {
    vi.mocked(diagnosticsRecord).mockRejectedValue(new WebAuthError(403, "This action requires a write-capable role."));

    const response = await postDiagnostics(postReq());

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("This action requires a write-capable role.");
    expect(consoleError).not.toHaveBeenCalled();
  });
});
