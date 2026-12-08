import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/skills/actions/route";

// M5 regression: the skill-action POST handler used a bare `await request.json()` with no try/catch
// and no size bound. An empty/malformed body rejected uncaught (HTTP 500 instead of a clean 400) and
// an unbounded body was buffered+parsed. The fix routes the body through readBoundedJsonBody, which
// short-circuits BEFORE the DAO, so these cases need no Supabase env or DAO stubbing.

function request(body: string | undefined): NextRequest {
  return new Request("http://localhost/api/skills/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body
  }) as NextRequest;
}

beforeEach(() => {
  vi.stubEnv("SERAI_FORCE_DEMO", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/api/skills/actions bounded body handling", () => {
  it("returns 400 (not 500 / uncaught throw) for an empty body", async () => {
    const res = await POST(request(""));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ kind: "error" });
  });

  it("returns 400 invalid_json for a malformed body instead of throwing", async () => {
    const res = await POST(request("{not valid json"));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: "invalid_json" });
  });

  it("returns 413 for a body larger than the 64 KB bound", async () => {
    const huge = JSON.stringify({
      skillId: "skill_x",
      action: "archive",
      draftContent: "x".repeat(70 * 1024)
    });
    const res = await POST(request(huge));
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({ error: "payload_too_large" });
  });

  it("still processes a valid in-bounds body (does not over-block)", async () => {
    // No Supabase env in this unit context, so the demo DAO records the action and returns 201.
    const res = await POST(request(JSON.stringify({ skillId: "skill_repo_skeleton_completion", action: "archive" })));
    expect(res.status).toBe(201);
  });
});
