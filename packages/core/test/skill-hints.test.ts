import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildContextBundle,
  evaluateSkillHintRoleFit,
  selectDelegationSkillPointers,
  selectSkillHintCandidatesDetailed,
  selectSkillHints,
  SKILL_HINT_DELEGATE_ROLE_SIGNAL_MIN,
  SKILL_HINT_MIN_SEMANTIC_SIMILARITY,
  SKILL_HINT_ORCHESTRATOR_ROLE_SIGNAL_MIN
} from "../src/context.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { createDemoDataset } from "../src/fixtures.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextBundle, RetrievalItem, SkillCandidate } from "../src/types.js";

// ctx-audit-v1 P3a — skill hint SELECTION now blends the retrieval engine's semantic score
// (bundle.items) with the lexical/intent/goal signals, and the no-intent render sites call the
// hint selector whenever a query basis exists. These tests pin the blend, its normalization,
// the preserved gates, and the "boost 0 ⇒ lexical-only" contract. See
// docs/architecture/skill-system-research-v1.md §Gap S6 (lexical/embedding split-brain).

const testNow = "2026-06-01T12:00:00.000Z";

function withSkillRetrievalBoost(value: number): HubTuning {
  return {
    ...DEFAULT_TUNING,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "hints.skillRetrievalBoost": {
        ...DEFAULT_TUNING.knobs["hints.skillRetrievalBoost"]!,
        value
      }
    }
  };
}

describe("selectSkillHints — retrieval (semantic) blend", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(testNow));
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function skill(overrides: Partial<SkillCandidate>): SkillCandidate {
    const dataset = createDemoDataset();
    const base = dataset.skills[0]!;
    return {
      ...base,
      id: overrides.id ?? "skill_test",
      name: overrides.name ?? "Test Skill",
      description: overrides.description ?? "deterministic hint tests",
      triggerReason: overrides.triggerReason ?? "deterministic hint tests",
      draftManifest: overrides.draftManifest,
      status: "active",
      ...overrides
    };
  }

  function retrievalItem(sourceId: string, score: number, semanticSimilarity?: number): RetrievalItem {
    return {
      id: `retrieval_${sourceId}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      sourceKind: "skills",
      sourceId,
      title: sourceId,
      content: "",
      score,
      ...(semanticSimilarity === undefined ? {} : { semanticSimilarity }),
      tokenCount: 0,
      citationId: `citation_${sourceId}`,
      scopePath: "project",
      semanticPath: "skills",
      redactedForEmbedding: false
    };
  }

  // Build a bundle with a task, then overwrite the retrieval items so each skill carries a
  // deterministic semantic score (the lexical retrieval engine cannot manufacture a score for
  // a zero-overlap skill, which is exactly the split-brain we are testing).
  function bundleWithRetrieval(
    skills: SkillCandidate[],
    retrievalScores: Record<string, number>,
    task: string,
    sessionIntent?: string,
    semanticSimilarities: Record<string, number | null> = {}
  ): ContextBundle {
    const dataset = createDemoDataset();
    dataset.skills = skills;
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task,
      ...(sessionIntent ? { sessionIntent } : {}),
      collectionLimits: { skills: 50 }
    });
    bundle.items = skills.map((s) => {
      const score = retrievalScores[s.id] ?? 0;
      const configuredSimilarity = Object.prototype.hasOwnProperty.call(semanticSimilarities, s.id)
        ? semanticSimilarities[s.id]
        : score > 0
          ? 0.7
          : undefined;
      return retrievalItem(s.id, score, configuredSimilarity ?? undefined);
    });
    return bundle;
  }

  it("selects a zero-lexical-overlap skill on the strength of a top retrieval score (clears floor)", () => {
    const semantic = skill({
      id: "skill_compost",
      name: "Compost Rotation",
      description: "turn the compost heap",
      triggerReason: "compost gardening soil"
    });
    const other = skill({
      id: "skill_ledger",
      name: "Ledger Notes",
      description: "bookkeeping ledgers",
      triggerReason: "bookkeeping ledgers"
    });
    // Task shares no tokens with either skill — lexical taskScore is 0 for both.
    const bundle = bundleWithRetrieval(
      [other, semantic],
      { skill_compost: 0.12, skill_ledger: 0 },
      "orbital telemetry sync"
    );

    const detail = selectSkillHintCandidatesDetailed(bundle);
    const semanticDetail = detail.find((d) => d.skillId === "skill_compost")!;
    expect(semanticDetail.taskScore).toBe(0);
    expect(semanticDetail.intentScore).toBe(0);
    expect(semanticDetail.goalBoost).toBe(0);
    // normalized retrieval (top → 1) × default boost (2) = 2, which clears skillScoreFloor (1).
    expect(semanticDetail.retrievalScore).toBeCloseTo(0.12, 10);
    expect(semanticDetail.semanticSimilarity).toBe(0.7);
    expect(semanticDetail.retrievalWeight).toBeCloseTo(2, 10);
    expect(semanticDetail.selected).toBe(true);

    expect(selectSkillHints(bundle).map((h) => h.name)).toEqual(["Compost Rotation"]);
  });

  it("rejects a merely-positive retrieval leader without a strong absolute cosine", () => {
    expect(SKILL_HINT_MIN_SEMANTIC_SIMILARITY).toBe(0.6);
    const weak = skill({ id: "skill_weak", name: "Weak Semantic", triggerReason: "compost gardening" });
    const missing = skill({ id: "skill_missing", name: "Missing Cosine", triggerReason: "bookkeeping ledger" });
    const boundary = skill({ id: "skill_boundary", name: "Boundary Semantic", triggerReason: "release rituals" });
    const bundle = bundleWithRetrieval(
      [weak, missing, boundary],
      { skill_weak: 0.12, skill_missing: 0.11, skill_boundary: 0.1 },
      "orbital telemetry sync",
      undefined,
      { skill_weak: 0.599999, skill_missing: null, skill_boundary: SKILL_HINT_MIN_SEMANTIC_SIMILARITY }
    );

    const detail = selectSkillHintCandidatesDetailed(bundle);
    expect(detail.find((candidate) => candidate.skillId === "skill_weak")).toMatchObject({
      retrievalWeight: 2,
      semanticSimilarity: 0.599999,
      selected: false,
      rejectReason: "below-semantic-quality"
    });
    expect(detail.find((candidate) => candidate.skillId === "skill_missing")).toMatchObject({
      semanticSimilarity: undefined,
      selected: false,
      rejectReason: "below-semantic-quality"
    });
    expect(detail.find((candidate) => candidate.skillId === "skill_boundary")).toMatchObject({
      semanticSimilarity: SKILL_HINT_MIN_SEMANTIC_SIMILARITY,
      selected: true
    });
    expect(selectSkillHints(bundle).map((hint) => hint.name)).toEqual(["Boundary Semantic"]);
  });

  it("restores lexical-only selection when the retrieval boost knob is 0", () => {
    const semantic = skill({
      id: "skill_compost",
      name: "Compost Rotation",
      description: "turn the compost heap",
      triggerReason: "compost gardening soil"
    });
    const bundle = bundleWithRetrieval([semantic], { skill_compost: 0.12 }, "orbital telemetry sync");

    const tuning = withSkillRetrievalBoost(0);
    const detail = selectSkillHintCandidatesDetailed(bundle, { tuning });
    const semanticDetail = detail.find((d) => d.skillId === "skill_compost")!;
    expect(semanticDetail.retrievalWeight).toBe(0);
    expect(semanticDetail.selected).toBe(false);
    expect(selectSkillHints(bundle, { tuning })).toEqual([]);
  });

  it("normalizes retrieval scores across candidates so the top gets the full boost", () => {
    const high = skill({
      id: "skill_high",
      name: "High Semantic",
      description: "unrelated alpha",
      triggerReason: "unrelated alpha"
    });
    const low = skill({
      id: "skill_low",
      name: "Low Semantic",
      description: "unrelated beta",
      triggerReason: "unrelated beta"
    });
    const bundle = bundleWithRetrieval(
      [high, low],
      { skill_high: 0.12, skill_low: 0.04 },
      "orbital telemetry sync"
    );

    const detail = selectSkillHintCandidatesDetailed(bundle);
    const highDetail = detail.find((d) => d.skillId === "skill_high")!;
    const lowDetail = detail.find((d) => d.skillId === "skill_low")!;
    // top (0.12) → normalized 1.0 → weight 2.0; the other (0.04) → 0.04/0.12 → weight ≈ 0.667.
    expect(highDetail.retrievalWeight).toBeCloseTo(2, 10);
    expect(lowDetail.retrievalWeight).toBeCloseTo((0.04 / 0.12) * 2, 10);
    // The floor (1) admits the top but rejects the proportionally weaker semantic match.
    expect(highDetail.selected).toBe(true);
    expect(lowDetail.selected).toBe(false);
  });

  it("applies no boost anywhere when every skill has a zero retrieval score", () => {
    const a = skill({ id: "skill_a", name: "Alpha", triggerReason: "unrelated alpha" });
    const b = skill({ id: "skill_b", name: "Beta", triggerReason: "unrelated beta" });
    const bundle = bundleWithRetrieval([a, b], { skill_a: 0, skill_b: 0 }, "orbital telemetry sync");

    const detail = selectSkillHintCandidatesDetailed(bundle);
    for (const d of detail) {
      expect(d.retrievalScore).toBe(0);
      expect(d.retrievalWeight).toBe(0);
    }
    // Pure lexical/intent/goal with no query-token overlap ⇒ nothing clears the floor.
    expect(selectSkillHints(bundle)).toEqual([]);
  });

  it("keeps the dominance gate: a weak retrieval tail is dropped below a dominant match", () => {
    const strong = skill({
      id: "skill_strong",
      name: "Release Contract",
      triggerReason: "release verification operating contract first session"
    });
    const tail = skill({
      id: "skill_tail",
      name: "Release Notes",
      triggerReason: "release notes"
    });
    // Task drives a strong lexical match on `strong`; `tail` only has a tiny retrieval score.
    const bundle = bundleWithRetrieval(
      [strong, tail],
      { skill_strong: 0.12, skill_tail: 0.01 },
      "release verification operating contract first session"
    );

    const detail = selectSkillHintCandidatesDetailed(bundle);
    expect(selectSkillHints(bundle).map((h) => h.name)).toEqual(["Release Contract"]);
    expect(detail.find((d) => d.name === "Release Notes")).toMatchObject({
      selected: false,
      rejectReason: "below-dominance"
    });
  });

  it("keeps the limit gate: caps to three even when a fourth has a retrieval score", () => {
    const skills = ["alpha", "beta", "gamma", "delta"].map((name) =>
      skill({ id: `skill_${name}`, name, triggerReason: "release verify" })
    );
    const bundle = bundleWithRetrieval(
      skills,
      { skill_alpha: 0.12, skill_beta: 0.11, skill_gamma: 0.1, skill_delta: 0.12 },
      "alpha beta gamma delta release verify"
    );
    expect(selectSkillHints(bundle)).toHaveLength(3);
  });

  it("leaves default output byte-identical to an explicit default-tuning call", () => {
    const semantic = skill({
      id: "skill_compost",
      name: "Compost Rotation",
      triggerReason: "compost gardening soil"
    });
    const bundle = bundleWithRetrieval([semantic], { skill_compost: 0.12 }, "orbital telemetry sync");
    expect(selectSkillHints(bundle, { tuning: DEFAULT_TUNING })).toEqual(selectSkillHints(bundle));
  });

  // F-SKILL-HINT-SEMANTIC-WHY-MISLABEL: a hint selected purely on the semantic retrieval signal
  // (no lexical task token, no active-intent token, no goal boost) used to fall through to
  // "intent-match" even though the session intent was inactive — a misleading public label.
  // It must now report "retrieval-match".
  describe("why label reflects the actual selection signal", () => {
    it('labels a retrieval-only selected hint why="retrieval-match", not "intent-match"', () => {
      const semantic = skill({
        id: "skill_compost",
        name: "Compost Rotation",
        description: "turn the compost heap",
        triggerReason: "compost gardening soil"
      });
      const other = skill({
        id: "skill_ledger",
        name: "Ledger Notes",
        description: "bookkeeping ledgers",
        triggerReason: "bookkeeping ledgers"
      });
      // Task shares no tokens with either skill, no intent, no goal — the only positive signal
      // for skill_compost is its top retrieval score.
      const bundle = bundleWithRetrieval(
        [other, semantic],
        { skill_compost: 0.12, skill_ledger: 0 },
        "orbital telemetry sync"
      );
      expect(bundle.intent.active).toBe(false);

      const detail = selectSkillHintCandidatesDetailed(bundle);
      const semanticDetail = detail.find((d) => d.skillId === "skill_compost")!;
      // Guard the premise: selection was retrieval-only.
      expect(semanticDetail.taskScore).toBe(0);
      expect(semanticDetail.intentScore).toBe(0);
      expect(semanticDetail.goalBoost).toBe(0);
      expect(semanticDetail.retrievalWeight).toBeGreaterThan(0);
      expect(semanticDetail.selected).toBe(true);
      // The regression: honest label, and specifically NOT the old mislabel.
      expect(semanticDetail.why).toBe("retrieval-match");
      expect(semanticDetail.why).not.toBe("intent-match");

      // The public frame hint carries the same corrected label.
      const publicHint = selectSkillHints(bundle).find((h) => h.name === "Compost Rotation")!;
      expect(publicHint.why).toBe("retrieval-match");
    });

    it('keeps why="trigger-match" when a lexical task token matches, even with a top retrieval score', () => {
      const strong = skill({
        id: "skill_strong",
        name: "Release Contract",
        triggerReason: "release verification operating contract first session"
      });
      const bundle = bundleWithRetrieval(
        [strong],
        { skill_strong: 0.12 },
        "release verification operating contract first session"
      );

      const detail = selectSkillHintCandidatesDetailed(bundle);
      const strongDetail = detail.find((d) => d.skillId === "skill_strong")!;
      expect(strongDetail.taskScore).toBeGreaterThan(0);
      expect(strongDetail.retrievalWeight).toBeGreaterThan(0);
      // Lexical task match dominates the label — retrieval-match must not shadow trigger-match.
      expect(strongDetail.why).toBe("trigger-match");
    });

    it('keeps why="intent-match" for a genuine active-intent match with a retrieval score present', () => {
      const semantic = skill({
        id: "skill_compost",
        name: "Compost Rotation",
        description: "turn the compost heap",
        triggerReason: "compost gardening soil"
      });
      // Active intent tokens overlap the skill's text; the task shares nothing with the skill.
      const bundle = bundleWithRetrieval(
        [semantic],
        { skill_compost: 0.12 },
        "orbital telemetry sync",
        "compost gardening soil"
      );
      expect(bundle.intent.active).toBe(true);

      const detail = selectSkillHintCandidatesDetailed(bundle);
      const semanticDetail = detail.find((d) => d.skillId === "skill_compost")!;
      expect(semanticDetail.taskScore).toBe(0);
      expect(semanticDetail.goalBoost).toBe(0);
      expect(semanticDetail.intentScore).toBeGreaterThan(0);
      expect(semanticDetail.retrievalWeight).toBeGreaterThan(0);
      // A real intent match keeps "intent-match"; retrieval-match is only the no-intent fallback.
      expect(semanticDetail.why).toBe("intent-match");
    });
  });

  describe("automatic role fit", () => {
    it("suppresses delegation guidance when the task forbids delegation or is solo review", () => {
      const bridge = skill({
        id: "skill_bridge",
        name: "serai-delegation",
        description: "Live dialogue between an orchestrator and delegates.",
        triggerReason: "delegation task progress"
      });
      const coding = skill({
        id: "skill_coding",
        name: "code-review",
        description: "Review TypeScript code and test changes.",
        triggerReason: "read-only review"
      });
      const task = "Read-only single-agent review with no delegation; review TypeScript code";
      const bundle = bundleWithRetrieval([bridge, coding], { skill_bridge: 0, skill_coding: 0 }, task);
      expect(evaluateSkillHintRoleFit(bridge, task).fit).toBe("mismatch");
      expect(selectSkillHints(bundle).map((hint) => hint.name)).not.toContain("serai-delegation");
      expect(evaluateSkillHintRoleFit(coding, task).fit).toBe("compatible");
      expect(evaluateSkillHintRoleFit(bridge, "Please load serai-delegation to coordinate delegates").fit).toBe("compatible");
      expect(evaluateSkillHintRoleFit(bridge, "Do not use serai-delegation; work solo").fit).toBe("mismatch");
      expect(evaluateSkillHintRoleFit(bridge, "Do not spawn subagents for this review").fit).toBe("mismatch");
      expect(selectSkillHints(bundle)[0]?.pointer.cli).toMatch(/^hub skill-get /);
    });

    it("does not treat a negative read-only field or a workflow description as a solo delegation ban", () => {
      const bridge = skill({
        id: "skill_bridge",
        name: "serai-delegation",
        description: "Live dialogue with an assigned delegate, including progress and guidance.",
        triggerReason: "delegate task progress"
      });
      const workflows = skill({
        id: "skill_workflows",
        name: "serai-workflows",
        description: "Run diagnostics and delegated subtasks.",
        triggerReason: "read-only run diagnostics"
      });
      expect(evaluateSkillHintRoleFit(bridge, "Read-only: no. Delegate task progress").fit).toBe("compatible");
      expect(evaluateSkillHintRoleFit(bridge, "You are a delegate task; no subagents").fit).toBe("compatible");
      expect(evaluateSkillHintRoleFit(workflows, "Read-only run diagnostics").fit).toBe("compatible");
      expect(evaluateSkillHintRoleFit(bridge, "Read-only exact-commit review").fit).toBe("mismatch");
    });

    it("rejects orchestrator-only fleet guidance in a delegate lane without consuming the valid hint limit", () => {
      expect(SKILL_HINT_DELEGATE_ROLE_SIGNAL_MIN).toBe(1);
      expect(SKILL_HINT_ORCHESTRATOR_ROLE_SIGNAL_MIN).toBe(2);
      const fleet = skill({
        id: "skill_fleet",
        name: "Codex Fleet",
        description: "Operator runbook for spawning and steering Codex delegate fleets for queue retries.",
        triggerReason: "orchestrating queue retry delegate fleets"
      });
      const bridge = skill({
        id: "skill_bridge",
        name: "Delegation Bridge",
        description: "Queue retry dialogue to use when working as a delegate on an assigned task.",
        triggerReason: "queue retry progress questions"
      });
      const bundle = bundleWithRetrieval(
        [fleet, bridge],
        { skill_fleet: 0, skill_bridge: 0 },
        "Assigned executor task: repair queue retries in this lane"
      );

      const detail = selectSkillHintCandidatesDetailed(bundle, { limit: 1 });
      expect(detail.find((candidate) => candidate.skillId === "skill_fleet")).toMatchObject({
        roleFit: "mismatch",
        selected: false,
        rejectReason: "role-mismatch"
      });
      expect(detail.find((candidate) => candidate.skillId === "skill_bridge")).toMatchObject({
        roleFit: "compatible",
        selected: true
      });
      expect(selectSkillHints(bundle, { limit: 1 }).map((hint) => hint.name)).toEqual(["Delegation Bridge"]);
    });

    it("preserves explicit skill requests and structured delegate-compatible roles", () => {
      const fleet = skill({
        id: "skill_fleet",
        name: "Codex Fleet",
        description: "Operator runbook for spawning and steering Codex delegate fleets.",
        triggerReason: "orchestrating delegated queue work",
        draftManifest: { skillHintRoles: ["orchestrator"] }
      });
      const delegateCompatible = skill({
        id: "skill_delegate",
        name: "Executor Checklist",
        description: "Queue retry verification checklist.",
        triggerReason: "queue retry verification",
        draftManifest: { skillHintRoles: ["executor", "reviewer"] }
      });
      expect(evaluateSkillHintRoleFit(fleet, "Assigned executor task: repair queue retries")).toMatchObject({
        fit: "mismatch",
        taskRole: "delegate",
        skillRole: "orchestrator-only",
        explicitRequest: false
      });
      expect(evaluateSkillHintRoleFit(fleet, "Assigned executor task: load Codex Fleet for queue retries")).toMatchObject({
        fit: "compatible",
        explicitRequest: true
      });
      expect(evaluateSkillHintRoleFit(delegateCompatible, "Assigned executor task: repair queue retries")).toMatchObject({
        fit: "compatible",
        skillRole: "delegate-compatible"
      });

      const explicitBundle = bundleWithRetrieval(
        [fleet],
        { skill_fleet: 0 },
        "Assigned executor task: load Codex Fleet for queue retries"
      );
      expect(selectSkillHints(explicitBundle).map((hint) => hint.name)).toEqual(["Codex Fleet"]);
    });
  });

  describe("lexical quality gate", () => {
    it("does not advertise a skill from generic review and implementation wording", () => {
      const review = skill({
        id: "skill_review",
        name: "Recent Commit Review",
        description: "Review recent code changes and implementation work.",
        triggerReason: "review commits changes implementation"
      });
      const bundle = bundleWithRetrieval([review], { skill_review: 0 }, "Review the recent implementation changes");

      expect(selectSkillHintCandidatesDetailed(bundle)[0]).toMatchObject({
        taskScore: 0,
        selected: false,
        rejectReason: "below-semantic-quality"
      });
      expect(selectSkillHints(bundle)).toEqual([]);
    });

    it("preserves a single distinctive product token and an explicit skill request", () => {
      const supabase = skill({
        id: "skill_supabase",
        name: "Supabase",
        description: "Operate Supabase projects.",
        triggerReason: "Supabase database operations"
      });
      const review = skill({
        id: "skill_review",
        name: "Recent Commit Review",
        description: "Review repository changes.",
        triggerReason: "review commits"
      });

      expect(selectSkillHints(bundleWithRetrieval([supabase, review], {}, "Check Supabase"))
        .map((hint) => hint.name)).toEqual(["Supabase"]);
      expect(selectSkillHints(bundleWithRetrieval([review], {}, "Load Recent Commit Review"))
        .map((hint) => hint.name)).toEqual(["Recent Commit Review"]);
    });
  });
});

describe("selectDelegationSkillPointers", () => {
  const pointerSkill = (overrides: Partial<SkillCandidate>): SkillCandidate => {
    const dataset = createDemoDataset();
    const base = dataset.skills[0]!;
    return {
      ...base,
      id: overrides.id ?? "skill_pointer_test",
      workspaceId: "ws_demo",
      projectId: undefined,
      name: overrides.name ?? "queue retry ops",
      description: overrides.description ?? "Operate the retry queue safely.",
      triggerReason: overrides.triggerReason ?? "retry queue backoff",
      status: "active",
      ...overrides
    };
  };

  const selectPointers = (
    skills: SkillCandidate[],
    input: { workspaceId: string; projectId?: string; text: string; limit?: number }
  ) => {
    const dataset = createDemoDataset();
    dataset.skills = skills;
    return selectDelegationSkillPointers(dataset, { actorId: "agent_codex", ...input });
  };

  it("selects metadata-only pointers by multi-token overlap", () => {
    const pointers = selectPointers(
      [pointerSkill({}), pointerSkill({ id: "skill_other", name: "compost rotation", description: "gardening", triggerReason: "compost soil" })],
      { workspaceId: "ws_demo", text: "Port the retry helper into the new queue module" }
    );
    expect(pointers).toEqual([
      {
        name: "queue retry ops",
        slug: "queue-retry-ops",
        loadPath: ".agents/skills/queue-retry-ops"
      }
    ]);
  });

  it("requires at least two overlapping tokens (single shared word is noise)", () => {
    const pointers = selectPointers(
      [pointerSkill({})],
      { workspaceId: "ws_demo", text: "unrelated errand that mentions queue once" }
    );
    expect(pointers).toEqual([]);
  });

  it("filters foreign scopes and terminal statuses, and caps at the limit", () => {
    const skills = [
      pointerSkill({ id: "skill_a", name: "queue retry ops" }),
      pointerSkill({ id: "skill_b", name: "retry queue drills", triggerReason: "queue retry drills" }),
      pointerSkill({ id: "skill_c", name: "queue retry graveyard", status: "deprecated" }),
      pointerSkill({ id: "skill_d", name: "queue retry archive", status: "archived" }),
      pointerSkill({ id: "skill_e", name: "queue retry foreign", workspaceId: "ws_other" }),
      pointerSkill({ id: "skill_f", name: "queue retry other project", projectId: "proj_other" }),
      pointerSkill({ id: "skill_g", name: "queue retry third", triggerReason: "retry queue third" })
    ];
    const pointers = selectPointers(skills, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      text: "fix the retry queue worker"
    });
    expect(pointers.length).toBe(2);
    const slugs = pointers.map((pointer) => pointer.slug);
    expect(slugs).not.toContain("queue-retry-graveyard");
    expect(slugs).not.toContain("queue-retry-archive");
    expect(slugs).not.toContain("queue-retry-foreign");
    expect(slugs).not.toContain("queue-retry-other-project");
  });

  it("returns nothing for empty or token-free text", () => {
    expect(selectPointers([pointerSkill({})], { workspaceId: "ws_demo", text: "" })).toEqual([]);
    expect(selectPointers([pointerSkill({})], { workspaceId: "ws_demo", text: "a an of" })).toEqual([]);
  });

  it("keeps foreign pre-publication pointers out, preserves same-owner pointers, and fails closed without an actor", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      pointerSkill({
        id: "skill_pointer_owned_candidate",
        name: "queue retry owned candidate",
        actorId: "agent_claude_code",
        status: "candidate"
      }),
      pointerSkill({
        id: "skill_pointer_foreign_candidate",
        name: "queue retry foreign candidate",
        actorId: "agent_readonly",
        status: "candidate"
      })
    ];
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      text: "fix the retry queue candidate"
    };

    expect(selectDelegationSkillPointers(dataset, { ...input, actorId: "agent_codex" }))
      .toEqual([expect.objectContaining({ slug: "queue-retry-owned-candidate" })]);
    expect(selectDelegationSkillPointers(dataset, input)).toEqual([]);
  });
});
