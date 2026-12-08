import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";
import { resetDbClientForTesting } from "../lib/db";
import { GET as getSkills, POST as postSkill } from "../app/api/skills/route";
import { POST as postSkillReview } from "../app/api/skills/reviews/route";
import { POST as postSkillCuration } from "../app/api/skills/curation/route";
import { POST as postSkillDismiss } from "../app/api/skills/dismiss/route";
import { POST as postSkillAction } from "../app/api/skills/actions/route";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO"
];

function request(url: string, body?: unknown): NextRequest {
  return new Request(url, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined
  }) as NextRequest;
}

describe("apps/web /api/skills", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
    resetDbClientForTesting();
  });

  it("GET returns the demo dashboard when Supabase env is absent", async () => {
    const response = await getSkills(request("http://localhost/api/skills"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.kind).toBe("demo");
    expect(body.data.source).toBe("demo");
    expect(body.data.skills.length).toBeGreaterThan(0);
  });

  it("GET clamps public skill dashboard lists", async () => {
    const response = await getSkills(request("http://localhost/api/skills?limit=1"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.skills.length).toBeLessThanOrEqual(1);
    expect(body.data.forgeClusters.length).toBeLessThanOrEqual(1);
    expect(body.data.curationActions.length).toBeLessThanOrEqual(1);
  });

  it("POST rejects standalone dashboard skill creation", async () => {
    const response = await postSkill();
    expect(response.status).toBe(405);
    const body = await response.json();
    expect(body).toMatchObject({ kind: "error" });
    expect(body.message).toMatch(/standalone dashboard skill creation is disabled/i);
  });
});

describe("apps/web /api/skills action routes", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
    resetDbClientForTesting();
  });

  it("records a demo Skill Forge review with a recommendation but no candidate", async () => {
    const response = await postSkillReview(
      request("http://localhost/api/skills/reviews", {
        loadedSkillNames: ["serai-skill-forge"],
        workflowSummary: "The dashboard requested a candidate review.",
        explicitHumanRequest: true
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.kind).toBe("demo");
    expect(body.result.evaluation.decision.shouldCreateCandidate).toBe(true);
    expect(body.result.evaluation.recommendation.verdict).toBeNull();
    expect(body.result.evaluation.candidate).toBeUndefined();
  });

  it("dismisses a demo Skill Forge recommendation through feedback tuning", async () => {
    const response = await postSkillDismiss(
      request("http://localhost/api/skills/dismiss", {
        recommendationId: "cluster_forge_repeat",
        reason: "ignored-dashboard"
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.kind).toBe("demo");
    expect(body.result.dismissed).toBe(true);
    expect(body.result.feedback.verdict).toBe("ignored");
  });

  it("attributes dismissal feedback to the cluster's dominant signal, not a hardcoded tool-sequence", async () => {
    // cluster_forge_duplicate declares ["loaded-skill-used", "tool-sequence", "receipt-threshold"].
    const response = await postSkillDismiss(
      request("http://localhost/api/skills/dismiss", {
        recommendationId: "cluster_forge_duplicate",
        reason: "ignored-dashboard"
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.result.dismissed).toBe(true);
    expect(body.result.feedback.signalKind).toBe("loaded-skill-used");
  });

  it("honors an explicit, valid signalKind on the dismissal", async () => {
    const response = await postSkillDismiss(
      request("http://localhost/api/skills/dismiss", {
        recommendationId: "cluster_forge_duplicate",
        reason: "ignored-dashboard",
        signalKind: "error-recovery"
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.result.feedback.signalKind).toBe("error-recovery");
  });

  it("ignores an invalid signalKind and falls back to the cluster's dominant signal", async () => {
    const response = await postSkillDismiss(
      request("http://localhost/api/skills/dismiss", {
        recommendationId: "cluster_forge_duplicate",
        reason: "ignored-dashboard",
        signalKind: "not-a-real-signal"
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.result.feedback.signalKind).toBe("loaded-skill-used");
  });

  it("rejects a demo Skill Forge recommendation dismissal outside the scoped cluster list", async () => {
    const response = await postSkillDismiss(
      request("http://localhost/api/skills/dismiss", {
        recommendationId: "cluster_forge_missing",
        reason: "ignored-dashboard"
      })
    );
    expect(response.status).toBe(404);
    const body = await response.json();
    // The submitted id is caller-supplied and is not reflected back; the refusal is identified by
    // its stable code (see skills-not-found-no-echo.test.ts for the hostile-id matrix).
    expect(body).toEqual({
      kind: "error",
      message: "Recommendation was not found in this scope.",
      status: 404,
      errorOrigin: "intentional",
      code: "recommendation_not_found"
    });
    expect(JSON.stringify(body)).not.toContain("cluster_forge_missing");
  });

  it("records demo candidate curation actions without minting new skills", async () => {
    const response = await postSkillAction(
      request("http://localhost/api/skills/actions", {
        skillId: "skill_repo_skeleton_completion",
        action: "archive"
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.kind).toBe("demo");
    expect(body.result).toMatchObject({ action: "archive", skillId: "skill_repo_skeleton_completion" });
  });

  it("rejects primary delete actions while keeping restore available", async () => {
    const rejected = await postSkillAction(
      request("http://localhost/api/skills/actions", {
        skillId: "skill_repo_skeleton_completion",
        action: "delete"
      })
    );
    expect(rejected.status).toBe(400);

    const restored = await postSkillAction(
      request("http://localhost/api/skills/actions", {
        skillId: "skill_repo_skeleton_completion",
        action: "restore"
      })
    );
    expect(restored.status).toBe(201);
    const body = await restored.json();
    expect(body.result).toMatchObject({ action: "restore", skillId: "skill_repo_skeleton_completion" });
  });

  it("records a demo curation plan", async () => {
    const response = await postSkillCuration(
      request("http://localhost/api/skills/curation", {
        staleAfterDays: 30,
        archiveAfterDays: 90
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.kind).toBe("demo");
    expect(body.result.plan.policy).toMatchObject({
      staleAfterDays: 30,
      archiveAfterDays: 90,
      deleteNeverAutomatic: true
    });
  });
});
