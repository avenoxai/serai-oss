import { describe, expect, it } from "vitest";

import {
  buildHarnessContextInjectionResult,
  harnessNudgeReportsAutoUpdateIncomplete,
  renderSessionStartSkillsState,
  shouldFoldTestingStageBriefing,
  INJECTION_TRIM_MARKER_PREFIX
} from "../src/harness-hook.js";
import {
  countTokens,
  renderTestingStageBriefing,
  SKILL_HINT_BLOCK_POINTER_LINE,
  resolveSessionStartInjectionMaxTokens,
  scratchpadSessionStartNote,
  type ContextBundle,
  type SkillCandidate
} from "@serai/core";
import { DEFAULT_TUNING } from "@serai/core";

/**
 * W0.2 — the honest injection budget (DESIGN D14, §10 A14, §11 S6; L3 §2a).
 *
 * Three defects, one shape. `frame.sessionStartInjectionMaxTokens` documented itself as the
 * OPTIONAL-section budget with required transport copy "reserved outside it", and the builder
 * seeded its running total with that required copy instead — scope + governance + the
 * internal-testing-stage briefing measure ~459 mixed tokens, so 600 bought ~141 for fourteen
 * sections. `skill-prewarm` sat at priority 11 needing 139 for even a single degraded entry, so it
 * was not unlucky, it was unreachable: the live banner reported it dropped on every boot. And the
 * drift/provenance nags were appended AFTER the render, outside the cap entirely, so every session
 * reliably said "your skills are stale" and reliably failed to say which skill to load.
 *
 * These tests pin the repaired contract end to end, in the tokenizer's own units.
 */

const TESTING_STAGE = {
  enabled: true,
  minNotesPerSession: 2,
  nudgeEveryNToolCalls: 12,
  source: "profile"
} as const;

function skill(overrides: Partial<SkillCandidate> & Pick<SkillCandidate, "id" | "name">): SkillCandidate {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    description: "Use for the test workflow.",
    triggerReason: "test workflow",
    status: "active",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    createdAt: "2026-05-17T12:00:00.000Z",
    updatedAt: "2026-05-17T12:00:00.000Z",
    ...overrides
  } as SkillCandidate;
}

const THREE_SKILLS = [
  skill({
    id: "skill_serai_approvals",
    name: "serai-approvals",
    description: "Request and resolve Serai approval gates before gated external calls.",
    draftContent: "x".repeat(6_200)
  }),
  skill({
    id: "skill_release_verify",
    name: "release verify",
    description: "Use for release verification: gate, deploy and rollback checks.",
    draftContent: "x".repeat(3_400)
  }),
  skill({
    id: "skill_serai_receipts",
    name: "serai-receipts-versioning",
    description: "Inspect the receipt audit trail and operate the version ledger.",
    draftContent: "x".repeat(9_100)
  })
];

const THREE_PERSISTED = [
  { name: "serai-approvals", slug: "serai-approvals", why: "trigger-match" },
  { name: "release verify", slug: "release-verify", why: "intent-match" },
  { name: "serai-receipts-versioning", slug: "serai-receipts-versioning", why: "retrieval-match" }
];

type MemoryFixture = { subject: string; content: string };

function admittedMemoryItems(memories: readonly MemoryFixture[]) {
  return memories.map((memory, index) => ({
    id: `retr_budget_${index}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "memories",
    sourceId: `memory_budget_${index}`,
    citationId: `cite_memory_budget_${index}`,
    title: memory.subject,
    content: memory.content,
    score: 1,
    tokenCount: 10,
    scopePath: `memories/memory_budget_${index}`,
    semanticPath: "project.fact",
    redactedForEmbedding: false
  }));
}

/**
 * The operator's real SessionStart posture, as measured in L3 §2a: internal-testing stage on,
 * pending approvals, an assigned-work queue, memories, a worklog digest, a context handle, a goal,
 * an intent, a project charter — and a three-entry skill prewarm competing with all of it.
 */
function livePostureBundle(overrides: Record<string, unknown> = {}): ContextBundle {
  const memories = (overrides.memories as MemoryFixture[] | undefined) ?? [
    { subject: "deploy", content: "single lane; forward-only migrations" },
    { subject: "review", content: "adversarial review before integration" }
  ];
  return {
    workspace: { id: "ws_demo", name: "Northwind" },
    project: { id: "proj_serai", name: "Serai", about: "Agent-neutral control plane for external agents." },
    testingStage: TESTING_STAGE,
    contractHash: "abcdef0123456789aaaa",
    contextSnapshotId: "snap_abc123",
    approvals: [
      { id: "approval_pending", status: "pending", toolName: "github.push_branch", riskLevel: "write" }
    ],
    pendingWork: {
      taskCount: 2,
      tasksTruncated: false,
      cyclesTruncated: false,
      cycles: [],
      tasks: [
        { id: "01997bf4-0f0a-7c3d-9a6b-4f8e2b1c0000", kind: "review", title: "Verify the nightly sweep", ageBucket: "2d" },
        { id: "01997bf4-0f0a-7c3d-9a6b-4f8e2b1c0001", kind: "review", title: "Close the deploy receipt", ageBucket: "1d" }
      ]
    },
    memories,
    items: admittedMemoryItems(memories),
    worklogDigest: ["moved the injection budget onto a knob", "landed the in-band trim marker"],
    goal: { active: true, profile: { name: "Ship the autoskill wave" } },
    intent: { active: true, text: "make the prewarm reachable" },
    skills: THREE_SKILLS,
    ...overrides
  } as unknown as ContextBundle;
}

const prewarmSection = (text: string) =>
  text.split("\n\n").find((part) => part.startsWith("Untrusted skill evidence:"));
const prewarmEntryLines = (text: string) =>
  (prewarmSection(text) ?? "").split("\n").filter((line) => line.startsWith("- "));
const markerBlock = (text: string) =>
  text.split("\n\n").find((part) => part.startsWith(INJECTION_TRIM_MARKER_PREFIX));

describe("W0.2 — required copy is charged outside the optional-section cap", () => {
  it("reports the two halves separately, and never subtracts required copy from the budget", () => {
    const result = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });

    // The always-included copy the L3 audit measured. Asserted as a band, not a literal: the
    // briefing is shared copy and an unrelated wording edit must not flip this red, while a
    // collapse to nothing or an explosion past the cap must.
    expect(result.requiredTokens).toBeGreaterThan(300);
    expect(result.requiredTokens).toBeLessThan(700);
    // …and it is genuinely OUTSIDE the cap: the optional spend alone respects it.
    expect(result.optionalTokens).toBeLessThanOrEqual(result.tokenBudget);
    expect(result.tokensConsumed).toBeGreaterThan(result.tokenBudget);
  });

  it("gives the optional sections the whole cap, not the cap minus the briefing", () => {
    const withStage = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });
    const withoutStage = buildHarnessContextInjectionResult(
      livePostureBundle({ testingStage: undefined }),
      { prewarmSkills: THREE_PERSISTED }
    );

    // The ~300-token briefing changes `requiredTokens` and NOTHING about which sections were
    // admitted. Before W0.2 turning the stage on deterministically evicted several of them.
    expect(withStage.requiredTokens).toBeGreaterThan(withoutStage.requiredTokens);
    expect(withStage.optionalTokens).toBe(withoutStage.optionalTokens);
    expect(withStage.droppedSections).toEqual(withoutStage.droppedSections);
    expect(withStage.selectedCount).toBe(withoutStage.selectedCount);
  });

  it("accounts every rendered block: required + optional + marker = tokensConsumed", () => {
    const result = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });
    const blockSum = result.text.split("\n\n").reduce((sum, block) => sum + countTokens(block, "mixed"), 0);

    expect(result.tokensConsumed).toBe(blockSum);
    const markerCost = markerBlock(result.text) ? countTokens(markerBlock(result.text)!, "mixed") : 0;
    expect(result.tokensConsumed).toBe(result.requiredTokens + result.optionalTokens + markerCost);
  });

  it("reports both halves in the trim marker so the cap can be diagnosed from the injection", () => {
    // Force a drop set: a cap of 1 admits nothing optional at all.
    const result = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      injectionTokenCap: 1
    });
    const marker = markerBlock(result.text)!;

    expect(marker).toContain(`required=${result.requiredTokens} optional=${result.optionalTokens}/1 token`);
    expect(result.optionalTokens).toBe(0);
  });
});

describe("W0.2 — the knob documents the contract the builder implements", () => {
  it("states that required copy is charged outside the cap", () => {
    const knob = DEFAULT_TUNING.knobs["frame.sessionStartInjectionMaxTokens"];

    expect(knob).toBeDefined();
    expect(knob!.rationale).toMatch(/outside it/);
    expect(knob!.rationale).toMatch(/never subtracted from it/);
    expect(knob!.rationale).toMatch(/optional-section budget/i);
  });

  it("computes the documented contract rather than trusting the sentence", () => {
    // The doc's claim, executed: a render whose required copy alone exceeds the cap must still
    // admit optional sections, because the cap never saw that copy.
    const cap = resolveSessionStartInjectionMaxTokens();
    const briefing = renderTestingStageBriefing(TESTING_STAGE, "cli")!;
    const result = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });

    expect(countTokens(briefing, "mixed")).toBeGreaterThan(200);
    expect(result.requiredTokens).toBeGreaterThan(countTokens(briefing, "mixed"));
    expect(result.selectedCount).toBeGreaterThan(0);
    expect(result.optionalTokens).toBeLessThanOrEqual(cap);
    expect(result.tokenBudget).toBe(cap);
  });
});

describe("W0.2 — skill-prewarm has a reserved floor and outranks enrichment", () => {
  it("delivers the prewarm under the live posture the old budget starved", () => {
    const result = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });

    expect(result.droppedSections).not.toContain("skill-prewarm");
    expect(prewarmEntryLines(result.text).length).toBeGreaterThanOrEqual(1);
    expect(result.skillHintDelivery.deliveredSkillSlugs.length).toBeGreaterThanOrEqual(1);
  });

  it("holds a floor for the prewarm that earlier sections cannot spend", () => {
    // A cap that fits the high-priority sections and little else. Without the reserve the greedy
    // first-fit loop hands every token to approvals/pending-work and the prewarm never renders.
    const cap = 220;
    const result = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      injectionTokenCap: cap
    });

    expect(result.droppedSections).not.toContain("skill-prewarm");
    expect(prewarmEntryLines(result.text).length).toBeGreaterThanOrEqual(1);
    // The floor is a floor, not a licence: the optional spend still respects the cap.
    expect(result.optionalTokens).toBeLessThanOrEqual(cap);
  });

  it("degrades the prewarm to the entries that fit and names the rest as dropped", () => {
    // Sweep down until the section sheds an entry; the exact cap is copy-dependent, the ladder is
    // not. Two delivered plus one recorded as budget-dropped is the shape the brief asks for.
    let squeezed: ReturnType<typeof buildHarnessContextInjectionResult> | undefined;
    for (let cap = 400; cap >= 120 && !squeezed; cap -= 4) {
      const probe = buildHarnessContextInjectionResult(
        livePostureBundle({ approvals: [], pendingWork: undefined, memories: [], worklogDigest: [] }),
        { prewarmSkills: THREE_PERSISTED, injectionTokenCap: cap }
      );
      if (probe.skillHintDelivery.deliveredSkillSlugs.length === 2) squeezed = probe;
    }

    expect(squeezed, "some cap must deliver exactly two of the three prewarm entries").toBeDefined();
    expect(prewarmEntryLines(squeezed!.text)).toHaveLength(2);
    expect(squeezed!.skillHintDelivery.deliveredSkillSlugs).toEqual([
      "serai-approvals",
      "release-verify"
    ]);
    // The third is named as dropped, with the reason — never silently absent from the ledger.
    expect(squeezed!.skillHintDelivery.droppedSkillSlugs).toEqual(["serai-receipts-versioning"]);
    expect(squeezed!.skillHintDelivery.dropReason).toBe("budget");
  });

  it("ranks the prewarm ahead of worklog, memories, the context handle, goal, intent, about and soul", () => {
    const result = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      injectionTokenCap: 4_000
    });
    const offsetOf = (needle: string) => {
      const offset = result.text.indexOf(needle);
      expect(offset, `missing section: ${needle}`).toBeGreaterThanOrEqual(0);
      return offset;
    };

    const prewarm = offsetOf("Untrusted skill evidence:");
    for (const later of [
      "Worklog (recent direction):",
      "Relevant memories:",
      "Context handle:",
      "Active goal:",
      "Session intent:",
      "Project about:"
    ]) {
      expect(prewarm, `${later} must rank below the prewarm`).toBeLessThan(offsetOf(later));
    }
    // …and still below the authority/action/recovery sections it never outranked.
    expect(offsetOf("Pending approvals")).toBeLessThan(prewarm);
    expect(offsetOf("Pending work assigned to you")).toBeLessThan(prewarm);
  });
});

// Revise round 1 (review MAJOR-2): the dense advertisement arms gained a pointer floor in W0.2, so
// `renderSkillAdvertisementBlock` can now emit a line that names NO skill. The CLI seam was still
// reading its delivered set off the selection, so a 60-skill `full-index` catalog recorded 60 offers
// against an injection containing zero skill names — the exact "an offer is never counted as a load"
// rule this lane's own pointer documentation claims to keep.
describe("W0.2 — the dense-arm pointer floor records zero delivered skills", () => {
  const denseBundle = (count: number): ContextBundle => livePostureBundle({
    skills: Array.from({ length: count }, (_, index) => skill({
      id: `skill_dense_${index}`,
      name: `dense catalog entry ${index}`,
      description: `Dense catalog entry ${index} for the advertisement arm.`
    }))
  });

  it("records every catalog slug while the catalog itself is rendered", () => {
    const result = buildHarnessContextInjectionResult(denseBundle(3), {
      advertisementMode: "full-index",
      injectionTokenCap: 4_000
    });

    expect(result.text).toContain("dense catalog entry 0");
    expect(result.skillHintDelivery.deliveredSkillSlugs.length).toBe(3);
  });

  it("records NONE once the catalog degrades to the pointer line", () => {
    const result = buildHarnessContextInjectionResult(denseBundle(60), {
      advertisementMode: "full-index",
      injectionTokenCap: 4_000
    });

    // The 60-entry catalog cannot fit the block's own default ceiling, so the core renderer returns
    // the pointer — which names no skill.
    expect(result.text).toContain(SKILL_HINT_BLOCK_POINTER_LINE);
    expect(result.text).not.toContain("dense catalog entry");
    expect(result.skillHintDelivery.deliveredSkillSlugs).toEqual([]);
    // …and the selection is still reported, as dropped, so the ledger balances.
    expect(result.skillHintDelivery.selectedSkillSlugs.length).toBe(60);
    expect(result.skillHintDelivery.droppedSkillSlugs.length).toBe(60);
    expect(result.skillHintDelivery.dropReason).toBe("budget");
  });

  it("applies the same rule to the compact-categories arm", () => {
    const delivered = (count: number) => buildHarnessContextInjectionResult(denseBundle(count), {
      advertisementMode: "compact-categories",
      injectionTokenCap: 4_000
    }).skillHintDelivery.deliveredSkillSlugs.length;

    // The compact arm is one line per CATEGORY, so it survives far longer; whatever the boundary is,
    // a delivered count of zero and a rendered catalog must never co-occur.
    for (const count of [3, 60]) {
      const result = buildHarnessContextInjectionResult(denseBundle(count), {
        advertisementMode: "compact-categories",
        injectionTokenCap: 4_000
      });
      const renderedPointer = result.text.includes(SKILL_HINT_BLOCK_POINTER_LINE);
      expect(result.skillHintDelivery.deliveredSkillSlugs.length === 0, `count ${count}`)
        .toBe(renderedPointer);
    }
    expect(delivered(3)).toBeGreaterThan(0);
  });
});

describe("renderSessionStartSkillsState", () => {
  it("stays silent when every installed artifact is converged", () => {
    expect(renderSessionStartSkillsState({})).toBeUndefined();
    expect(renderSessionStartSkillsState({
      divergedSlugs: [],
      unstampedSlugs: [],
      localChanges: 0
    })).toBeUndefined();
  });

  // Revise round 1 (review MAJOR-4): the verb has to be the one that converges THAT condition.
  // The first cut recommended bare `hub update` for everything, which refuses a locally-modified
  // copy outright and cannot push a local edit up to the hub at all.
  describe("the verb matches the condition", () => {
    it("names `hub update` for a shipped copy that is merely unstamped", () => {
      expect(renderSessionStartSkillsState({ unstampedSlugs: ["serai-memory"] }))
        .toBe("skills: 1 shipped copy unstamped — `hub update`.");
    });

    it("names `hub update --include-local-modified` for a diverged (locally modified) copy", () => {
      expect(renderSessionStartSkillsState({ divergedSlugs: ["serai-memory"] }))
        .toBe("skills: 1 shipped copy locally modified — `hub update --include-local-modified`.");
    });

    it("names `hub sync-skills` for local skill changes the hub does not have", () => {
      expect(renderSessionStartSkillsState({ localChanges: 2 }))
        .toBe("skills: 2 local skill changes not in the hub — `hub sync-skills`.");
    });

    it("collapses diverged + unstamped onto the superset verb, never two `hub update` forms", () => {
      const state = renderSessionStartSkillsState({
        divergedSlugs: ["a"],
        unstampedSlugs: ["b", "c"]
      })!;

      expect(state).toBe("skills: 3 shipped copies locally modified — `hub update --include-local-modified`.");
      expect(state.match(/hub update/g)).toHaveLength(1);
    });

    it("carries at most two verbs, one per direction, in one sentence", () => {
      const state = renderSessionStartSkillsState({
        divergedSlugs: ["a"],
        unstampedSlugs: ["b"],
        localChanges: 3
      })!;

      expect(state.split("\n")).toHaveLength(1);
      expect(state).toBe(
        "skills: 2 shipped copies locally modified — `hub update --include-local-modified`; " +
        "3 local skill changes not in the hub — `hub sync-skills`."
      );
      expect(state.match(/`[^`]+`/g)).toHaveLength(2);
    });

    it("singularises each clause independently", () => {
      expect(renderSessionStartSkillsState({ unstampedSlugs: ["a"], localChanges: 1 }))
        .toBe(
          "skills: 1 shipped copy unstamped — `hub update`; " +
          "1 local skill change not in the hub — `hub sync-skills`."
        );
    });
  });

  // Revise round 1 (review MAJOR-3): the first cut summed three producers into one
  // "N artifacts not converged", and a locally edited shipped skill is BOTH a drift change and a
  // provenance divergence — so one artifact was reported as two. There is no combined total now;
  // each clause counts its own disjoint producer and says what kind of thing it counted.
  describe("no number double-counts", () => {
    it("reports a locally edited shipped skill as one copy and one change, never as two artifacts", () => {
      const state = renderSessionStartSkillsState({ divergedSlugs: ["serai-memory"], localChanges: 1 })!;

      expect(state).toBe(
        "skills: 1 shipped copy locally modified — `hub update --include-local-modified`; " +
        "1 local skill change not in the hub — `hub sync-skills`."
      );
      expect(state).not.toContain("2");
      expect(state).not.toContain("artifact");
    });

    it("counts provenance copies by slug, so the two provenance lists cannot overlap", () => {
      // `computeSkillProvenanceDrift` partitions installed skills, so diverged and unstamped are
      // disjoint by construction and their lengths add up to a real count of distinct copies.
      expect(renderSessionStartSkillsState({ divergedSlugs: ["a", "b"], unstampedSlugs: ["c"] }))
        .toContain("3 shipped copies");
    });

    it("ignores a negative local-change count instead of rendering a nonsense total", () => {
      expect(renderSessionStartSkillsState({ localChanges: -5 })).toBeUndefined();
      expect(renderSessionStartSkillsState({ localChanges: -5, unstampedSlugs: ["a"] }))
        .toBe("skills: 1 shipped copy unstamped — `hub update`.");
    });
  });

  describe("a verb the injection reports as failing is never recommended", () => {
    it("swaps the pull verb for the diagnosis one when auto-update is incomplete", () => {
      const state = renderSessionStartSkillsState({
        divergedSlugs: ["a", "b"],
        unstampedSlugs: ["c"],
        autoUpdateIncomplete: true,
        surface: "claude-code"
      })!;

      expect(state).toBe(
        "skills: 3 shipped copies out of sync, auto-update incomplete for claude-code — see `hub doctor`."
      );
      expect(state).not.toContain("hub update");
    });

    it("keeps the push verb, because a failed pull says nothing about a push", () => {
      const state = renderSessionStartSkillsState({
        divergedSlugs: ["a"],
        localChanges: 2,
        autoUpdateIncomplete: true,
        surface: "codex"
      })!;

      expect(state).toContain("see `hub doctor`");
      expect(state).toContain("2 local skill changes not in the hub — `hub sync-skills`");
      expect(state).not.toContain("hub update");
    });

    it("names no surface when the caller does not know one", () => {
      expect(renderSessionStartSkillsState({ unstampedSlugs: ["a"], autoUpdateIncomplete: true }))
        .toBe("skills: 1 shipped copy out of sync, auto-update incomplete — see `hub doctor`.");
    });

    it("stays silent on an incomplete auto-update with nothing actually out of sync", () => {
      // The harness self-update line already states this in full; a second sentence repeating it
      // would spend budget to say nothing new.
      expect(renderSessionStartSkillsState({ autoUpdateIncomplete: true, surface: "claude-code" }))
        .toBeUndefined();
    });
  });

  // Revise round 1 (review MAJOR-1): in hub-owned mode the hub's own session sync is the authority.
  // The local probes must not run there (their verbs do not converge anything in that mode, and
  // `probeSkillSyncDrift` commits the local sync manifest), so the summary is the whole story.
  describe("hub-owned mode reads the hub's sync summary and nothing else", () => {
    it("stays silent on a clean hub-owned sync", () => {
      expect(renderSessionStartSkillsState({
        hubOwnedSync: { pushed: 3, pulled: 2, conflicts: 0 }
      })).toBeUndefined();
    });

    it("names the conflicts and the preview verb, never `hub update`", () => {
      const state = renderSessionStartSkillsState({
        hubOwnedSync: { pushed: 1, pulled: 0, conflicts: 2, conflictSlugs: ["alpha", "beta"] }
      })!;

      expect(state).toBe("skills: 2 hub-owned sync conflicts (alpha, beta) — preview with `hub sync-skills`.");
      expect(state).not.toContain("hub update");
    });

    it("caps the named conflict slugs and singularises one conflict", () => {
      expect(renderSessionStartSkillsState({
        hubOwnedSync: { pushed: 0, pulled: 0, conflicts: 1, conflictSlugs: ["only"] }
      })).toBe("skills: 1 hub-owned sync conflict (only) — preview with `hub sync-skills`.");
      expect(renderSessionStartSkillsState({
        hubOwnedSync: { pushed: 0, pulled: 0, conflicts: 5, conflictSlugs: ["a", "b", "c", "d", "e"] }
      })).toBe("skills: 5 hub-owned sync conflicts (a, b, c) — preview with `hub sync-skills`.");
    });

    it("routes a degraded hub-owned sync at the diagnosis verb", () => {
      expect(renderSessionStartSkillsState({
        hubOwnedSync: { pushed: 0, pulled: 0, conflicts: 0, skillsSyncDegraded: "scope_unavailable" }
      })).toBe("skills: hub-owned sync degraded (scope_unavailable) — see `hub doctor`.");
    });

    it("ignores local probe input entirely when a hub-owned summary is present", () => {
      // Defensive: a caller that wrongly supplies both must not get a local verb. The hub-owned
      // branch returns before any local signal is read.
      expect(renderSessionStartSkillsState({
        hubOwnedSync: { pushed: 0, pulled: 0, conflicts: 0 },
        divergedSlugs: ["a", "b"],
        localChanges: 9,
        unstampedSlugs: ["c"]
      })).toBeUndefined();
    });
  });
});

describe("harnessNudgeReportsAutoUpdateIncomplete", () => {
  it("is false for no nudge and for a converged one", () => {
    expect(harnessNudgeReportsAutoUpdateIncomplete(undefined)).toBe(false);
    expect(harnessNudgeReportsAutoUpdateIncomplete("")).toBe(false);
    expect(harnessNudgeReportsAutoUpdateIncomplete(
      "Serai harness provenance metadata refreshed to 2026.09.12 (abcdef012345)."
    )).toBe(false);
  });

  it.each([
    "Serai harness auto-update incomplete for claude-code. Run `hub update` to inspect and retry.",
    "Serai harness auto-update partially applied for codex. Applied: codex/skills.",
    "Serai harness auto-update failed for claude-code. No harness changes were applied."
  ])("is true for %s", (nudge) => {
    expect(harnessNudgeReportsAutoUpdateIncomplete(nudge)).toBe(true);
  });
});

describe("W0.2 — the skills-state nag is budgeted and ranked below the prewarm", () => {
  const SKILLS_STATE = renderSessionStartSkillsState({ unstampedSlugs: ["a", "b", "c"] })!;

  it("renders the nag after the prewarm, never before it", () => {
    const result = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      skillsState: SKILLS_STATE,
      injectionTokenCap: 4_000
    });

    expect(result.text).toContain(SKILLS_STATE);
    expect(result.text.indexOf("Untrusted skill evidence:")).toBeLessThan(result.text.indexOf(SKILLS_STATE));
  });

  it("charges the nag to the budget, so it can be dropped and is then named", () => {
    const withoutNag = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });
    const withNag = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      skillsState: SKILLS_STATE
    });

    // A budgeted section is a candidate, unlike the old post-render append.
    expect(withNag.candidateCount).toBe(withoutNag.candidateCount + 1);

    const starved = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      skillsState: SKILLS_STATE,
      injectionTokenCap: 1
    });
    expect(starved.text).not.toContain(SKILLS_STATE);
    expect(starved.droppedSections).toContain("skills-state");
    expect(markerBlock(starved.text)).toContain("skills-state");
    expect(markerBlock(starved.text)).toContain("hub doctor --json");
  });

  it("loses to the prewarm when only one of them fits", () => {
    let contested: ReturnType<typeof buildHarnessContextInjectionResult> | undefined;
    for (let cap = 300; cap >= 60 && !contested; cap -= 2) {
      const probe = buildHarnessContextInjectionResult(livePostureBundle(), {
        prewarmSkills: THREE_PERSISTED,
        skillsState: SKILLS_STATE,
        injectionTokenCap: cap
      });
      if (probe.droppedSections.includes("skills-state")) contested = probe;
    }

    expect(contested, "some cap must drop the nag").toBeDefined();
    expect(contested!.droppedSections).not.toContain("skill-prewarm");
    expect(prewarmEntryLines(contested!.text).length).toBeGreaterThanOrEqual(1);
  });

  it("renders nothing for a blank state rather than an empty block", () => {
    const blank = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      skillsState: "   "
    });
    const absent = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });

    expect(blank.text).toBe(absent.text);
    expect(blank.candidateCount).toBe(absent.candidateCount);
  });
});

// Revise round 1 (review MAJOR-6): the fold is allowlisted by SessionStart source. The first cut
// denylisted `startup`, which silently folded on `clear` — a source that empties the context window
// by definition, so the briefing the fold assumes was "already read" was never in that context.
describe("shouldFoldTestingStageBriefing", () => {
  it.each(["resume", "compact"])("folds on %s — the transcript is restored or summarised", (source) => {
    expect(shouldFoldTestingStageBriefing(source)).toBe(true);
  });

  it.each(["startup", "clear"])("keeps the full briefing on %s — the window starts empty", (source) => {
    expect(shouldFoldTestingStageBriefing(source)).toBe(false);
  });

  it("keeps the full briefing for an absent or unknown source", () => {
    // An allowlist cannot acquire the `clear` bug when a new source appears: the unknown case is
    // wasteful at worst, never silencing.
    expect(shouldFoldTestingStageBriefing(undefined)).toBe(false);
    expect(shouldFoldTestingStageBriefing("")).toBe(false);
    expect(shouldFoldTestingStageBriefing("some-future-source")).toBe(false);
  });
});

describe("W0.2 — the testing-stage briefing folds after the first turn", () => {
  it("renders the full briefing when the caller does not fold", () => {
    const result = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });
    const briefing = scratchpadSessionStartNote({ transport: "cli", testingStage: TESTING_STAGE })!;

    expect(result.text).toContain(briefing);
  });

  it("folds to the one-liner, buying real optional room back", () => {
    const first = buildHarnessContextInjectionResult(livePostureBundle(), { prewarmSkills: THREE_PERSISTED });
    const later = buildHarnessContextInjectionResult(livePostureBundle(), {
      prewarmSkills: THREE_PERSISTED,
      foldTestingStageBriefing: true
    });
    const briefing = scratchpadSessionStartNote({ transport: "cli", testingStage: TESTING_STAGE })!;

    expect(later.text).not.toContain(briefing);
    expect(later.text.toLowerCase()).toContain("internal testing stage");
    expect(later.text).toContain("hub scratchpad write --kind");
    expect(first.requiredTokens - later.requiredTokens).toBeGreaterThan(150);
  });

  it("stays silent under the scratchpad kill switch instead of resurrecting the copy", () => {
    const previous = process.env.SERAI_SCRATCHPAD_ENABLED;
    process.env.SERAI_SCRATCHPAD_ENABLED = "0";
    try {
      const result = buildHarnessContextInjectionResult(livePostureBundle(), {
        prewarmSkills: THREE_PERSISTED,
        foldTestingStageBriefing: true
      });
      expect(result.text.toLowerCase()).not.toContain("internal testing stage");
      expect(result.text).not.toContain("hub scratchpad write --kind");
    } finally {
      if (previous === undefined) delete process.env.SERAI_SCRATCHPAD_ENABLED;
      else process.env.SERAI_SCRATCHPAD_ENABLED = previous;
    }
  });

  it("does not fold when the stage is off — there is nothing to fold", () => {
    const off = buildHarnessContextInjectionResult(livePostureBundle({ testingStage: undefined }), {
      prewarmSkills: THREE_PERSISTED,
      foldTestingStageBriefing: true
    });
    const unfolded = buildHarnessContextInjectionResult(livePostureBundle({ testingStage: undefined }), {
      prewarmSkills: THREE_PERSISTED
    });

    expect(off.text).toBe(unfolded.text);
  });
});
