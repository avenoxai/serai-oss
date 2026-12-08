import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createSkillCandidate, getSkill, listSkills, listSkillSummaries } from "../src/skills.js";
import { findSkills, resolveSkillForUse } from "../src/skill-resolution.js";
import { resolveSkillSearchAnnPlan } from "../src/skill-search.js";
import { defaultSkillForgeEmbeddingProvider, skillForgeEmbeddingMetadata } from "../src/skill-forge.js";
import { createResourceMarking } from "../src/sharing.js";
import {
  hydrationSectionsForCliCommand,
  transientHydrationRetryOptionsForOperation
} from "../src/store.js";
import {
  SKILL_BODY_SELECT_COLUMNS,
  SKILL_LIST_SELECT_COLUMNS
} from "../src/supabase/repositories/skills.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function candidate(input: {
  id: string;
  name: string;
  description: string;
  body: string;
  useCount?: number;
}) {
  return createSkillCandidate({
    id: input.id,
    workspaceId: WS,
    projectId: PROJECT,
    name: input.name,
    description: input.description,
    triggerReason: input.description,
    draftContent: input.body,
    draftManifest: { version: "1.2.3" },
    status: "active",
    origin: "hub-provided"
  });
}

describe("lean skill discovery", () => {
  it("summarizes list rows without bodies while reporting version, provenance, and body bytes", () => {
    const skill = candidate({
      id: "skill_compact",
      name: "Compact Skill",
      description: "A deliberately long first line.\nA second line must not leak into the list.",
      body: "# Compact\n\nRun the compact procedure."
    });

    const dataset = createDemoDataset();
    dataset.skills = [skill];
    const [summary] = listSkillSummaries({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    });

    expect(summary).toMatchObject({
      id: "skill_compact",
      name: "Compact Skill",
      slug: "compact-skill",
      description: "A deliberately long first line.",
      version: "1.2.3",
      provenance: "hub-provided:hub-store",
      bodySize: Buffer.byteLength(skill.draftContent!, "utf8")
    });
    expect(summary).not.toHaveProperty("body");
  });

  it("pins the live list query to summary columns without body or embedding payloads", () => {
    expect(SKILL_LIST_SELECT_COLUMNS).toContain("name");
    expect(SKILL_LIST_SELECT_COLUMNS).toContain("description");
    expect(SKILL_LIST_SELECT_COLUMNS).toContain("actor_id");
    expect(SKILL_LIST_SELECT_COLUMNS).not.toContain("draft_content");
    expect(SKILL_LIST_SELECT_COLUMNS).not.toMatch(/(^|,)embedding(,|$)/);
    expect(SKILL_BODY_SELECT_COLUMNS).toContain("draft_content");
    expect(SKILL_BODY_SELECT_COLUMNS).toContain("actor_id");
    expect(SKILL_BODY_SELECT_COLUMNS).not.toMatch(/(^|,)embedding(,|$)/);
  });

  it("keeps discovery hydration lean and gives forge one bounded transient retry", () => {
    expect(hydrationSectionsForCliCommand("skill-list")).toEqual(["kernel", "resourceAudience"]);
    expect(hydrationSectionsForCliCommand("skill-get")).toEqual(["kernel", "skillUsage", "resourceAudience"]);
    expect(hydrationSectionsForCliCommand("skill-find")).toEqual(["kernel", "resourceAudience"]);
    expect(transientHydrationRetryOptionsForOperation({ command: "skill-forge" })).toMatchObject({
      retries: 1
    });
  });

  it.each([
    ["delegating work to codex", "serai-codex-fleet"],
    ["handling secrets in a doc", "serai-encryption-vault"]
  ])("finds installed workflow language %s in the top three", (query, expectedSlug) => {
    const dataset = createDemoDataset();
    dataset.skills = [
      candidate({
        id: "skill_codex_fleet",
        name: "serai-codex-fleet",
        description: "Delegate parallel work to Codex lanes and coordinate a fleet.",
        body: "# Fleet\n\nUse when delegating work to Codex."
      }),
      candidate({
        id: "skill_encryption_vault",
        name: "serai-encryption-vault",
        description: "Handle sensitive values and pasted secrets without leaking them into documents.",
        body: "# Vault\n\nUse vault references when handling secrets in a doc."
      }),
      candidate({
        id: "skill_documents",
        name: "serai-documents",
        description: "Create and edit general documents.",
        body: "# Documents\n\nEdit prose."
      })
    ];
    dataset.skillUsage = [];

    const results = findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query, limit: 3 });

    expect(results.slice(0, 3).map((result) => result.slug)).toContain(expectedSlug);
  });

  it("always ranks an exact slug substring ahead of generic body matches", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      candidate({
        id: "skill_codex_fleet",
        name: "serai-codex-fleet",
        description: "Fleet orchestration.",
        body: "# Fleet"
      }),
      candidate({
        id: "skill_popular",
        name: "Popular Delegation Guide",
        description: "Codex Codex Codex workflows.",
        body: "codex ".repeat(20)
      })
    ];
    dataset.skillUsage = [{
      id: "usage_popular",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: "skill_popular",
      name: "Popular Delegation Guide",
      origin: "agent",
      lifecycleState: "active",
      agentCreated: true,
      pinned: false,
      viewCount: 0,
      useCount: 100,
      patchCount: 0,
      outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0 },
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z"
    }];

    expect(findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "codex" })[0]?.slug)
      .toBe("serai-codex-fleet");
  });

  it("returns an ANN-only candidate that is absent from the hydrated skill window", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    const annOnly = candidate({
      id: "skill_ann_outside_snapshot",
      name: "Atlas Route Manual",
      description: "Coordinate maintainers across review lanes.",
      body: "# Atlas\n\nRoute work across stable owners."
    });

    expect(findSkills({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      query: "quasar reliquary zephyr",
      annCandidates: [annOnly]
    })).toContainEqual(expect.objectContaining({
      id: annOnly.id,
      basis: ["semantic"]
    }));
  });

  it("enforces seat-private audience on get, list, find, direct use, and ANN candidates", () => {
    const dataset = createDemoDataset();
    const privateSkill = candidate({
      id: "skill_private_operator_runbook",
      name: "Private Operator Runbook",
      description: "Owner-only operating procedure.",
      body: "# Private\n\nDo not expose this body cross-seat."
    });
    dataset.skills = [privateSkill];
    dataset.skillUsage = [];
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: "agent_codex"
    }));

    const reader = { dataset, workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly" };
    expect(getSkill({ ...reader, skillId: privateSkill.id })).toBeUndefined();
    expect(listSkills(reader)).toEqual([]);
    expect(findSkills({ ...reader, query: "private operator", annCandidates: [privateSkill] })).toEqual([]);
    expect(resolveSkillForUse({ ...reader, skillId: privateSkill.id })).toBeUndefined();
    expect(resolveSkillForUse({ ...reader, query: "private operator", annCandidates: [privateSkill] })).toBeUndefined();

    expect(getSkill({ ...reader, actorId: ACTOR, skillId: privateSkill.id })?.body)
      .toContain("Do not expose this body");
  });

  it("keeps foreign pre-publication bodies out of every core read surface without explicit markings", () => {
    const bodySentinel = "FOREIGN_CANDIDATE_BODY_SENTINEL";
    const dataset = createDemoDataset();
    const unpublished = createSkillCandidate({
      id: "skill_foreign_candidate_body",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Foreign Candidate Body",
      description: "Quarantine an unpublished body.",
      triggerReason: "foreign candidate body",
      draftContent: `# Candidate\n\n${bodySentinel}`,
      status: "candidate"
    });
    dataset.skills = [unpublished];
    dataset.skillUsage = [];

    const foreignViewer = { dataset, workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly" };
    const foreignResponses = {
      get: getSkill({ ...foreignViewer, skillId: unpublished.id }),
      list: listSkills(foreignViewer),
      find: findSkills({ ...foreignViewer, query: "foreign candidate body", annCandidates: [unpublished] }),
      byId: resolveSkillForUse({ ...foreignViewer, skillId: unpublished.id }),
      byQuery: resolveSkillForUse({ ...foreignViewer, query: "foreign candidate body", annCandidates: [unpublished] })
    };

    expect(foreignResponses).toEqual({ get: undefined, list: [], find: [], byId: undefined, byQuery: undefined });
    expect(JSON.stringify(foreignResponses)).not.toContain(bodySentinel);
    for (const actorId of [ACTOR, "agent_claude_code"]) {
      expect(getSkill({ ...foreignViewer, actorId, skillId: unpublished.id })?.body).toContain(bodySentinel);
      expect(resolveSkillForUse({ ...foreignViewer, actorId, skillId: unpublished.id })?.draftContent).toContain(bodySentinel);
    }
  });

  it("keeps a foreign pre-publication skill out of the ANN shortlist producers", async () => {
    const dataset = createDemoDataset();
    const embeddingMetadata = skillForgeEmbeddingMetadata({
      provider: defaultSkillForgeEmbeddingProvider.name,
      model: defaultSkillForgeEmbeddingProvider.model,
      inputVersion: defaultSkillForgeEmbeddingProvider.inputVersion,
      dims: defaultSkillForgeEmbeddingProvider.dimensions
    });
    const ownedActiveAnchor = {
      ...candidate({
        id: "skill_ann_owned_anchor",
        name: "Owned ANN Anchor",
        description: "Anchor the legacy ANN provider.",
        body: "# Anchor"
      }),
      actorId: ACTOR,
      embedding: defaultSkillForgeEmbeddingProvider.embedText("owned ann anchor"),
      embeddingMetadata
    };
    const foreignCandidate = {
      ...candidate({
        id: "skill_ann_foreign_candidate",
        name: "Foreign ANN Candidate",
        description: "Foreign unpublished semantic result.",
        body: "# Candidate\n\nFOREIGN_ANN_BODY_SENTINEL"
      }),
      actorId: ACTOR,
      status: "candidate" as const,
      embedding: defaultSkillForgeEmbeddingProvider.embedText("foreign semantic result"),
      embeddingMetadata
    };
    dataset.skills = [ownedActiveAnchor, foreignCandidate];
    const searchCalls: unknown[] = [];
    const plan = await resolveSkillSearchAnnPlan({
      store: {
        snapshot: () => dataset,
        searchSkillsByEmbedding: async (input) => {
          searchCalls.push(input);
          return [foreignCandidate];
        }
      },
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      query: "foreign semantic result"
    });

    expect(searchCalls.length).toBeGreaterThan(0);
    // SEC-1.c: every store search names the actor the plan filters for, so a store with a windowed
    // identity projection can resolve that viewer before the visibility check below runs.
    expect(searchCalls.every((call) => (call as { viewerActorId?: string }).viewerActorId === "agent_readonly")).toBe(true);
    expect(plan.annCandidates).toEqual([]);
    expect(JSON.stringify(plan)).not.toContain("FOREIGN_ANN_BODY_SENTINEL");
  });

  it("keeps foreign pre-publication skills out of the legacy-lexical arm decision", async () => {
    // Pin for the skill-search PRE-SCOPE filter: `scopedSkills` decides whether the legacy
    // lexical arm runs at all. If a FOREIGN candidate could enter that decision, the legacy
    // arm would fire (an extra embedding search shaped by another user's private skill) even
    // though the shortlist itself is quarantined downstream. With the provider pinned in env,
    // the quarantined decision runs exactly ONE primary search; a reverted pre-scope filter
    // adds the legacy call and this count goes to two.
    const dataset = createDemoDataset();
    const embeddingMetadata = skillForgeEmbeddingMetadata({
      provider: defaultSkillForgeEmbeddingProvider.name,
      model: defaultSkillForgeEmbeddingProvider.model,
      inputVersion: defaultSkillForgeEmbeddingProvider.inputVersion,
      dims: defaultSkillForgeEmbeddingProvider.dimensions
    });
    const foreignLegacyCandidate = {
      ...candidate({
        id: "skill_ann_foreign_legacy_decider",
        name: "Foreign Legacy Decider",
        description: "Foreign unpublished legacy-embedded skill.",
        body: "# Candidate"
      }),
      actorId: ACTOR,
      status: "candidate" as const,
      embedding: defaultSkillForgeEmbeddingProvider.embedText("foreign legacy decider"),
      embeddingMetadata
    };
    dataset.skills = [foreignLegacyCandidate];
    const searchCalls: unknown[] = [];
    const plan = await resolveSkillSearchAnnPlan({
      store: {
        snapshot: () => dataset,
        searchSkillsByEmbedding: async (input) => {
          searchCalls.push(input);
          return [];
        }
      },
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      query: "foreign legacy decider",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: defaultSkillForgeEmbeddingProvider.name }
    });

    expect(searchCalls).toHaveLength(1);
    expect(plan.annCandidates).toEqual([]);
  });
});


// Issue 38: historical popularity is a prior, not retrieval evidence.
describe("skill discovery abstention", () => {
  function popularFixture() {
    const dataset = createDemoDataset();
    const popular = candidate({
      id: "skill_popular_unrelated", name: "Recipe notebook",
      description: "Bake a loaf of bread.", body: "# Bread\n\nKnead the dough."
    });
    dataset.skills = [popular];
    dataset.skillUsage = [{
      id: "usage_popular_unrelated", workspaceId: WS, projectId: PROJECT, scope: "project",
      skillId: popular.id, name: popular.name, origin: "hub-provided", lifecycleState: "active",
      agentCreated: false, pinned: false, viewCount: 100, useCount: 100, patchCount: 0,
      outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0 },
      createdAt: "2026-07-10T00:00:00.000Z", updatedAt: "2026-07-10T00:00:00.000Z"
    }];
    return { dataset, popular };
  }

  it.each(["vacuum index maintenance", "!!!"])("does not return a usage-only match for %s", (query) => {
    const { dataset } = popularFixture();
    const input = { dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query };
    expect(findSkills(input)).toEqual([]);
    expect(resolveSkillForUse(input)).toBeUndefined();
  });

  it("excludes a popular unrelated skill even when the search has spare result slots", () => {
    const { dataset } = popularFixture();
    const relevant = candidate({
      id: "skill_vacuum", name: "Vacuum maintenance",
      description: "Maintain database indexes.", body: "# Maintenance\n\nCheck index bloat."
    });
    dataset.skills.push(relevant);
    const results = findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "vacuum", limit: 5 });
    expect(results.map((result) => result.id)).toEqual([relevant.id]);
    expect(results[0]!.basis).not.toContain("usage");
  });

  it("preserves explicit browse, exact lookup, and semantic-only retrieval", () => {
    const { dataset, popular } = popularFixture();
    const scope = { dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR };
    expect(findSkills({ ...scope, query: "" }).map((result) => result.id)).toEqual([popular.id]);
    expect(findSkills({ ...scope, query: popular.id })[0]?.basis).toContain("exact");
    const semantic = findSkills({ ...scope, query: "vacuum index maintenance", annCandidates: [popular] });
    expect(semantic.map((result) => result.id)).toEqual([popular.id]);
    expect(semantic[0]!.basis).toEqual(["semantic", "usage"]);
  });
});
