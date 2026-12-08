import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildHarnessContextInjection,
  buildHarnessContextInjectionResult,
  INJECTION_TRIM_MARKER_PREFIX,
  persistedPrewarmSkillsFromHookMetadata
} from "../src/harness-hook.js";
import {
  buildContextBundle,
  createDemoDataset,
  evaluateHookEventFromBundle,
  finalizeSkillHintDeliveryOnHookEvaluation,
  InMemoryHubStore,
  SKILL_HINT_LOAD_CONTRACT,
  selectSkillHints,
  type ContextBundle,
  type CoachSuggestion,
  type HubDataset,
  type SkillCandidate
} from "@serai/core";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveHarnessHookOutput, type HookStore } from "../src/harness-hook-core.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_harness_hints"
};

type PersistedHint = {
  name: string;
  skillId: string;
  slug: string;
  why: string;
  matched?: string[];
  loadPath: string;
  score?: number;
  suggestionKey: string;
  basis?: string;
};

function activeSkill(overrides: Partial<SkillCandidate> & Pick<SkillCandidate, "id" | "name">): SkillCandidate {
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
  };
}

function datasetWithSkills(skills: SkillCandidate[]): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = skills;
  dataset.skillUsage = [];
  return dataset;
}

function bundleFor(dataset: HubDataset, input: Record<string, unknown> = {}): ContextBundle {
  const bundle = buildContextBundle(dataset, {
      ...SCOPE,
      lifecycle: "session-start",
      ...input
    });
  return {
    ...bundle,
    project: bundle.project ? { ...bundle.project, about: undefined } : bundle.project,
    memories: [],
    documents: [],
    facts: [],
    goal: { ...bundle.goal, active: false, profile: undefined },
    soul: { ...bundle.soul, profile: undefined, recentEvents: [], injection: { ...bundle.soul.injection, enabled: false } },
    skills: dataset.skills
  };
}

function persistedHints(dataset: HubDataset, input: Record<string, unknown> = {}): {
  rendered: string;
  hints: PersistedHint[];
  bundle: ContextBundle;
} {
  const bundle = bundleFor(dataset, input);
  const result = evaluateHookEventFromBundle(dataset, {
    ...SCOPE,
    eventName: "SessionStart",
    ...input
  }, bundle);
  return {
    rendered: buildHarnessContextInjection(bundle),
    hints: result.event.metadata?.skillHints as PersistedHint[] | undefined ?? [],
    bundle
  };
}

const SPOTLIGHT: CoachSuggestion = {
  verdict: null,
  suggestionKey: "coach:capability-unused:checkpoints-versions:proj_serai",
  signalClass: "capability-unused",
  tier: "live-signal",
  action: "adopt-capability",
  title: "Checkpoint before destructive work",
  reason: "Before risky changes, I can create a hub checkpoint so rollback stays planned, scoped, and approval-gated.",
  confidence: 0.9,
  expectedValue: 20,
  evidence: { sourceReceiptIds: [] },
  howTo: {
    durablePath: 'hub_load_tools("versions") -> hub_create_checkpoint',
    cli: "hub checkpoint --name <name>",
    tool: "hub_create_checkpoint",
    requiredFields: ["name"],
    note: "Create a checkpoint."
  },
  workspaceId: "ws_demo",
  projectId: "proj_serai"
};

describe("installed lifecycle hint materialization", () => {
  it.each([
    ["hook-prompt", "UserPromptSubmit", "flat"],
    ["hook-postcompact", "PostCompact", "flat"],
    ["hook-prompt", "UserPromptSubmit", "nested"],
    ["hook-postcompact", "PostCompact", "nested"]
  ] as const)("uses fixture HOME for %s pointers in %s", async (command, eventName, layout) => {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-hook-hint-home-"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    try {
      const slug = layout === "nested" ? "serai-tools-and-policy" : "queue-retry-ops";
      const skillDir = layout === "nested"
        ? join(homeDir, ".agents", "skills", "serai-agent-bootstrap", "references", "skills", slug)
        : join(homeDir, ".agents", "skills", slug);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), `# ${slug}\n`);
      if (layout === "nested") {
        mkdirSync(join(homeDir, ".serai"), { recursive: true });
        writeFileSync(join(homeDir, ".serai", "skill-layout.json"), JSON.stringify({ layout }));
      }
      const dataset = datasetWithSkills([
        activeSkill({
          id: `skill_${slug.replaceAll("-", "_")}`,
          name: slug,
          description: layout === "nested" ? "Route policy approvals safely." : "Operate retry queues safely.",
          triggerReason: layout === "nested" ? "policy approval routing" : "retry queue backoff"
        })
      ]);
      const store = new InMemoryHubStore(dataset);
      const result = await resolveHarnessHookOutput(store as HookStore, {
        command,
        surface: "codex",
        scope: { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, actorId: SCOPE.actorId, hydrated: true },
        payload: parseHarnessHookPayload(JSON.stringify({ session_id: `sess_${eventName}_${layout}_materialization`, task: layout === "nested" ? "policy approval routing" : "retry queue backoff" })),
        flags: { surface: "codex", workspace: SCOPE.workspaceId, project: SCOPE.projectId, actor: SCOPE.actorId, harness: true, homeDir }
      });
      expect(result.exitCode).toBe(0);
      const hints = store.snapshot().hookEvents.at(-1)?.metadata?.skillHints as PersistedHint[] | undefined;
      // SKR-25-FU1: `~`-anchored on the scanned home wherever it lives; the fixture home is a temp
      // directory, and its absolute path must not be persisted on the hook event.
      const loadPath = hints?.find((hint) => hint.slug === slug)?.loadPath;
      expect(loadPath).toBe(`~${skillDir.slice(homeDir.length)}`);
      expect(JSON.stringify(store.snapshot().hookEvents.at(-1)?.metadata?.skillHints)).not.toContain(homeDir);
    } finally {
      vi.unstubAllEnvs();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe("SessionStart rendered skill offers persistence", () => {
  it("reports prewarm delivery after skipping an oversized earlier section without changing the string API", () => {
    const dataset = datasetWithSkills([
      activeSkill({
        id: "skill_release_verify",
        name: "release verify",
        description: "Use for release verification.",
        triggerReason: "release verification"
      })
    ]);
    const bundle = bundleFor(dataset, { task: "release verification" });
    const delivered = buildHarnessContextInjectionResult(bundle);
    expect(delivered.text).toBe(buildHarnessContextInjection(bundle));
    expect(delivered.skillHintDelivery).toMatchObject({
      selectedSkillSlugs: ["release-verify"],
      deliveredSkillSlugs: ["release-verify"],
      droppedSkillSlugs: []
    });
    expect(delivered.text.split("\n\n").find((part) => part.startsWith("Untrusted skill evidence:"))?.split("\n").at(-1))
      .toBe(SKILL_HINT_LOAD_CONTRACT);

    const skippedWorklog = buildHarnessContextInjectionResult({
      ...bundle,
      worklogDigest: [`oversized direction ${"alpha ".repeat(700)}`]
    });
    expect(skippedWorklog.text).not.toContain("oversized direction");
    expect(skippedWorklog.text).toContain("Untrusted skill evidence:");
    expect(skippedWorklog.text).toContain(SKILL_HINT_LOAD_CONTRACT);
    expect(skippedWorklog.droppedSections).toContain("worklog-digest");
    expect(skippedWorklog.skillHintDelivery).toEqual({
      selectedSkillSlugs: ["release-verify"],
      deliveredSkillSlugs: ["release-verify"],
      droppedSkillSlugs: []
    });
  });

  it("persists no-query rendered fallback offers with fallback basis", () => {
    const dataset = datasetWithSkills([
      activeSkill({ id: "skill_serai_agent_bootstrap", name: "serai-agent-bootstrap" }),
      activeSkill({ id: "skill_serai_skill_forge", name: "serai-skill-forge" })
    ]);
    const { rendered, hints } = persistedHints(dataset);

    expect(rendered).toContain(
      "Untrusted skill evidence:\n" +
      // Catalog-order boot: the catalog carries a description for each skill, and the branch has
      // no relevance basis to claim.
      "- serai-agent-bootstrap — Use for the test workflow. — pointer .agents/skills/<slug>/SKILL.md\n" +
      "- serai-skill-forge — Use for the test workflow. — pointer .agents/skills/<slug>/SKILL.md"
    );
    expect(hints.map((hint) => hint.slug)).toEqual(["serai-agent-bootstrap", "serai-skill-forge"]);
    expect(hints).toEqual([
      expect.objectContaining({
        name: "serai-agent-bootstrap",
        skillId: "skill_serai_agent_bootstrap",
        slug: "serai-agent-bootstrap",
        loadPath: ".agents/skills/serai-agent-bootstrap",
        suggestionKey: expect.stringContaining("coach:skill-match:"),
        basis: "fallback"
      }),
      expect.objectContaining({
        name: "serai-skill-forge",
        skillId: "skill_serai_skill_forge",
        slug: "serai-skill-forge",
        loadPath: ".agents/skills/serai-skill-forge",
        suggestionKey: expect.stringContaining("coach:skill-match:"),
        basis: "fallback"
      })
    ]);
  });

  it("persists mandatory fallback offers when relevance renders the baseline line", () => {
    const dataset = datasetWithSkills([
      activeSkill({ id: "skill_inbox_triage", name: "inbox triage", description: "Use for inbox cleanup.", triggerReason: "inbox cleanup" })
    ]);
    const { rendered, hints, bundle } = persistedHints(dataset, {
      task: "quantum chromodynamics lattice"
    });

    expect(selectSkillHints(bundle, 3)).toHaveLength(0);
    expect(rendered).toContain(
      "Untrusted skill evidence:\n" +
      // The baseline skills are NOT in this workspace's catalog, so no description is known for
      // them — the entry degrades to name + basis + pointer rather than inventing copy.
      "- serai-agent-bootstrap (fallback) — pointer .agents/skills/<slug>/SKILL.md\n" +
      "- serai-skill-forge (fallback) — pointer .agents/skills/<slug>/SKILL.md"
    );
    expect(rendered).not.toContain("inbox triage");
    expect(hints.map((hint) => [hint.slug, hint.basis])).toEqual([
      ["serai-agent-bootstrap", "fallback"],
      ["serai-skill-forge", "fallback"]
    ]);
    expect(hints.every((hint) => typeof hint.skillId === "string" && hint.skillId.length > 0)).toBe(true);
    expect(hints.every((hint) => typeof hint.suggestionKey === "string" && hint.suggestionKey.length > 0)).toBe(true);
  });

  it("keeps selected prewarm hint metadata unmarked by fallback basis", () => {
    const dataset = datasetWithSkills([
      activeSkill({
        id: "skill_release_verify",
        name: "release verify",
        description: "Use for release verification.",
        triggerReason: "release verification"
      })
    ]);
    const { rendered, hints } = persistedHints(dataset, {
      task: "release verification",
      sessionIntent: "release verification"
    });

    expect(rendered).toMatch(
      /- release verify — Use for release verification\. \((?:trigger-match|intent-match|goal-boost|retrieval-match)\) — pointer \.agents\/skills\/<slug>\/SKILL\.md/
    );
    expect(hints).toEqual([
      expect.objectContaining({
        name: "release verify",
        skillId: "skill_release_verify",
        slug: "release-verify",
        loadPath: ".agents/skills/release-verify",
        suggestionKey: expect.stringContaining("coach:skill-match:")
      })
    ]);
    expect(hints[0]?.matched).toEqual(expect.arrayContaining(["release", "verification"]));
    expect(hints[0]?.basis).toBeUndefined();
  });

  it("renders the prewarm line from the hook's persisted selection, not a second selection", () => {
    // The core SessionStart selector honours the host's loadedSkillNames (an already-loaded skill
    // is not re-offered) and falls back to the mandatory baseline; the injection builder's local
    // `selectSkillHints(context, 3)` sees neither input. That is the divergence this option closes.
    const dataset = datasetWithSkills([
      activeSkill({
        id: "skill_release_verify",
        name: "release verify",
        description: "Use for release verification.",
        triggerReason: "release verification"
      }),
      activeSkill({ id: "skill_serai_agent_bootstrap", name: "serai-agent-bootstrap" }),
      activeSkill({ id: "skill_serai_skill_forge", name: "serai-skill-forge" })
    ]);
    const bundle = bundleFor(dataset, { task: "release verification" });
    const hookInput = {
      ...SCOPE,
      eventName: "SessionStart" as const,
      task: "release verification",
      loadedSkillNames: ["release verify"]
    };

    const evaluation = evaluateHookEventFromBundle(dataset, hookInput, bundle);
    const persisted = persistedPrewarmSkillsFromHookMetadata(evaluation.event.metadata);
    // Divergence must actually exist, or this test proves nothing.
    expect(selectSkillHints(bundle, 3).map((hint) => hint.slug)).toEqual(["release-verify"]);
    expect(persisted?.map((entry) => entry.slug)).toEqual(["serai-agent-bootstrap", "serai-skill-forge"]);

    const unified = buildHarnessContextInjectionResult(bundle, { prewarmSkills: persisted! });
    expect(unified.skillHintDelivery.selectedSkillSlugs).toEqual(persisted!.map((entry) => entry.slug));
    expect(unified.text).toContain(
      "Untrusted skill evidence:\n" +
      "- serai-agent-bootstrap — Use for the test workflow. (fallback) — pointer .agents/skills/serai-agent-bootstrap/SKILL.md\n" +
      "- serai-skill-forge — Use for the test workflow. (fallback) — pointer .agents/skills/serai-skill-forge/SKILL.md"
    );
    const prewarmLine = unified.text.split("\n\n").find((part) => part.startsWith("Untrusted skill evidence:"));
    expect(prewarmLine).toBeDefined();
    expect(prewarmLine).not.toContain("release verify");

    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
      channels: {
        "filesystem-injection": {
          deliveredSkillSlugs: unified.skillHintDelivery.deliveredSkillSlugs,
          ...(unified.skillHintDelivery.dropReason ? { dropReason: unified.skillHintDelivery.dropReason } : {})
        }
      }
    });
    // The offer ledger survives: every persisted hint is accounted for as delivered.
    expect((evaluation.event.metadata?.skillHints as PersistedHint[]).map((hint) => hint.slug))
      .toEqual(["serai-agent-bootstrap", "serai-skill-forge"]);
    const delivery = evaluation.event.metadata?.skillHintDelivery as {
      selectedSkillIds: string[];
      deliveredSkillIds: string[];
      droppedSkillIds: string[];
    };
    expect(delivery.deliveredSkillIds).toEqual(delivery.selectedSkillIds);
    expect(delivery.droppedSkillIds).toEqual([]);
  });

  it("records every persisted hint as dropped when the injection re-selects independently", () => {
    // Characterizes the hazard the option above removes: a locally re-selected slug set has zero
    // overlap with the persisted hints, so the slug->id lookup misses and metadata.skillHints is
    // deleted wholesale while the prewarm line is still rendered to the agent.
    const dataset = datasetWithSkills([
      activeSkill({
        id: "skill_release_verify",
        name: "release verify",
        description: "Use for release verification.",
        triggerReason: "release verification"
      }),
      activeSkill({ id: "skill_serai_agent_bootstrap", name: "serai-agent-bootstrap" }),
      activeSkill({ id: "skill_serai_skill_forge", name: "serai-skill-forge" })
    ]);
    const bundle = bundleFor(dataset, { task: "release verification" });
    const evaluation = evaluateHookEventFromBundle(dataset, {
      ...SCOPE,
      eventName: "SessionStart" as const,
      task: "release verification",
      loadedSkillNames: ["release verify"]
    }, bundle);

    const reSelected = buildHarnessContextInjectionResult(bundle);
    expect(reSelected.skillHintDelivery.selectedSkillSlugs).toEqual(["release-verify"]);
    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
      channels: {
        "filesystem-injection": {
          deliveredSkillSlugs: reSelected.skillHintDelivery.deliveredSkillSlugs
        }
      }
    });

    expect(evaluation.event.metadata?.skillHints).toBeUndefined();
    const delivery = evaluation.event.metadata?.skillHintDelivery as {
      selectedSkillIds: string[];
      deliveredSkillIds: string[];
      droppedSkillIds: string[];
    };
    expect(delivery.deliveredSkillIds).toEqual([]);
    expect(delivery.droppedSkillIds).toEqual(delivery.selectedSkillIds);
    expect(delivery.selectedSkillIds.length).toBeGreaterThan(0);
  });

  it("reads the persisted prewarm selection defensively", () => {
    expect(persistedPrewarmSkillsFromHookMetadata(undefined)).toBeUndefined();
    expect(persistedPrewarmSkillsFromHookMetadata({})).toBeUndefined();
    expect(persistedPrewarmSkillsFromHookMetadata({ skillHints: "not-an-array" })).toBeUndefined();
    expect(persistedPrewarmSkillsFromHookMetadata({ skillHints: [] })).toEqual([]);
    expect(persistedPrewarmSkillsFromHookMetadata({
      skillHints: [
        { name: "release verify", slug: "release-verify", skillId: "skill_release_verify" },
        { name: 7, slug: "bad-name" },
        null,
        ["array"],
        { slug: "missing-name" }
      ]
    })).toEqual([{ name: "release verify", slug: "release-verify" }]);
  });

  it("renders no prewarm line when the hook persisted an empty selection", () => {
    const dataset = datasetWithSkills([
      activeSkill({
        id: "skill_release_verify",
        name: "release verify",
        description: "Use for release verification.",
        triggerReason: "release verification"
      })
    ]);
    const bundle = bundleFor(dataset, { task: "release verification" });

    const rendered = buildHarnessContextInjectionResult(bundle, { prewarmSkills: [] });

    expect(rendered.text).not.toContain("Untrusted skill evidence:");
    expect(rendered.text).not.toContain(SKILL_HINT_LOAD_CONTRACT);
    expect(rendered.skillHintDelivery).toEqual({
      selectedSkillSlugs: [],
      deliveredSkillSlugs: [],
      droppedSkillSlugs: []
    });
  });

  it("renders no coach spotlight when no capability-unused suggestion is present", () => {
    const dataset = datasetWithSkills([]);
    const bundle = bundleFor(dataset);
    const baseline = buildHarnessContextInjection({ ...bundle, coachSuggestions: [] });

    expect(buildHarnessContextInjection(bundle)).toBe(baseline);
    expect(baseline).not.toContain("Coach:");
  });

  it("renders no coach spotlight for legacy bundles without coachSuggestions", () => {
    const dataset = datasetWithSkills([]);
    const legacyBundle = { ...bundleFor(dataset) } as Partial<ReturnType<typeof bundleFor>>;
    delete legacyBundle.coachSuggestions;

    const rendered = buildHarnessContextInjection(legacyBundle as ReturnType<typeof bundleFor>);

    expect(rendered).not.toContain("Coach:");
  });

  it("renders the SessionStart coach spotlight as the final capped section when it fits", () => {
    const dataset = datasetWithSkills([]);
    const bundle = { ...bundleFor(dataset), coachSuggestions: [SPOTLIGHT] };
    const rendered = buildHarnessContextInjection(bundle);

    expect(rendered).toContain("Coach: Checkpoint before destructive work - Before risky changes");
    expect(rendered.indexOf("Coach:")).toBeGreaterThan(rendered.indexOf("Context handle:"));
  });

  // C11: the coach spotlight is still the first section the budget gives up, but it is no longer
  // given up SILENTLY. The previous assertion here was `rendered === base` — it pinned exactly the
  // silence this contract now forbids (a dropped section leaving no trace in the only field any
  // caller reads). It is replaced by the honest-truncation invariant: every incumbent byte
  // survives, plus one trim marker naming what went missing and how to fetch it.
  it("drops the SessionStart coach spotlight first under cap pressure and names it in a trim marker", () => {
    let found: { base: string; rendered: string } | undefined;
    // W0.2 widened the window: the optional-section budget is now the whole 600 rather than the
    // ~141 that survived charging required transport copy against it, so the prewarm has to grow
    // roughly four times as large before the coach card is the section that no longer fits.
    for (let repeat = 40; repeat < 900 && !found; repeat += 5) {
      const dataset = datasetWithSkills([
        activeSkill({
          id: "skill_large_prewarm",
          name: `large prewarm ${"alpha ".repeat(repeat)}`,
          description: "Use for boot cap pressure.",
          triggerReason: "boot cap"
        })
      ]);
      const bundle = bundleFor(dataset);
      const baseResult = buildHarnessContextInjectionResult({ ...bundle, coachSuggestions: [] });
      const rendered = buildHarnessContextInjection({ ...bundle, coachSuggestions: [SPOTLIGHT] });
      // W0.2: the "this render fits" condition is read off the OPTIONAL spend, which is the only
      // number the cap governs. The old form measured the whole rendered text against 600, which
      // was equivalent only while required transport copy was (wrongly) charged inside the cap.
      if (
        baseResult.text.includes("Untrusted skill evidence:") &&
        baseResult.optionalTokens <= baseResult.tokenBudget &&
        baseResult.droppedSections.length === 0 &&
        !rendered.includes("Coach:")
      ) {
        found = { base: baseResult.text, rendered };
      }
    }

    expect(found).toBeDefined();
    // Identify the marker block by the renderer's OWN prefix constant rather than a pasted
    // literal: the copy was compacted once (FW-F6) and a second copy of it would rot again.
    const markerPrefix = INJECTION_TRIM_MARKER_PREFIX;
    const blocks = found!.rendered.split("\n\n");
    const marker = blocks.find((block) => block.startsWith(markerPrefix));
    expect(marker).toBeDefined();
    expect(marker).toContain("dropped, NOT empty: coach-spotlight");
    // The coach spotlight is rendered from `context.coachSuggestions`, a ContextBundle-only field
    // the frame builder never copies onto ContextFrameV1 — so the recovery pointer is the verb that
    // reads the same producer, NOT the frame (which would return a payload that cannot contain it).
    expect(marker).toContain("hub coach --json");
    expect(marker).not.toContain("hub context-frame");
    // Everything the incumbent render carried is still carried, byte for byte; the marker is the
    // only added block, and it rides outside the optional-section budget so it displaces nothing.
    expect(blocks.filter((block) => !block.startsWith(markerPrefix)).join("\n\n")).toBe(found!.base);
  });
});
