import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/dao/agents", () => ({
  getAgentsDashboard: vi.fn()
}));

import { GET as getAgents } from "../app/api/agents/route";
import { getAgentsDashboard } from "../lib/dao/agents";

function getReq(): Request {
  return new Request("http://localhost/api/agents?workspaceId=ws_demo");
}

describe("/api/agents error mapping", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.clearAllMocks();
  });

  it("maps an unexpected agents DAO failure to a static 503 without echoing raw backend details", async () => {
    vi.mocked(getAgentsDashboard).mockResolvedValue({
      kind: "error",
      message: "PostgREST failed: permission denied for relation agent_enrollments; service key sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
    });

    const response = await getAgents(getReq());

    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Failed to load connected agents.");
    expect(body.error).not.toContain("PostgREST");
    expect(body.error).not.toContain("agent_enrollments");
    expect(body.error).not.toContain("sk-FAKE");
    expect(consoleError).toHaveBeenCalledWith("[agents] failed", {
      name: "string",
      message: expect.stringContaining("permission denied for relation agent_enrollments")
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("preserves the authentication-required domain message", async () => {
    vi.mocked(getAgentsDashboard).mockResolvedValue({ kind: "error", message: "Authentication required." });

    const response = await getAgents(getReq());

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("Authentication required.");
    expect(consoleError).not.toHaveBeenCalled();
  });
});
