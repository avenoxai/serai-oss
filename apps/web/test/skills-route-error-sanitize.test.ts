import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

// F-WEB-SKILL-RAW-ERROR-001: the /api/skills* routes must not echo a raw PostgREST/Postgres string
// to the browser. They funnel results through the clamp helpers (skill-dashboard-bounds.ts), which
// swap a backend error for a stable message and log the detail server-side. Prove it at the route.
const mocks = vi.hoisted(() => ({
  listSkillDashboard: vi.fn(),
  recordSkillCandidateAction: vi.fn(),
  recordSkillCurationRun: vi.fn(),
  recordSkillForgeReview: vi.fn(),
  decideSkillImprovement: vi.fn(),
  recordSkillRecommendationDismissal: vi.fn()
}));

vi.mock("../lib/dao/skills", () => ({
  SKILL_DASHBOARD_ROW_LIMIT: 500,
  listSkillDashboard: mocks.listSkillDashboard,
  recordSkillCandidateAction: mocks.recordSkillCandidateAction,
  recordSkillCurationRun: mocks.recordSkillCurationRun,
  recordSkillForgeReview: mocks.recordSkillForgeReview,
  decideSkillImprovement: mocks.decideSkillImprovement,
  recordSkillRecommendationDismissal: mocks.recordSkillRecommendationDismissal,
  isSkillSignalKind: (value: unknown) => typeof value === "string"
}));

import { POST as postSkillImprovementDecision } from "../app/api/skills/improvements/[id]/decision/route";

import { SKILL_BACKEND_ERROR_MESSAGE } from "../lib/skill-dashboard-bounds";

const RAW_DB_ERROR = "permission denied for table skill_candidates";

function request(url: string, body?: unknown): NextRequest {
  return new Request(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_serai"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  }) as NextRequest;
}

describe("/api/skills* routes sanitize raw backend errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GET /api/skills returns the sanitized message, not the raw PostgREST string", async () => {
    mocks.listSkillDashboard.mockResolvedValue({ kind: "error", message: RAW_DB_ERROR });
    const { GET } = await import("../app/api/skills/route");

    const response = await GET(request("http://localhost/api/skills"));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.message).toBe(SKILL_BACKEND_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain("skill_candidates");
    expect(console.error).toHaveBeenCalled();
  });

  it("POST /api/skills/actions sanitizes a raw 503 backend mutation error", async () => {
    mocks.recordSkillCandidateAction.mockResolvedValue({ kind: "error", message: RAW_DB_ERROR, status: 503 });
    const { POST } = await import("../app/api/skills/actions/route");

    const response = await POST(
      request("http://localhost/api/skills/actions", {
        skillId: "00000000-0000-4000-8000-000000000301",
        action: "approve",
        errorOrigin: "intentional"
      })
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.message).toBe(SKILL_BACKEND_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain("skill_candidates");
  });

  it.each([400, 403, 500])("sanitizes unclassified backend details at HTTP status %s", async (status) => {
    mocks.recordSkillCandidateAction.mockResolvedValue({ kind: "error", message: RAW_DB_ERROR, status });
    const { POST } = await import("../app/api/skills/actions/route");

    const response = await POST(
      request("http://localhost/api/skills/actions", {
        skillId: "00000000-0000-4000-8000-000000000301",
        action: "approve",
        errorOrigin: "intentional"
      })
    );
    const body = await response.json();

    expect(response.status).toBe(status);
    expect(body.message).toBe(SKILL_BACKEND_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain("skill_candidates");
    expect(mocks.recordSkillCandidateAction).toHaveBeenCalledWith(expect.not.objectContaining({ errorOrigin: "intentional" }));
  });

  it("preserves an intentional trust refusal that mentions SQL vocabulary", async () => {
    const refusal = "Approval refused: the skill body must not execute DROP TABLE statements.";
    mocks.recordSkillCandidateAction.mockResolvedValue({ kind: "error", message: refusal, status: 403, errorOrigin: "intentional" });
    const { POST } = await import("../app/api/skills/actions/route");

    const response = await POST(
      request("http://localhost/api/skills/actions", { skillId: "00000000-0000-4000-8000-000000000301", action: "approve" })
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.message).toBe(refusal);
  });

  it("sanitizes backend details even when their HTTP status is 4xx", async () => {
    mocks.recordSkillCandidateAction.mockResolvedValue({
      kind: "error",
      message: RAW_DB_ERROR,
      status: 403,
      errorOrigin: "backend"
    });
    const { POST } = await import("../app/api/skills/actions/route");

    const response = await POST(
      request("http://localhost/api/skills/actions", { skillId: "00000000-0000-4000-8000-000000000301", action: "approve" })
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.message).toBe(SKILL_BACKEND_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain("skill_candidates");
  });

  it("POST /api/skills/improvements/:id/decision sanitizes thrown backend errors", async () => {
    mocks.decideSkillImprovement.mockRejectedValue(new Error("permission denied for table skill_improvements"));

    const response = await postSkillImprovementDecision(
      request("http://localhost/api/skills/improvements/improve_1/decision", {
        resolution: "dismissed",
        reason: "not actionable"
      }),
      { params: Promise.resolve({ id: "improve_1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.message).toBe(SKILL_BACKEND_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain("skill_improvements");
    expect(console.error).toHaveBeenCalled();
  });

  it("still surfaces intentional validation errors verbatim (not over-sanitized)", async () => {
    // A 400 validation rejection never reaches the DAO clamp with a backend string; the route's own
    // guard returns it. Confirm the sanitizer does not clobber it.
    const { POST } = await import("../app/api/skills/actions/route");
    const response = await POST(request("http://localhost/api/skills/actions", { action: "approve" }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.message).toMatch(/skillId and action are required/i);
  });
});
