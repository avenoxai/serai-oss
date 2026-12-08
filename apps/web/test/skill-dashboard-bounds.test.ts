import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SkillDashboardData } from "../lib/dao/skills";
import { SKILL_DASHBOARD_ROW_LIMIT } from "../lib/dao/skills";
import {
  SKILL_BACKEND_ERROR_MESSAGE,
  clampSkillDashboardData,
  clampSkillDashboardResult,
  clampSkillMutationResult,
  skillDashboardLimit
} from "../lib/skill-dashboard-bounds";

describe("skillDashboardLimit", () => {
  it("derives the public request clamp from the DAO row cap", () => {
    const request = new Request("http://localhost/api/skills?limit=1000");

    expect(skillDashboardLimit(request)).toBe(SKILL_DASHBOARD_ROW_LIMIT);
  });
});

// F-WEB-SKILL-RAW-ERROR-001: the /api/skills* routes funnel every result through these clamp
// helpers, so this is where a raw PostgREST/Postgres string must be swapped for a stable message
// (and logged server-side) before it can reach the browser.
describe("skill error sanitization at the API boundary", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const emptyDashboard = {
    skills: [],
    forgeClusters: [],
    skillImprovements: [],
    skillImprovementInbox: [],
    curationActions: []
  } as unknown as SkillDashboardData;

  it("sanitizes a raw PostgREST/Postgres dashboard read error and logs the detail", () => {
    const raw = "permission denied for table skill_candidates";
    const result = clampSkillDashboardResult({ kind: "error", message: raw }, 200);

    expect(result).toEqual({ kind: "error", message: SKILL_BACKEND_ERROR_MESSAGE });
    if (result.kind === "error") expect(result.message).not.toContain("skill_candidates");
    expect(console.error).toHaveBeenCalledWith("[skills.dashboard] backend failure", expect.objectContaining({ message: raw }));
  });

  it("keeps a benign non-backend dashboard error message (e.g. Workspace not found.)", () => {
    const result = clampSkillDashboardResult({ kind: "error", message: "Workspace not found." }, 200);
    expect(result).toEqual({ kind: "error", message: "Workspace not found." });
  });

  it("sanitizes a 503 backend mutation error", () => {
    const result = clampSkillMutationResult({ kind: "error", message: "Failed to update skill candidate.", status: 503 }, 200);
    expect(result).toEqual({ kind: "error", message: SKILL_BACKEND_ERROR_MESSAGE, status: 503 });
  });

  it("preserves an intentional 4xx validation message on a mutation", () => {
    const result = clampSkillMutationResult({ kind: "error", message: "Dismissal requires a reason.", status: 400 }, 200);
    expect(result).toEqual({ kind: "error", message: "Dismissal requires a reason.", status: 400 });
  });

  it("sanitizes a raw backend string even when it arrives with a non-503 status", () => {
    const result = clampSkillMutationResult(
      { kind: "error", message: 'relation "public.skill_improvements" does not exist', status: 400 },
      200
    );
    expect(result).toEqual({ kind: "error", message: SKILL_BACKEND_ERROR_MESSAGE, status: 400 });
  });

  it.each([400, 403, 500])("sanitizes an unclassified dashboard backend error at status %s", (status) => {
    const raw = "SQLSTATE 42501: permission denied for table skill_candidates";
    const result = clampSkillDashboardResult({ kind: "error", message: raw, status }, 200);

    expect(result).toEqual({ kind: "error", message: SKILL_BACKEND_ERROR_MESSAGE, status });
    expect(console.error).toHaveBeenCalledWith("[skills.dashboard] backend failure", expect.objectContaining({ message: raw }));
  });

  it("sanitizes an explicitly backend-originated error even when it arrives with a non-503 status", () => {
    const result = clampSkillMutationResult(
      {
        kind: "error",
        message: 'relation "public.skill_improvements" does not exist',
        status: 400,
        errorOrigin: "backend"
      },
      200
    );
    expect(result).toEqual({
      kind: "error",
      message: SKILL_BACKEND_ERROR_MESSAGE,
      status: 400,
      errorOrigin: "backend"
    });
  });

  it.each([400, 403])("preserves explicitly intentional SQL vocabulary at status %s", (status) => {
    const error = {
      kind: "error" as const,
      message: "Skill refused: remove DROP TABLE statements and references to the restricted column or relation.",
      status,
      errorOrigin: "intentional" as const
    };

    expect(clampSkillMutationResult(error, 200)).toEqual(error);
    expect(clampSkillDashboardResult(error, 200)).toEqual(error);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([undefined, 400, 403, 503])("redacts arbitrary classified backend detail at status %s", (status) => {
    const error = {
      kind: "error" as const,
      message: "Connection to internal-service.example.invalid failed.",
      status,
      errorOrigin: "backend" as const
    };

    expect(clampSkillMutationResult(error, 200)).toEqual({ ...error, message: SKILL_BACKEND_ERROR_MESSAGE });
    expect(clampSkillDashboardResult(error, 200)).toEqual({ ...error, message: SKILL_BACKEND_ERROR_MESSAGE });
  });

  it("redacts a 503 even if its origin is marked intentional", () => {
    const error = { kind: "error" as const, message: "Unavailable.", status: 503, errorOrigin: "intentional" as const };

    expect(clampSkillMutationResult(error, 200)).toEqual({ ...error, message: SKILL_BACKEND_ERROR_MESSAGE });
    expect(clampSkillDashboardResult(error, 200)).toEqual({ ...error, message: SKILL_BACKEND_ERROR_MESSAGE });
  });

  it.each([undefined, 200, 500])("keeps conservative redaction for an intentional marker outside 4xx at status %s", (status) => {
    const error = {
      kind: "error" as const,
      message: 'relation "public.skill_improvements" does not exist',
      status,
      errorOrigin: "intentional" as const
    };

    expect(clampSkillMutationResult(error, 200)).toEqual({ ...error, message: SKILL_BACKEND_ERROR_MESSAGE });
    expect(clampSkillDashboardResult(error, 200)).toEqual({ ...error, message: SKILL_BACKEND_ERROR_MESSAGE });
  });

  it("does not touch the message on a successful result (only clamps the payload)", () => {
    const okDashboard = clampSkillDashboardResult({ kind: "ok", data: emptyDashboard }, 200);
    expect(okDashboard.kind).toBe("ok");
    const okMutation = clampSkillMutationResult({ kind: "ok", result: { done: true }, dashboard: emptyDashboard }, 200);
    expect(okMutation.kind).toBe("ok");
  });
});

// SKR-5 — defence in depth at the API boundary. `buildSkillDashboardFromRecords` is the choke point
// that quarantines the `bench-*` golden-corpus fixtures, but this clamp is the LAST seam every
// /api/skills* and /api/dashboards/skills response passes through. On 2026-09-05 bench rows were
// 46.5% of live skill_candidates, so a fixture must not reach an operator's dashboard even if a
// future DAO caller assembles SkillDashboardData some other way.
describe("clampSkillDashboardData — bench-fixture quarantine (SKR-5)", () => {
  function dashboardWithSkills(skills: Array<{ id: string; name: string }>): SkillDashboardData {
    return {
      skills,
      forgeClusters: [],
      skillImprovements: [],
      skillImprovementInbox: [],
      curationActions: []
    } as unknown as SkillDashboardData;
  }

  it("drops bench-prefixed rows and keeps real skills", () => {
    const clamped = clampSkillDashboardData(
      dashboardWithSkills([
        { id: "s1", name: "serai-memory" },
        { id: "s2", name: "bench-release-nightly" },
        { id: "s3", name: "example-export-skill" },
        { id: "s4", name: "bench-build-docs" }
      ]),
      200
    );
    expect(clamped.skills.map((row) => row.name)).toEqual(["serai-memory", "example-export-skill"]);
  });

  it("spends the row budget on real skills — bench rows never consume a slot", () => {
    const clamped = clampSkillDashboardData(
      dashboardWithSkills([
        { id: "s1", name: "bench-a" },
        { id: "s2", name: "bench-b" },
        { id: "s3", name: "real-one" },
        { id: "s4", name: "real-two" }
      ]),
      2
    );
    expect(clamped.skills.map((row) => row.name)).toEqual(["real-one", "real-two"]);
  });

  it("keeps a capitalised human name the machine namespace does not own", () => {
    const clamped = clampSkillDashboardData(dashboardWithSkills([{ id: "s1", name: "Bench-press-log" }]), 200);
    expect(clamped.skills.map((row) => row.name)).toEqual(["Bench-press-log"]);
  });

  it("leaves a bench-free payload byte-identical in row order and length", () => {
    const skills = [
      { id: "s1", name: "serai-memory" },
      { id: "s2", name: "example-export-skill" },
      { id: "s3", name: "exa-research" }
    ];
    const clamped = clampSkillDashboardData(dashboardWithSkills(skills), 200);
    expect(clamped.skills.map((row) => row.name)).toEqual(["serai-memory", "example-export-skill", "exa-research"]);
  });

  it("returns an empty catalog when every row is a bench fixture", () => {
    const clamped = clampSkillDashboardData(dashboardWithSkills([{ id: "s1", name: "bench-a" }]), 200);
    expect(clamped.skills).toEqual([]);
  });

  it("applies the same filter through clampSkillDashboardResult", () => {
    const result = clampSkillDashboardResult(
      { kind: "ok", data: dashboardWithSkills([{ id: "s1", name: "bench-a" }, { id: "s2", name: "real" }]) },
      200
    );
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(result.data.skills.map((row) => row.name)).toEqual(["real"]);
  });
});
