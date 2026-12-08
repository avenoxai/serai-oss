import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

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
  isSkillSignalKind: (value: unknown) => typeof value === "string" && value === "loaded-skill-used"
}));

import { POST as postSkillImprovementDecision } from "../app/api/skills/improvements/[id]/decision/route";

const dashboard = {
  skills: [],
  forgeClusters: [],
  skillImprovements: [],
  skillImprovementInbox: [],
  curationActions: []
};

function request(url: string, body?: unknown): NextRequest {
  return new Request(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  }) as NextRequest;
}

describe("/api/skills route active-scope handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listSkillDashboard.mockResolvedValue({ kind: "ok", data: dashboard });
    mocks.recordSkillCandidateAction.mockResolvedValue({ kind: "ok", result: {}, dashboard });
    mocks.recordSkillCurationRun.mockResolvedValue({ kind: "ok", result: {}, dashboard });
    mocks.recordSkillForgeReview.mockResolvedValue({ kind: "ok", result: {}, dashboard });
    mocks.decideSkillImprovement.mockResolvedValue({ kind: "ok", result: {}, dashboard });
    mocks.recordSkillRecommendationDismissal.mockResolvedValue({ kind: "ok", result: {}, dashboard });
  });

  it("GET passes active request scope cookies to the dashboard DAO", async () => {
    const { GET } = await import("../app/api/skills/route");

    const response = await GET(request("http://localhost/api/skills"));

    expect(response.status).toBe(200);
    expect(mocks.listSkillDashboard).toHaveBeenCalledWith({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos"
    });
  });

  it("review POST passes active request scope cookies when body scope is omitted", async () => {
    const { POST } = await import("../app/api/skills/reviews/route");

    const response = await POST(request("http://localhost/api/skills/reviews", { task: "review" }));

    expect(response.status).toBe(201);
    expect(mocks.recordSkillForgeReview).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_demo", projectId: "proj_avenoxos" })
    );
  });

  it("review POST keeps active request scope cookies for non-object JSON input", async () => {
    const { POST } = await import("../app/api/skills/reviews/route");

    const response = await POST(request("http://localhost/api/skills/reviews", []));

    expect(response.status).toBe(201);
    expect(mocks.recordSkillForgeReview).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_demo", projectId: "proj_avenoxos" })
    );
  });

  it("dismiss POST rejects body scope that disagrees with active request scope", async () => {
    const { POST } = await import("../app/api/skills/dismiss/route");

    const response = await POST(
      request("http://localhost/api/skills/dismiss", {
        workspaceId: "ws_other",
        recommendationId: "cluster_forge_repeat",
        reason: "ignored-dashboard"
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ kind: "error", message: "Workspace scope mismatch." });
    expect(mocks.recordSkillRecommendationDismissal).not.toHaveBeenCalled();
  });

  it("action POST passes active request scope cookies when body scope is omitted", async () => {
    const { POST } = await import("../app/api/skills/actions/route");

    const response = await POST(
      request("http://localhost/api/skills/actions", {
        skillId: "skill_repo_skeleton_completion",
        action: "archive"
      })
    );

    expect(response.status).toBe(201);
    expect(mocks.recordSkillCandidateAction).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_demo", projectId: "proj_avenoxos" })
    );
  });

  it("curation POST passes active request scope cookies when body scope is omitted", async () => {
    const { POST } = await import("../app/api/skills/curation/route");

    const response = await POST(request("http://localhost/api/skills/curation", { staleAfterDays: 30 }));

    expect(response.status).toBe(201);
    expect(mocks.recordSkillCurationRun).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_demo", projectId: "proj_avenoxos" })
    );
  });

  it("curation POST keeps active request scope cookies for non-object JSON input", async () => {
    const { POST } = await import("../app/api/skills/curation/route");

    const response = await POST(request("http://localhost/api/skills/curation", []));

    expect(response.status).toBe(201);
    expect(mocks.recordSkillCurationRun).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_demo", projectId: "proj_avenoxos" })
    );
  });

  it.each([
    { staleAfterDays: 0 },
    { staleAfterDays: -1 },
    { staleAfterDays: "-7" },
    { archiveAfterDays: 0 },
    { staleAfterDays: 30, archiveAfterDays: -90 }
  ])("curation POST answers 400 without planning for a non-positive window %j", async (body) => {
    const { POST } = await import("../app/api/skills/curation/route");

    const response = await POST(request("http://localhost/api/skills/curation", body));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      kind: "error",
      message: "staleAfterDays and archiveAfterDays must be positive numbers of days."
    });
    expect(mocks.recordSkillCurationRun).not.toHaveBeenCalled();
  });

  it("curation POST passes a positive fractional window through unchanged", async () => {
    const { POST } = await import("../app/api/skills/curation/route");

    const response = await POST(request("http://localhost/api/skills/curation", { staleAfterDays: 0.5, archiveAfterDays: "7" }));

    expect(response.status).toBe(201);
    expect(mocks.recordSkillCurationRun).toHaveBeenCalledWith(expect.objectContaining({ staleAfterDays: 0.5, archiveAfterDays: 7 }));
  });

  it("improvement decision POST passes active request scope cookies when body scope is omitted", async () => {

    const response = await postSkillImprovementDecision(
      request("http://localhost/api/skills/improvements/improve_1/decision", {
        resolution: "resolved"
      }),
      { params: Promise.resolve({ id: "improve_1" }) }
    );

    expect(response.status).toBe(201);
    expect(mocks.decideSkillImprovement).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        improvementId: "improve_1",
        resolution: "resolved"
      })
    );
  });

  it("improvement decision POST rejects body scope that disagrees with active request scope", async () => {

    const response = await postSkillImprovementDecision(
      request("http://localhost/api/skills/improvements/improve_1/decision", {
        workspaceId: "ws_other",
        resolution: "resolved"
      }),
      { params: Promise.resolve({ id: "improve_1" }) }
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ kind: "error", message: "Workspace scope mismatch." });
    expect(mocks.decideSkillImprovement).not.toHaveBeenCalled();
  });

  it("improvement dismissal POST requires a reason before calling the DAO", async () => {

    const response = await postSkillImprovementDecision(
      request("http://localhost/api/skills/improvements/improve_1/decision", {
        resolution: "dismissed",
        reason: " "
      }),
      { params: Promise.resolve({ id: "improve_1" }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ kind: "error", message: "Dismissal requires a reason." });
    expect(mocks.decideSkillImprovement).not.toHaveBeenCalled();
  });
});

describe("/api/skills mutation routes with a non-string body scope", () => {
  const routes = {
    actions: {
      load: () => import("../app/api/skills/actions/route").then((mod) => mod.POST),
      body: { skillId: "skill_repo_skeleton_completion", action: "archive" },
      dao: mocks.recordSkillCandidateAction
    },
    curation: {
      load: () => import("../app/api/skills/curation/route").then((mod) => mod.POST),
      body: { staleAfterDays: 30 },
      dao: mocks.recordSkillCurationRun
    },
    dismiss: {
      load: () => import("../app/api/skills/dismiss/route").then((mod) => mod.POST),
      body: { recommendationId: "cluster_forge_repeat", reason: "ignored-dashboard" },
      dao: mocks.recordSkillRecommendationDismissal
    },
    reviews: {
      load: () => import("../app/api/skills/reviews/route").then((mod) => mod.POST),
      body: { task: "review" },
      dao: mocks.recordSkillForgeReview
    },
    "improvements/improve_1/decision": {
      load: async () => (req: NextRequest) => postSkillImprovementDecision(req, { params: Promise.resolve({ id: "improve_1" }) }),
      body: { resolution: "resolved" },
      dao: mocks.decideSkillImprovement
    }
  } as const;
  const post = async (route: keyof typeof routes, scope: Record<string, unknown>) => {
    const handler = await routes[route].load();
    return handler(request(`http://localhost/api/skills/${route}`, { ...routes[route].body, ...scope }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const route of Object.values(routes)) route.dao.mockResolvedValue({ kind: "ok", result: {}, dashboard });
  });

  it.each([
    ["actions", { workspaceId: 7 }, "Workspace scope must be a string."],
    ["curation", { projectId: ["proj_body"] }, "Project scope must be a string."],
    ["dismiss", { workspaceId: { id: "ws_other" } }, "Workspace scope must be a string."],
    ["reviews", { projectId: false }, "Project scope must be a string."],
    ["improvements/improve_1/decision", { workspaceId: ["ws_other"] }, "Workspace scope must be a string."],
    ["improvements/improve_1/decision", { projectId: 7 }, "Project scope must be a string."]
  ] as const)("%s refuses %j with 400 instead of using the cookie scope", async (route, scope, message) => {
    const response = await post(route, scope);

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { kind: "error", message }
    });
    expect(routes[route].dao).not.toHaveBeenCalled();
  });

  // These three routes hand the raw body scope to the shared resolver with no pre-check of their
  // own, so the resolver's refusal is the only thing between a wrong-typed scope and the cookie
  // scope. Every non-string JSON type, in either field, must still end in the fixed 400.
  const resolverOnlyRoutes = ["curation", "dismiss", "improvements/improve_1/decision"] as const;
  const nonStringScopeValues = [7, 0, true, false, ["ws_demo"], [], { id: "ws_demo" }, {}] as const;
  it.each(
    resolverOnlyRoutes.flatMap((route) =>
      nonStringScopeValues.flatMap((value) => [
        [route, { workspaceId: value }, "Workspace scope must be a string."] as const,
        [route, { projectId: value }, "Project scope must be a string."] as const,
        // The workspace is checked first when both are wrong-typed.
        [route, { workspaceId: value, projectId: value }, "Workspace scope must be a string."] as const
      ])
    )
  )("%s refuses the wrong-typed scope %j through the resolver alone", async (route, scope, message) => {
    const response = await post(route, scope);

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { kind: "error", message }
    });
    expect(routes[route].dao).not.toHaveBeenCalled();
  });

  it.each(resolverOnlyRoutes)("%s still accepts a string body scope that agrees with the cookie scope", async (route) => {
    const response = await post(route, { workspaceId: " ws_demo ", projectId: "proj_avenoxos" });

    expect(response.status).toBe(201);
    expect(routes[route].dao).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_demo", projectId: "proj_avenoxos" })
    );
  });

  it.each(resolverOnlyRoutes)("%s still answers 409 for a string body scope that disagrees", async (route) => {
    const response = await post(route, { workspaceId: "ws_other" });

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 409,
      body: { kind: "error", message: "Workspace scope mismatch." }
    });
    expect(routes[route].dao).not.toHaveBeenCalled();
  });

  it.each(Object.keys(routes) as Array<keyof typeof routes>)(
    "%s still reads a null body scope as absent and uses the cookie scope",
    async (route) => {
      const response = await post(route, { workspaceId: null, projectId: null });

      expect(response.status).toBe(201);
      expect(routes[route].dao).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: "ws_demo", projectId: "proj_avenoxos" })
      );
    }
  );
});
