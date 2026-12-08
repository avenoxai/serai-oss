import { describe, expect, it } from "vitest";

import { buildContextBundle } from "../src/context.js";
import {
  normalizeSkillHintScorerTokens,
  selectSkillHintCandidatesDetailed,
  selectSkillHints,
  skillHintFieldTokens,
  skillHintLexicalMatch,
  skillHintTokenRarityWeight,
  SKILL_HINT_FIELD_WEIGHTS,
  SKILL_HINT_MATCHED_TOKEN_LIMIT
} from "../src/context/skill-hints.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { HubDataset, SkillCandidate } from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";

/**
 * Descriptions mirror the live `.agents/skills` catalog on 2026-09-05 — the exact corpus on which
 * the incumbent unweighted scorer ranked `hermes-desktop-plugins` (matched `add`, `that`) above
 * `serai-triggers-events` (matched `webhook`, `fires`).
 *
 * `triggerReason` is deliberately IDENTICAL across the fixture skills: it makes the trigger field
 * carry zero discriminating signal (every token has document frequency = N, so rarity weight 1 for
 * all of them), which isolates what these assertions are about — the name and description fields.
 */
const LIVE_CATALOG: ReadonlyArray<{ id: string; name: string; description: string }> = [
  {
    id: "skill_serai_triggers_events",
    name: "serai-triggers-events",
    description:
      'Register Serai triggers (webhooks, scheduled fires, code-managed triggers) and inspect inbound events. Use for "set up a webhook", "fire when X happens", recurring schedules, "what fired".'
  },
  {
    id: "skill_hermes_desktop_plugins",
    name: "hermes-desktop-plugins",
    description:
      "Add Hermes desktop plugins so that the desktop host can load, list, and update them; use when the user asks to add a plugin or that a plugin is missing."
  },
  {
    id: "skill_serai_extensions_mcp",
    name: "serai-extensions-mcp",
    description:
      "Add an MCP server, enable a Composio connector, install/disable/bind an extension, fetch an ACP descriptor."
  },
  {
    id: "skill_seo_specialist",
    name: "seo-specialist",
    description:
      "Expert SEO strategist specializing in technical SEO, content optimization, and search engine rankings. Triggers on SEO, meta tags, schema markup, sitemap, keywords, page speed, backlinks, indexing."
  },
  {
    id: "skill_serai_skill_forge",
    name: "serai-skill-forge",
    description:
      "Create or update receipt-backed Serai skills from durable agent workflows. Use at the end of every Serai-governed session, after repeated tool sequences, when reviewing or improving the skill system."
  }
];

function liveCatalogDataset(
  catalog: ReadonlyArray<{ id: string; name: string; description: string }> = LIVE_CATALOG
): HubDataset {
  const dataset = createDemoDataset();
  const base = dataset.skills[0]!;
  dataset.skills = catalog.map((entry) => ({
    ...base,
    id: entry.id,
    name: entry.name,
    description: entry.description,
    triggerReason: "imported from the local agent skill catalog",
    draftManifest: undefined,
    draftContent: "x".repeat(12_800),
    status: "active",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    actorId: ACTOR_ID,
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    metadata: {},
    duplicateOf: undefined
  } satisfies SkillCandidate));
  // No usage history: effectiveness/recency must not be what decides these orderings.
  dataset.skillUsage = [];
  return dataset;
}

function rankFor(
  task: string,
  options: { catalog?: ReadonlyArray<{ id: string; name: string; description: string }>; sessionIntent?: string } = {}
) {
  const dataset = liveCatalogDataset(options.catalog);
  const bundle = buildContextBundle(dataset, {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    task,
    ...(options.sessionIntent ? { sessionIntent: options.sessionIntent } : {}),
    collectionLimits: { skills: 50 }
  });
  // No retrieval items → no semantic arm. These assertions are about the LEXICAL scorer alone.
  bundle.items = [];
  return {
    bundle,
    detail: selectSkillHintCandidatesDetailed(bundle),
    selected: selectSkillHints(bundle)
  };
}

const positionOf = (detail: ReadonlyArray<{ name: string }>, name: string) =>
  detail.findIndex((candidate) => candidate.name === name);

// The widened list is scoped to the SCORER tokenizer; `skill-hint-stoplist-scope.test.ts` pins
// that the shared `normalizeSkillHintTokens` (tool search, coach, harness lens) is unchanged.
describe("skill-hint English function-word stoplist", () => {
  it("drops grammar words while keeping the distinctive task terms", () => {
    const tokens = normalizeSkillHintScorerTokens("add a webhook that fires on GitHub push");
    expect(tokens).toEqual(expect.arrayContaining(["webhook", "fires", "github", "push"]));
    for (const filler of ["add", "that", "the", "this", "with", "from", "use", "make", "get", "set", "run"]) {
      expect(tokens, filler).not.toContain(filler);
    }
  });

  it("returns nothing at all for a task made only of function words", () => {
    expect(normalizeSkillHintScorerTokens("add that this it")).toEqual([]);
    expect(normalizeSkillHintScorerTokens("")).toEqual([]);
    expect(normalizeSkillHintScorerTokens("   ")).toEqual([]);
  });

  it("keeps the incumbent domain stoplist entries stopped", () => {
    expect(normalizeSkillHintScorerTokens("hub commit review task work")).toEqual([]);
  });

  // SKR-24 / evidence E8 (2026-09-12): the live UserPromptSubmit hint block rendered three
  // matches built entirely out of product, surface and grammar nouns.
  it.each([
    ["hermes", "agents"],
    ["another", "between", "serai"],
    ["auto", "serai"]
  ])("drops the E8 match tokens %j", (...words) => {
    expect(normalizeSkillHintScorerTokens(words.join(" "))).toEqual([]);
  });

  it("drops every product and surface noun SKR-24 added", () => {
    const tokens = normalizeSkillHintScorerTokens(
      "claude and openclaw share serai agent tokens across the lane lines with hub tools"
    );
    for (const noun of ["claude", "openclaw", "serai", "agents", "tool", "tools", "tokens", "lane", "lines"]) {
      expect(tokens, noun).not.toContain(noun);
    }
    // The task-specific verb survives: the list removes substrate nouns, not content.
    expect(tokens).toContain("share");
  });
});

describe("skillHintTokenRarityWeight", () => {
  it("gives a token every candidate carries exactly the incumbent count weight of 1", () => {
    for (const candidateCount of [1, 5, 50, 500]) {
      expect(skillHintTokenRarityWeight(candidateCount, candidateCount)).toBeCloseTo(1, 12);
    }
  });

  it("rises as document frequency falls and never drops below 1", () => {
    const weights = [0, 1, 2, 4, 8].map((df) => skillHintTokenRarityWeight(8, df));
    for (let index = 1; index < weights.length; index += 1) {
      expect(weights[index]!).toBeLessThan(weights[index - 1]!);
    }
    for (const weight of weights) expect(weight).toBeGreaterThanOrEqual(1);
    expect(skillHintTokenRarityWeight(8, 0)).toBeCloseTo(1 + Math.log(9), 12);
    expect(skillHintTokenRarityWeight(8, 1)).toBeCloseTo(1 + Math.log(9 / 2), 12);
  });

  it("clamps negative inputs instead of producing NaN or a sub-1 weight", () => {
    expect(skillHintTokenRarityWeight(-3, -2)).toBeCloseTo(1, 12);
    expect(Number.isFinite(skillHintTokenRarityWeight(0, 0))).toBe(true);
  });
});

describe("skillHintFieldTokens", () => {
  const fielded = (overrides: Partial<SkillCandidate>): SkillCandidate => ({
    ...createDemoDataset().skills[0]!,
    name: "webhook router",
    description: "inbound payload dispatch",
    triggerReason: "scheduled fires",
    draftManifest: undefined,
    ...overrides
  });

  it("weights a name match above a trigger match above a description match", () => {
    const fields = skillHintFieldTokens(fielded({}));
    expect(fields.weightByToken.get("webhook")).toBe(SKILL_HINT_FIELD_WEIGHTS.name);
    expect(fields.weightByToken.get("fires")).toBe(SKILL_HINT_FIELD_WEIGHTS.trigger);
    expect(fields.weightByToken.get("payload")).toBe(SKILL_HINT_FIELD_WEIGHTS.description);
    expect(SKILL_HINT_FIELD_WEIGHTS.name)
      .toBeGreaterThan(SKILL_HINT_FIELD_WEIGHTS.trigger);
    expect(SKILL_HINT_FIELD_WEIGHTS.trigger)
      .toBeGreaterThan(SKILL_HINT_FIELD_WEIGHTS.description);
  });

  it("keeps the STRONGEST field weight for a token that appears in several fields", () => {
    const fields = skillHintFieldTokens(fielded({ description: "webhook dispatch", triggerReason: "webhook fires" }));
    expect(fields.weightByToken.get("webhook")).toBe(SKILL_HINT_FIELD_WEIGHTS.name);
  });

  it("reads manifest triggers as trigger-weight text", () => {
    const fields = skillHintFieldTokens(fielded({
      triggerReason: "",
      draftManifest: { triggers: ["inbound delivery"], tags: ["telemetry"] }
    }));
    expect(fields.weightByToken.get("inbound")).toBe(SKILL_HINT_FIELD_WEIGHTS.trigger);
    expect(fields.weightByToken.get("telemetry")).toBe(SKILL_HINT_FIELD_WEIGHTS.trigger);
  });

  it("yields an empty haystack for an all-stopword, empty, or punctuation-only skill", () => {
    const empty = skillHintFieldTokens(fielded({
      name: "the task",
      description: "",
      triggerReason: "review the work",
      draftManifest: undefined
    }));
    expect(empty.tokens).toEqual([]);
    expect(empty.weightByToken.size).toBe(0);
  });
});

describe("skillHintLexicalMatch", () => {
  const fields = skillHintFieldTokens({
    ...createDemoDataset().skills[0]!,
    name: "webhook router",
    description: "inbound payload dispatch telemetry",
    triggerReason: "scheduled fires",
    draftManifest: undefined
  });

  it("weights each matched token by rarity times field weight", () => {
    const rarity = (token: string) => (token === "webhook" ? 3 : 1);
    const match = skillHintLexicalMatch(["webhook", "payload"], fields, rarity);
    expect(match.score).toBeCloseTo(3 * SKILL_HINT_FIELD_WEIGHTS.name + 1 * SKILL_HINT_FIELD_WEIGHTS.description, 12);
  });

  it("orders matched terms strongest-first and caps them", () => {
    const match = skillHintLexicalMatch(
      ["payload", "dispatch", "telemetry", "fires", "webhook"],
      fields,
      () => 1
    );
    expect(match.matched.length).toBe(SKILL_HINT_MATCHED_TOKEN_LIMIT);
    expect(match.matched[0]).toBe("webhook");
    expect(match.matched[1]).toBe("fires");
    // Equal-weight description tokens break the tie alphabetically, never by task order.
    expect(match.matched[2]).toBe("dispatch");
  });

  it("scores every match even when only three terms are rendered", () => {
    const all = skillHintLexicalMatch(["payload", "dispatch", "telemetry", "fires", "webhook"], fields, () => 1);
    const three = skillHintLexicalMatch(["fires", "webhook", "payload"], fields, () => 1);
    expect(all.score).toBeGreaterThan(three.score);
  });

  it("returns an empty match for empty task tokens and for tokens the skill does not carry", () => {
    expect(skillHintLexicalMatch([], fields, () => 1)).toEqual({ score: 0, matched: [] });
    expect(skillHintLexicalMatch(["orbital", "telemetryless"], fields, () => 1)).toEqual({ score: 0, matched: [] });
  });

  it("keeps a non-renderable token in the score but out of the rendered terms", () => {
    const dotted = skillHintFieldTokens({
      ...createDemoDataset().skills[0]!,
      name: "supabase.store adapter",
      description: "",
      triggerReason: "",
      draftManifest: undefined
    });
    const match = skillHintLexicalMatch(["supabase.store"], dotted, () => 1);
    expect(match.score).toBeGreaterThan(0);
    expect(match.matched).toEqual([]);
  });
});

// The two live failures this lane exists to fix, reproduced against the real catalog text.
describe("live-catalog ranking regressions", () => {
  it('ranks serai-triggers-events first for "add a webhook that fires on GitHub push"', () => {
    const { detail, selected } = rankFor("add a webhook that fires on GitHub push");

    const triggers = detail.find((candidate) => candidate.name === "serai-triggers-events")!;
    expect(triggers.selected).toBe(true);
    expect(triggers.matched).toContain("webhook");
    expect(selected[0]?.name).toBe("serai-triggers-events");

    // The incumbent defect precisely: `add` / `that` used to carry hermes-desktop-plugins above it.
    for (const loser of ["hermes-desktop-plugins", "serai-extensions-mcp"]) {
      expect(positionOf(detail, "serai-triggers-events"), loser)
        .toBeLessThan(positionOf(detail, loser));
      expect(detail.find((candidate) => candidate.name === loser)!.matched, loser)
        .not.toEqual(expect.arrayContaining(["add", "that"]));
    }
  });

  it('ranks serai-skill-forge above seo-specialist for a skill-system review task', () => {
    const { detail } = rankFor("review the skill system from a model's perspective and propose improvements");

    expect(positionOf(detail, "serai-skill-forge"))
      .toBeLessThan(positionOf(detail, "seo-specialist"));
    expect(detail.find((candidate) => candidate.name === "serai-skill-forge")!.selected).toBe(true);
    expect(detail.find((candidate) => candidate.name === "seo-specialist")!.selected).toBe(false);
  });

  it("offers no lexical hint at all for a task made only of function words", () => {
    const { detail, selected } = rankFor("add that this it");

    expect(selected).toEqual([]);
    for (const candidate of detail) {
      expect(candidate.taskScore, candidate.name).toBe(0);
      expect(candidate.matched, candidate.name).toEqual([]);
      expect(candidate.selected, candidate.name).toBe(false);
    }
  });

  // SKR-24 / E8: three live hint blocks whose whole stated reason was a product or grammar word.
  // Against the real catalog text every one of them used to select 1–3 skills; none may now.
  it.each([
    "another serai lane between two agents",
    "auto serai tools for hermes agents",
    "have claude and hermes share the serai agents tokens"
  ])("offers no hint at all for the E8 product-word task %s", (task) => {
    const { detail, selected } = rankFor(task);

    expect(selected).toEqual([]);
    for (const candidate of detail) {
      expect(candidate.taskScore, candidate.name).toBe(0);
      expect(candidate.matched, candidate.name).toEqual([]);
      expect(candidate.selected, candidate.name).toBe(false);
    }
  });

  it("still matches a skill the task names outright, product prefix and all", () => {
    // The guard on over-widening: `serai` alone is noise, but `serai-triggers-events` is a request.
    const { detail, selected } = rankFor("run serai-triggers-events for the inbound webhook");

    expect(selected[0]?.name).toBe("serai-triggers-events");
    expect(detail.find((candidate) => candidate.name === "serai-triggers-events")!.matched)
      .toContain("serai-triggers-events");
  });

  it("puts the skill that matched in its NAME ahead of one that matched only in its description", () => {
    const dataset = createDemoDataset();
    const base = dataset.skills[0]!;
    const twin = (id: string, name: string, description: string): SkillCandidate => ({
      ...base,
      id,
      name,
      description,
      triggerReason: "imported from the local agent skill catalog",
      draftManifest: undefined,
      draftContent: "x".repeat(4_000),
      status: "active",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      actorId: ACTOR_ID,
      origin: "agent",
      sourceReceiptIds: [],
      evidence: {},
      metadata: {},
      duplicateOf: undefined
    });
    // Identical evidence except WHERE `webhook` sits, so only the field weight can separate them.
    dataset.skills = [
      twin("skill_desc_only", "delivery relay", "Operate a webhook relay for outbound delivery."),
      twin("skill_named", "webhook relay", "Operate a relay for outbound delivery.")
    ];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      task: "webhook",
      collectionLimits: { skills: 50 }
    });
    bundle.items = [];
    const detail = selectSkillHintCandidatesDetailed(bundle);
    const named = detail.find((candidate) => candidate.name === "webhook relay")!;
    const describedOnly = detail.find((candidate) => candidate.name === "delivery relay")!;

    expect(named.taskScore).toBeGreaterThan(describedOnly.taskScore);
    expect(named.taskScore / describedOnly.taskScore)
      .toBeCloseTo(SKILL_HINT_FIELD_WEIGHTS.name / SKILL_HINT_FIELD_WEIGHTS.description, 10);
    expect(positionOf(detail, "webhook relay")).toBeLessThan(positionOf(detail, "delivery relay"));
  });
});

// Scratchpad 5eed030d: a Workflow-tool orchestration ask advertised the workflow AND the ops
// skill on the one surface word they share. A single matched term now needs corroboration.
describe("single-term lexical corroboration", () => {
  const SHARED_TERM_CATALOG: ReadonlyArray<{ id: string; name: string; description: string }> = [
    {
      id: "skill_workflow_runs",
      name: "workflow-runs",
      description: "Start, inspect and resume durable workflows and their workflow runs."
    },
    {
      id: "skill_ops_runbooks",
      name: "ops-runbooks",
      description: "Operational runbooks: deploy and rollback workflows plus workflow checklists for the production host."
    },
    {
      id: "skill_image_studio",
      name: "image-studio",
      description: "Generate and edit images, icons and banners."
    }
  ];
  const ORCHESTRATION_ASK = "orchestrate an ultracode fan-out through the Workflow tool and summarize the findings";
  const rankShared = (task: string, sessionIntent?: string) =>
    rankFor(task, { catalog: SHARED_TERM_CATALOG, ...(sessionIntent ? { sessionIntent } : {}) });
  const row = (detail: ReturnType<typeof rankShared>["detail"], name: string) =>
    detail.find((candidate) => candidate.name === name)!;

  it("offers nothing when the only overlap is one term several skills share", () => {
    const { detail, selected } = rankShared(ORCHESTRATION_ASK);

    expect(selected).toEqual([]);
    for (const name of ["workflow-runs", "ops-runbooks"]) {
      expect(row(detail, name).taskScore, name).toBeGreaterThan(0);
      expect(row(detail, name).matched, name).toEqual(["workflow"]);
      expect(row(detail, name), name).toMatchObject({ selected: false, rejectReason: "below-semantic-quality" });
    }
  });

  it("selects on a second distinct matched term, and folds a plural into the same term", () => {
    const corroborated = rankShared("resume the stalled workflow runs");
    expect(row(corroborated.detail, "workflow-runs").selected).toBe(true);
    expect(row(corroborated.detail, "ops-runbooks").selected).toBe(false);

    const plural = rankShared("summarize how the Workflow tool orchestrates workflows");
    expect(new Set(row(plural.detail, "workflow-runs").matched)).toEqual(new Set(["workflow", "workflows"]));
    expect(row(plural.detail, "workflow-runs").selected).toBe(false);
  });

  it("selects a single term that only one skill in the pool carries", () => {
    const { detail } = rankShared("the icons look blurry after the ultracode pass");
    expect(row(detail, "image-studio").matched).toEqual(["icons"]);
    expect(row(detail, "image-studio").selected).toBe(true);
  });

  it("selects a shared single term when it is the whole task", () => {
    const { detail } = rankShared("the workflow");
    expect(row(detail, "workflow-runs").selected).toBe(true);
  });

  it("selects a shared single term when the task names the skill in words", () => {
    // "session" is a stopword, so "session forge" scores on "forge" alone, which both skills carry.
    const { detail } = rankFor("close out with session forge today", {
      catalog: [
        { id: "skill_session_forge", name: "session-forge", description: "Wrap up every session and forge durable notes." },
        { id: "skill_forge_audit", name: "forge-audit", description: "Audit what the forge produced." }
      ]
    });
    expect(row(detail, "session-forge").matched).toEqual(["forge"]);
    expect(row(detail, "session-forge").selected).toBe(true);
    expect(row(detail, "forge-audit")).toMatchObject({ matched: ["forge"], selected: false });
  });

  it("keeps an active session intent as independent corroboration", () => {
    const { detail } = rankShared(ORCHESTRATION_ASK, "resume durable workflow runs");
    expect(row(detail, "workflow-runs").intentScore).toBeGreaterThan(0);
    expect(row(detail, "workflow-runs").selected).toBe(true);
  });
});
