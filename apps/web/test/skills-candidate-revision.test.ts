import { createClient } from "@supabase/supabase-js";
import { createDemoDataset } from "@serai/core";
import { describe, expect, it } from "vitest";
import { updateSkillCandidate } from "../lib/dao/skills-persistence";
import { SKILL_CANDIDATE_CONFLICT_MESSAGE, skillCandidateWriteConflict } from "../lib/dao/skill-candidate-revision";

describe("dashboard candidate compare-and-set", () => {
  it("sends the read revision and workspace in the same real Supabase UPDATE", async () => {
    const requests: URL[] = [];
    const client = createClient("https://fixture.invalid", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (input) => {
        // Stop at the transport boundary. No database, response or core primitive is mocked.
        requests.push(new URL(input instanceof Request ? input.url : String(input)));
        throw new Error("Fixture transport is offline.");
      } }
    });
    const candidate = createDemoDataset().skills[0]!;
    const result = await updateSkillCandidate(client, { workspaceId: candidate.workspaceId, ownerId: "user_taha", workspaceName: "Fixture" }, candidate, { expectedRevision: 7 });
    expect(result).toHaveProperty("error");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get("workspace_id")).toBe(`eq.${candidate.workspaceId}`);
    expect(requests[0]!.searchParams.get("id")).toBe(`eq.${candidate.id}`);
    expect(requests[0]!.searchParams.get("revision")).toBe("eq.7");
  });

  it.each([undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "refuses an unavailable or invalid revision %s before constructing a request", async (revision) => {
      let requested = false;
      const client = createClient("https://fixture.invalid", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: async () => { requested = true; throw new Error("offline"); } }
      });
      const candidate = createDemoDataset().skills[0]!;
      const result = await updateSkillCandidate(client, { workspaceId: candidate.workspaceId, ownerId: "user_taha", workspaceName: "Fixture" }, candidate, { expectedRevision: revision as number });
      expect(result).toMatchObject({ error: "Skill candidate row revision is unavailable.", status: 503 });
      expect(requested).toBe(false);
    }
  );

  it("maps zero-row conflicts to fixed public copy without echoing backend details", () => {
    expect(skillCandidateWriteConflict({ code: "PGRST116" }, false))
      .toEqual({ error: SKILL_CANDIDATE_CONFLICT_MESSAGE, status: 409 });
    expect(skillCandidateWriteConflict(null, false))
      .toEqual({ error: SKILL_CANDIDATE_CONFLICT_MESSAGE, status: 409 });
    expect(skillCandidateWriteConflict(null, true)).toBeUndefined();
    expect(skillCandidateWriteConflict({ code: "42P01" }, false)).toBeUndefined();
  });
});
