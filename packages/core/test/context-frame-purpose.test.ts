import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle, renderCompactContextFrame, COMPACT_FRAME_RULE_LINE } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createHarnessProfile } from "../src/harness.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import type { SkillCandidate } from "../src/types.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";

// Seed a project-scoped operating mode so buildContextBundle's resolveActiveMode picks it up.
// resolveActiveMode matches surface EXACTLY; the demo profiles are surface "all"/"mcp", so a
// surface:"codex" profile is the only match for the ws_demo/proj_serai/codex scope used here.
function seedProjectMode(
  dataset: ReturnType<typeof createDemoDataset>,
  mode: string,
  enforcement: "advisory" | "binding"
) {
  const profile = createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex", enforcement });
  profile.rules.mode = mode;
  dataset.harnessProfiles.push(profile);
}

const base = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "review context frame purposes"
};

function purposeInput(purpose: string, extra: Record<string, unknown> = {}) {
  return { ...base, framePurpose: purpose, ...extra } as Parameters<typeof buildContextBundle>[1] & { framePurpose: string };
}

function tuningWithCompactBudget(maxTokens: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["frame.gateMaxTokens"];
  if (!knob) throw new Error("missing frame.gateMaxTokens");
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.compact.${maxTokens}`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "frame.gateMaxTokens": { ...knob, value: maxTokens }
    }
  };
}

function tuningWithSkillHintSelection(input: { limit: number; floor: number; dominanceRatio: number }): HubTuning {
  const limit = DEFAULT_TUNING.knobs["hints.skillDefaultLimit"];
  const floor = DEFAULT_TUNING.knobs["hints.skillScoreFloor"];
  const dominanceRatio = DEFAULT_TUNING.knobs["hints.skillDominanceRatio"];
  if (!limit || !floor || !dominanceRatio) throw new Error("missing skill-hint selection tuning");
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.skill-hint-selection`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "hints.skillDefaultLimit": { ...limit, value: input.limit },
      "hints.skillScoreFloor": { ...floor, value: input.floor },
      "hints.skillDominanceRatio": { ...dominanceRatio, value: input.dominanceRatio }
    }
  };
}

function skill(id: string, name: string): SkillCandidate {
  const dataset = createDemoDataset();
  return {
    ...dataset.skills[0]!,
    id,
    name,
    description: "Use for release verification.",
    triggerReason: "release verification deploy"
  };
}

describe("context-frame purposes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves no-purpose compatibility: no default budget and full cold contract body", () => {
    const bundle = buildContextBundle(createDemoDataset(), base);
    const frame = buildContextFrameFromBundle(bundle);
    expect(frame.diagnostics.budget).toBeUndefined();
    expect(frame.contract.body?.version).toBe("context-contract.v1");
    expect(frame.retrieval.items.length).toBeGreaterThan(0);
    expect(frame.resourceResolver?.rels.length).toBeGreaterThan(0);
  });

  it.each([
    ["gate", 2_000],
    ["liveness", 2_000]
  ])("%s skips retrieval and fits the structured budget without false overBudget", (purpose, budget) => {
    const dataset = createDemoDataset();
    let retrievalCalls = 0;
    const bundle = buildContextBundle(dataset, purposeInput(purpose), { onRetrieval: () => { retrievalCalls += 1; } });
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: purpose } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(retrievalCalls).toBe(0);
    expect(frame.retrieval.items).toHaveLength(0);
    expect(frame.retrieval.citations).toHaveLength(0);
    expect(frame.resourceResolver).toBeUndefined();
    expect(frame.contract.body).toBeUndefined();
    if (purpose === "liveness") {
      expect(frame.activeRunsSummary?.some((run) => run.runId === "run_approval_demo")).toBe(true);
    }
    // F5 regression: the structured frame is measured against the STRUCTURED ceiling
    // (frame.gateStructuredMaxTokens), not the 300-token compact-card budget. Its
    // irreducible floor (~800-1600) used to exceed 300, so every gate/liveness frame
    // reported overBudget=true with droppedSections=[] — meaningless noise. The structured
    // ceiling makes overBudget a real signal again: a normal frame fits and nothing drops.
    expect(frame.diagnostics.budget?.maxTokens).toBe(budget);
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.budget?.droppedSections).toEqual([]);
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(budget);
  });

  it.each(["gate", "liveness"])(
    "%s surfaces a passed session intent as resolved (active) even though it skips the retrieval stages",
    (purpose) => {
      const bundle = buildContextBundle(createDemoDataset(), purposeInput(purpose, { sessionIntent: "security review" }));
      const frame = buildContextFrameFromBundle(bundle, { framePurpose: purpose } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
      // Dogfood: an agent that passed --intent must be able to tell its lens was honored. The lens
      // is resolved unconditionally, so active/tokensPreview/activeBy are surfaced truthfully even
      // in a lean gate/liveness frame (before: zeroed → active:false, looked dropped).
      expect(frame.intent.active).toBe(true);
      expect(frame.intent.tokensPreview.length).toBeGreaterThan(0);
      expect(frame.intent.activeBy).toBe("argument");
      // ...but appliedTo stays [] because gate/liveness skip the retrieval/hint stages intent biases.
      expect(frame.intent.appliedTo).toEqual([]);
    }
  );

  it("a gate frame with no intent reports active:false (truthful negative)", () => {
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("gate"));
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "gate" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(frame.intent.active).toBe(false);
    expect(frame.intent.tokensPreview).toEqual([]);
  });

  it("delegate keeps tool/run hints but skips workspace-wide retrieval", () => {
    const dataset = createDemoDataset();
    let retrievalCalls = 0;
    const bundle = buildContextBundle(dataset, purposeInput("delegate", { task: "github push branch" }), { onRetrieval: () => { retrievalCalls += 1; } });
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "delegate" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(retrievalCalls).toBe(0);
    expect(frame.retrieval.items).toHaveLength(0);
    expect(frame.toolHints.length).toBeGreaterThan(0);
    expect(frame.activeRunsSummary?.some((run) => run.runId === "run_approval_demo")).toBe(true);
    expect(frame.diagnostics.budget?.maxTokens).toBe(800);
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(800);
    expect(frame.facetHashes).toBeUndefined();
    expect(frame.facetStatus).toBeUndefined();
    expect(frame.projectAbout).toBeUndefined();
    expect(frame.toolRouteContract).toBeUndefined();
  });

  it("delegate filters low-priority tool hint tails before budget trimming", () => {
    const bundle = buildContextBundle(
      createDemoDataset(),
      purposeInput("delegate", { task: "summarize project context for a delegate" })
    );
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "delegate" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });

    expect(frame.diagnostics.budget?.maxTokens).toBe(800);
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(800);
    expect(frame.toolHints.map((hint) => hint.name)).toEqual([
      "hub.get_context",
      "hub.get_agent_first_contract"
    ]);
    expect(frame.diagnostics.trimmed?.spineBlocks ?? []).not.toContain("toolHints");
    expect(frame.hydrationHints).toBeUndefined();
  });

  it("caps delegate skill hints at two", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill("skill_one", "one"),
      skill("skill_two", "two"),
      skill("skill_three", "three")
    ];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, purposeInput("delegate", {
      task: "release verification",
      sessionIntent: "release verification"
    }));
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "delegate", maxFrameTokens: 999_999 } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(frame.untrustedEvidence).toHaveLength(2);
  });

  it("reanchor without knownStateHash keeps droppedRelevantCount numeric when trimming drops retrieval items", () => {
    // The frame body omits all drop counters. Metadata must remain numeric and account
    // for both upstream retrieval drops and the final frame trim, never a trial prefix.
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("reanchor"));
    expect(bundle.retrieval.execution).toBeDefined();
    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "reanchor",
      maxFrameTokens: 400
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    const dropped = frame.diagnostics.trimmed?.retrievalItems ?? [];
    expect(dropped.length).toBeGreaterThan(0);
    const summary = frame.state.retrievalSummary;
    expect(summary.truncated).toBe(true);
    const counts = frame.diagnostics.retrievalDrops;
    expect(counts.droppedRelevantCount).toBe(bundle.retrieval.droppedRelevantCount + dropped.length);
    expect(Number.isFinite(counts.droppedRelevantCount)).toBe(true);
    expect(JSON.stringify(counts)).not.toContain("null");
    expect(summary).not.toHaveProperty("droppedRelevantCount");
  });

  it("reanchor with knownStateHash uses the 1k diet and does not run retrieval", () => {
    const dataset = createDemoDataset();
    let retrievalCalls = 0;
    const bundle = buildContextBundle(dataset, purposeInput("reanchor", { knownStateHash: "state_seen" }), { onRetrieval: () => { retrievalCalls += 1; } });
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "reanchor" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(retrievalCalls).toBe(0);
    expect(frame.diagnostics.budget?.maxTokens).toBe(1_000);
    expect(frame.activeRunsSummary).toBeUndefined();
  });

  it("explicit maxFrameTokens overrides the purpose preset", () => {
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("gate"));
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "gate", maxFrameTokens: 777 } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(frame.diagnostics.budget?.maxTokens).toBe(777);
  });

  it("trims retrieval items by token estimate before lazy pointers or included sections", () => {
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("boot"));
    const unbudgeted = buildContextFrameFromBundle(bundle, { framePurpose: "boot", maxFrameTokens: 999_999 } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    const originalTail = [...unbudgeted.retrieval.items].reverse().map((item) => item.id);
    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "boot",
      include: ["tools", "receipts", "memories"],
      maxFrameTokens: 600
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    const trimmed = (frame.diagnostics as typeof frame.diagnostics & { trimmed?: { retrievalItems: Array<{ id: string; estimatedTokens: number }>; pointers: string[]; includedSections: string[] } }).trimmed;
    expect(trimmed?.retrievalItems.length).toBeGreaterThan(0);
    expect(trimmed?.retrievalItems.map((item) => item.id)).toEqual(originalTail.slice(0, trimmed!.retrievalItems.length));
    expect(trimmed?.retrievalItems.every((item) => item.estimatedTokens > 0)).toBe(true);
    expect(frame.diagnostics.budget?.overBudget).toBe(frame.diagnostics.bodyTokens > 600);
  });

  it.each([
    ["full", undefined],
    ["boot", "boot"]
  ] as const)("keeps the highest-ranked skill hint after lower-priority tool hints for %s frames", (_label, framePurpose) => {
    const dataset = createDemoDataset();
    dataset.skills = [
      { ...skill("skill_release_alpha", "release verify alpha"), draftContent: "Verify alpha release evidence. ".repeat(80) },
      { ...skill("skill_release_beta", "release verify beta"), draftContent: "Verify beta release evidence. ".repeat(80) }
    ];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, {
      ...base,
      task: "release verification github",
      sessionIntent: "release verification",
      ...(framePurpose ? { framePurpose } : {})
    } as Parameters<typeof buildContextBundle>[1]);
    const skillHintPlanTelemetry = {
      mode: "lexical" as const,
      provider: "none",
      degraded: false,
      candidateCounts: { ann: 0, suppressed: 0 },
      selectionBasis: ["lexical" as const]
    };
    const buildAt = (maxFrameTokens: number) => buildContextFrameFromBundle(bundle, {
      ...(framePurpose ? { framePurpose } : {}),
      maxFrameTokens,
      skillHintPlanTelemetry
    } as Parameters<typeof buildContextFrameFromBundle>[1]);
    const rich = buildAt(999_999);
    expect(rich.untrustedEvidence.length).toBeGreaterThan(0);
    expect(rich.toolHints.length).toBeGreaterThan(0);

    // Find the exact upper boundary where tool hints must be removed. At that boundary the
    // lower-priority block is gone, but the final compact skill pointer should still fit.
    let low = 1;
    let high = rich.diagnostics.bodyTokens - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (buildAt(mid).toolHints.length === 0) low = mid;
      else high = mid - 1;
    }
    const frame = buildAt(low);
    const spineBlocks = frame.diagnostics.trimmed?.spineBlocks ?? [];
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.untrustedEvidence).toEqual([
      expect.objectContaining({ skillId: rich.untrustedEvidence[0]!.skillId })
    ]);
    expect(frame.toolHints).toEqual([]);
    expect(spineBlocks).toContain("toolHints");
    if (rich.untrustedEvidence.length > 1) expect(spineBlocks).toContain("untrustedEvidence");
    expect(frame.diagnostics.skillHintPlan).toMatchObject({
      candidateCounts: {
        ann: 0,
        suppressed: 0,
        selected: rich.untrustedEvidence.length,
        delivered: 1,
        dropped: rich.untrustedEvidence.length - 1
      },
      deliveredSkillIds: [rich.untrustedEvidence[0]!.skillId]
    });
    if (rich.untrustedEvidence.length > 1) expect(frame.diagnostics.skillHintPlan?.droppedReason).toBe("budget");
  });

  it("reports the pre-budget candidate denominator and score/limit rejection causes", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      { ...skill("skill_release_alpha", "release verification alpha"), description: "release verification deploy" },
      { ...skill("skill_release_beta", "release verification beta"), description: "release verification deploy" },
      { ...skill("skill_release_helper", "release helper"), description: "release helper", triggerReason: "release helper" },
      { ...skill("skill_garden_notes", "garden notes"), description: "garden notes", triggerReason: "garden notes" }
    ];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, {
      ...base,
      task: "release verification deploy",
      sessionIntent: "release verification"
    });
    const frame = buildContextFrameFromBundle(bundle, {
      tuning: tuningWithSkillHintSelection({ limit: 1, floor: 1, dominanceRatio: 0.6 }),
      maxFrameTokens: 999_999,
      skillHintPlanTelemetry: {
        mode: "lexical",
        provider: "none",
        degraded: false,
        candidateCounts: { ann: 0, suppressed: 0 },
        selectionBasis: ["lexical"]
      }
    });

    expect(frame.untrustedEvidence).toEqual([
      expect.objectContaining({ skillId: "skill_release_alpha" })
    ]);
    expect(frame.untrustedEvidence[0]?.pointer.cli).toBe("hub skill-get release-verification-alpha");
    expect(frame.diagnostics.skillHintPlan).toMatchObject({
      candidateCounts: {
        ann: 0,
        suppressed: 0,
        evaluated: 4,
        selected: 1,
        rejected: 3,
        delivered: 1,
        dropped: 0
      },
      rejectionCounts: { belowFloor: 0, belowDominance: 1, overLimit: 1, belowSemanticQuality: 1 },
      selectedSkillIds: ["skill_release_alpha"],
      deliveredSkillIds: ["skill_release_alpha"]
    });
    expect(frame.diagnostics.skillHintPlan?.droppedReason).toBeUndefined();
  });

  it("uses explicit delegate frame purpose to reject orchestrator-only hints without task-role prose", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      {
        ...skill("skill_fleet", "Codex Fleet"),
        description: "Operator runbook for spawning and steering delegate fleets.",
        triggerReason: "fleet conductor launch contract",
        draftManifest: { skillHintRoles: ["orchestrator"] }
      },
      {
        ...skill("skill_reviewer", "Fleet Contract Review"),
        description: "Review the fleet conductor launch contract from an assigned lane.",
        triggerReason: "fleet conductor launch contract review",
        draftManifest: { skillHintRoles: ["reviewer"] }
      }
    ];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, purposeInput("delegate", {
      task: "Review the fleet conductor launch contract"
    }));
    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "delegate",
      maxFrameTokens: 999_999,
      skillHintPlanTelemetry: {
        mode: "lexical",
        provider: "none",
        degraded: false,
        candidateCounts: { ann: 0, suppressed: 0 },
        selectionBasis: ["lexical"]
      }
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });

    expect(frame.untrustedEvidence.map((hint) => hint.skillId)).toEqual(["skill_reviewer"]);
    expect(frame.diagnostics.skillHintPlan).toMatchObject({
      candidateCounts: { evaluated: 2, selected: 1, rejected: 1, delivered: 1 },
      rejectionCounts: { roleMismatch: 1 },
      selectedSkillIds: ["skill_reviewer"],
      deliveredSkillIds: ["skill_reviewer"]
    });
  });

  it("preserves the highest-ranked metadata pointer before whole-block removal", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      { ...skill("skill_release_alpha", "release verify alpha"), draftContent: "Verify alpha release evidence. ".repeat(80) },
      { ...skill("skill_release_beta", "release verify beta"), draftContent: "Verify beta release evidence. ".repeat(80) }
    ];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, purposeInput("delegate", {
      task: "release verification",
      sessionIntent: "release verification"
    }));
    const skillHintPlanTelemetry = {
      mode: "lexical" as const,
      provider: "none",
      degraded: false,
      candidateCounts: { ann: 0, suppressed: 0 },
      selectionBasis: ["lexical" as const]
    };
    const rich = buildContextFrameFromBundle(bundle, {
      framePurpose: "delegate",
      maxFrameTokens: 999_999,
      skillHintPlanTelemetry
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(rich.untrustedEvidence).toHaveLength(2);

    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "delegate",
      maxFrameTokens: rich.diagnostics.bodyTokens - 1,
      skillHintPlanTelemetry
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.untrustedEvidence).toEqual([
      expect.objectContaining({ skillId: rich.untrustedEvidence[0]!.skillId })
    ]);
    expect(frame.diagnostics.trimmed?.spineBlocks).toContain("untrustedEvidence");
    expect(frame.diagnostics.skillHintPlan).toMatchObject({
      candidateCounts: { ann: 0, suppressed: 0, selected: 2, delivered: 1, dropped: 1 },
      selectedSkillIds: rich.untrustedEvidence.map((hint) => hint.skillId),
      deliveredSkillIds: [rich.untrustedEvidence[0]!.skillId],
      droppedReason: "budget"
    });
  });

  it("keeps a skill retrieval pointer when budget trimming removes every skill hint", () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill("skill_release_verify", "release verify")];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, {
      ...base,
      task: "release verification github",
      sessionIntent: "release verification"
    });
    const skillHintPlanTelemetry = {
      mode: "lexical" as const,
      provider: "none",
      degraded: false,
      candidateCounts: { ann: 0, suppressed: 0 },
      selectionBasis: ["lexical" as const]
    };
    const unbudgeted = buildContextFrameFromBundle(bundle, {
      maxFrameTokens: 999_999,
      skillHintPlanTelemetry
    } as Parameters<typeof buildContextFrameFromBundle>[1]);
    expect(unbudgeted.untrustedEvidence.length).toBeGreaterThan(0);

    let trimmedFrame: ReturnType<typeof buildContextFrameFromBundle> | undefined;
    for (let maxFrameTokens = unbudgeted.diagnostics.bodyTokens - 1; maxFrameTokens > 0; maxFrameTokens -= 100) {
      const candidate = buildContextFrameFromBundle(bundle, {
        maxFrameTokens,
        skillHintPlanTelemetry
      } as Parameters<typeof buildContextFrameFromBundle>[1]);
      if (
        candidate.diagnostics.budget?.overBudget === false &&
        candidate.untrustedEvidence.length === 0 &&
        (candidate.diagnostics.trimmed?.spineBlocks ?? []).includes("untrustedEvidence")
      ) {
        trimmedFrame = candidate;
        break;
      }
    }

    expect(trimmedFrame, "expected a fitting budget boundary that trims untrustedEvidence").toBeDefined();
    expect(trimmedFrame?.untrustedEvidence).toEqual([]);
    expect(trimmedFrame?.hydrationHints).toEqual(expect.arrayContaining([expect.stringContaining("maxFrameTokens")]));
    expect(trimmedFrame?.hydrationHints?.join(" ")).toContain(`hub skill-get ${unbudgeted.untrustedEvidence[0]!.slug}`);
    expect(trimmedFrame?.diagnostics.skillHintPlan).toMatchObject({
      candidateCounts: { ann: 0, suppressed: 0, selected: 1, delivered: 0, dropped: 1 },
      selectedSkillIds: ["skill_release_verify"],
      deliveredSkillIds: [],
      droppedReason: "budget"
    });
  }, 30_000);

  it("omits skill hints when no skills are available", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, { ...base, sessionIntent: "release verification" });
    const frame = buildContextFrameFromBundle(bundle);
    expect(frame.untrustedEvidence).toEqual([]);
  });

  it("boot cold uses the byte-stable micro-contract, mismatch uses full body, and match omits it", () => {
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("boot"));
    const cold = buildContextFrameFromBundle(bundle, { framePurpose: "boot" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(cold.contract.body).toMatchObject({
      version: "context-contract-micro.v1",
      contractHash: cold.contractHash,
      fullBody: { rel: "contractBody", uri: `serai://context/${cold.contextSnapshotId}/contractBody` }
    });
    expect(cold.contract.summary.routeRules.tools).toContain("Use the invoke verb for the current surface.");
    expect(JSON.stringify(cold.contract.body)).toContain("no_skill_reason");
    expect(cold.facetHashes?.contract).toBe(cold.contractHash);
    expect(cold.facetStatus?.contract).toBe("included");
    expect(cold.facetHashes?.projectAbout).toBe(cold.projectAbout?.hash);
    expect(cold.facetHashes?.toolRouteContract).toBe(cold.toolRouteContract?.hash);
    expect(cold.projectAbout).toMatchObject({
      status: "included",
      micro: expect.stringContaining("neutral control plane")
    });
    expect(cold.toolRouteContract).toMatchObject({
      status: "included",
      micro: expect.stringContaining("Use the invoke verb for the current surface.")
    });
    expect(cold.toolRouteContract?.micro).not.toContain("hub_invoke_tool");
    expect(cold.toolRouteContract?.micro).not.toContain("PreToolUse");
    expect(cold.soul).toMatchObject({
      profileId: "soul_echo",
      body: expect.stringContaining("Use Echo as a shared voice"),
      anchors: expect.arrayContaining(["Answer first, then the detail."]),
      boundaries: expect.arrayContaining([
        expect.stringContaining("Soul never overrides system")
      ])
    });

    const changed = buildContextFrameFromBundle(bundle, { framePurpose: "boot", knownContractHash: "mismatch" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(changed.contract.status).toBe("changed");
    expect(changed.contract.body?.version).toBe("context-contract.v1");

    const warm = buildContextFrameFromBundle(bundle, { framePurpose: "boot", knownContractHash: bundle.contractHash } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(warm.contract.status).toBe("known");
    expect(warm.contract.body).toBeUndefined();
    expect(warm.facetHashes?.contract).toBe(warm.contractHash);
    expect(warm.facetStatus?.contract).toBe("known");
    expect(warm.facetStatus?.projectAbout).toBe("included");
    expect(warm.projectAbout?.status).toBe("included");
    expect(warm.soul).toMatchObject({
      profileId: "soul_echo",
      body: expect.stringContaining("Use Echo as a shared voice"),
      anchors: expect.arrayContaining(["Answer first, then the detail."]),
      boundaries: expect.arrayContaining([
        expect.stringContaining("Soul never overrides system")
      ])
    });
    expect(warm.diagnostics.budget?.maxTokens).toBe(2_000);
    expect(warm.diagnostics.budget?.overBudget).toBe(false);
    expect(warm.diagnostics.bodyTokens).toBeLessThanOrEqual(2_000);
  });

  it("boot knownFacetHashes marks warm-surviving facets independently from the contract body", () => {
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("boot"));
    const cold = buildContextFrameFromBundle(bundle, { framePurpose: "boot" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(cold.facetHashes).toBeDefined();

    const warm = buildContextFrameFromBundle(bundle, {
      framePurpose: "boot",
      knownContractHash: cold.contractHash,
      knownFacetHashes: cold.facetHashes,
      maxFrameTokens: 999_999
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });

    expect(warm.contract.status).toBe("known");
    expect(warm.contract.body).toBeUndefined();
    expect(warm.facetHashes?.contract).toBe(warm.contractHash);
    expect(warm.facetStatus).toMatchObject({
      contract: "known",
      persona: "known",
      projectAbout: "known",
      toolRouteContract: "known"
    });
    expect(warm.projectAbout?.status).toBe("known");
    expect(warm.toolRouteContract?.status).toBe("known");
    expect(warm.diagnostics.budget?.overBudget).toBe(false);
    expect(warm.diagnostics.bodyTokens).toBeLessThanOrEqual(999_999);
  });

  it("hashes project-about facets from the full source text, not the truncated microcopy", () => {
    const longPrefix = "project-about-charter ".repeat(30);
    const frameForAbout = (about: string, knownFacetHashes?: NonNullable<ReturnType<typeof buildContextFrameFromBundle>["facetHashes"]>) => {
      const dataset = createDemoDataset();
      dataset.projects = dataset.projects.map((project) =>
        project.id === "proj_serai" ? { ...project, about } : project
      );
      const bundle = buildContextBundle(dataset, purposeInput("boot"));
      return buildContextFrameFromBundle(bundle, {
        framePurpose: "boot",
        knownFacetHashes
      } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    };

    const first = frameForAbout(`${longPrefix}first ending`);
    const changed = frameForAbout(`${longPrefix}second ending`, first.facetHashes);

    expect(first.projectAbout?.micro).toBe(changed.projectAbout?.micro);
    expect(first.contractHash).toBe(changed.contractHash);
    expect(first.projectAbout?.hash).not.toBe(changed.projectAbout?.hash);
    expect(changed.facetStatus?.projectAbout).toBe("changed");
  });

  it("hashes persona facets from the full source profile, not the truncated microcopy", () => {
    const longBodyPrefix = "persona-continuity-charter ".repeat(30);
    const frameForSoulBody = (body: string, knownFacetHashes?: NonNullable<ReturnType<typeof buildContextFrameFromBundle>["facetHashes"]>) => {
      const dataset = createDemoDataset();
      dataset.soulProfiles = dataset.soulProfiles.map((profile) =>
        profile.id === "soul_echo" ? { ...profile, body } : profile
      );
      const bundle = buildContextBundle(dataset, purposeInput("boot"));
      return buildContextFrameFromBundle(bundle, {
        framePurpose: "boot",
        knownFacetHashes
      } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    };

    const first = frameForSoulBody(`${longBodyPrefix}first ending`);
    const changed = frameForSoulBody(`${longBodyPrefix}second ending`, first.facetHashes);

    expect(first.soul?.body).not.toBe(changed.soul?.body);
    expect(first.facetHashes?.persona).not.toBe(changed.facetHashes?.persona);
    expect(changed.facetStatus?.persona).toBe("changed");
  });

  it("renders boot micro-contract bytes stably for the same scope", () => {
    const first = buildContextFrameFromBundle(buildContextBundle(createDemoDataset(), purposeInput("boot")), { framePurpose: "boot" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    const second = buildContextFrameFromBundle(buildContextBundle(createDemoDataset(), purposeInput("boot")), { framePurpose: "boot" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(JSON.stringify(first.contract.body)).toBe(JSON.stringify(second.contract.body));
  });

  it("keeps the boot frame prefix byte-stable when only asOf changes", () => {
    clearRetrievalCache();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    const firstBundle = buildContextBundle(createDemoDataset(), purposeInput("boot"));
    const first = buildContextFrameFromBundle(firstBundle, { framePurpose: "boot" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });

    clearRetrievalCache();
    vi.setSystemTime(new Date("2026-06-10T12:00:01.000Z"));
    const secondBundle = buildContextBundle(createDemoDataset(), purposeInput("boot"));
    const second = buildContextFrameFromBundle(secondBundle, { framePurpose: "boot" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });

    expect(firstBundle.asOf).not.toBe(secondBundle.asOf);
    expect(first.state.asOf).toBe("");
    expect(second.state.asOf).toBe("");
    expect(first.diagnostics.renderedAsOf).toBe(firstBundle.asOf);
    expect(second.diagnostics.renderedAsOf).toBe(secondBundle.asOf);
    expect(first.diagnostics.renderedAsOf).not.toBe(second.diagnostics.renderedAsOf);

    const stablePrefix = (frame: typeof first) => {
      const [prefix] = JSON.stringify(frame).split(',"diagnostics":');
      return prefix;
    };
    expect(stablePrefix(first)).toBe(stablePrefix(second));
  });
});

describe("renderCompactContextFrame", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function gateFrame() {
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("gate"));
    return buildContextFrameFromBundle(bundle, { framePurpose: "gate" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
  }

  describe("finite compact budget inputs", () => {
    it.each([NaN, Infinity, -Infinity])("rejects a nonfinite override (%s) on ordinary and fallback cards", override => {
      for (const structuredFallback of [false, true]) {
        const frame = gateFrame();
        frame.diagnostics.budget = { ...frame.diagnostics.budget!, maxTokens: 100, bodyTokens: 500, overBudget: true };
        expect(() => renderCompactContextFrame(frame, "gate", undefined, override, structuredFallback))
          .toThrow("Compact context maxTokensOverride must be finite");
      }
    });

    it.each([NaN, Infinity, -Infinity])("rejects a nonfinite structured ceiling (%s) when used for the shortage", maxTokens => {
      const frame = gateFrame();
      frame.diagnostics.budget = { ...frame.diagnostics.budget!, maxTokens, bodyTokens: 500, overBudget: true };
      expect(() => renderCompactContextFrame(frame, "gate", undefined, undefined, true))
        .toThrow("Compact context structured budget must be finite");
      // An explicit override replaces the unused structured ceiling.
      expect(renderCompactContextFrame(frame, "gate", undefined, 100, true).diagnostics.budget)
        .toMatchObject({ maxTokens: 100, neededTokens: 400, minFrameTokens: 500 });
    });

    it.each([NaN, Infinity, -Infinity])("rejects a nonfinite structured floor (%s) before emitting diagnostics or retry hints", bodyTokens => {
      const frame = gateFrame();
      frame.diagnostics.budget = { ...frame.diagnostics.budget!, maxTokens: 100, bodyTokens, overBudget: true };
      for (const override of [undefined, 200]) {
        expect(() => renderCompactContextFrame(frame, "gate", undefined, override, true))
          .toThrow("Compact context structured budget must be finite");
      }
    });

    it("rejects an overflowing shortage from otherwise finite inputs", () => {
      const frame = gateFrame();
      frame.diagnostics.budget = { ...frame.diagnostics.budget!, maxTokens: -Number.MAX_VALUE, bodyTokens: Number.MAX_VALUE, overBudget: true };
      for (const override of [undefined, -Number.MAX_VALUE]) {
        expect(() => renderCompactContextFrame(frame, "gate", undefined, override, true))
          .toThrow("Compact context neededTokens must be finite");
      }
    });

    it.each([0, -10, 100, 500, 1_000])("preserves finite override %s and its true structured shortage", override => {
      const frame = gateFrame();
      frame.diagnostics.budget = { ...frame.diagnostics.budget!, maxTokens: 100, bodyTokens: 500, overBudget: true };
      for (const structuredFallback of [false, true]) {
        const compact = renderCompactContextFrame(frame, "gate", undefined, override, structuredFallback);
        expect(compact.diagnostics.budget).toMatchObject({
          maxTokens: override,
          bodyTokens: compact.bodyTokens,
          overBudget: compact.bodyTokens > override
        });
        if (structuredFallback) {
          expect(compact.diagnostics.budget.neededTokens).toBe(Math.max(0, 500 - override));
          expect(compact.diagnostics.budget.minFrameTokens).toBe(500);
          expect(compact.hydrationHints).toContain("retry with maxFrameTokens >= 500 for the structured floor");
        } else {
          expect(compact.diagnostics.budget.neededTokens).toBeUndefined();
        }
      }
    });

    it.each([0, -10, 100])("preserves finite structured ceiling %s with the separate default compact cap", maxTokens => {
      const frame = gateFrame();
      frame.diagnostics.budget = { ...frame.diagnostics.budget!, maxTokens, bodyTokens: 500, overBudget: true };
      expect(renderCompactContextFrame(frame, "gate", undefined, undefined, true).diagnostics.budget)
        .toMatchObject({ maxTokens: 300, neededTokens: 500 - maxTokens, minFrameTokens: 500 });
    });

    it("does not consume unused structured numeric diagnostics", () => {
      const frame = gateFrame();
      const baseline = renderCompactContextFrame(frame, "gate");
      frame.diagnostics.budget = { ...frame.diagnostics.budget!, maxTokens: NaN, bodyTokens: Infinity, overBudget: true };
      expect(renderCompactContextFrame(frame, "gate")).toEqual(baseline);
      frame.diagnostics.budget.overBudget = false;
      expect(renderCompactContextFrame(frame, "gate", undefined, undefined, true)).toEqual(baseline);
      frame.diagnostics.budget = undefined;
      expect(renderCompactContextFrame(frame, "gate", undefined, undefined, true)).toEqual(baseline);
    });
  });

  it("reports the default compact budget while the JSON frame uses its separate structured budget", () => {
    const frame = gateFrame();
    const compact = renderCompactContextFrame(frame, "gate");
    expect(compact.version).toBe("context-frame.compact.v1");
    expect(compact.purpose).toBe("gate");
    expect(compact.diagnostics.budget).toEqual({
      maxTokens: 300,
      bodyTokens: compact.bodyTokens,
      overBudget: false
    });
    expect(compact.bodyTokens).toBeLessThanOrEqual(compact.diagnostics.budget.maxTokens);
    expect(compact.bodyTokens).toBeGreaterThan(0);
    // The JSON frame is measured against frame.gateStructuredMaxTokens, not this compact cap.
    expect(frame.diagnostics.budget?.bodyTokens ?? 0).toBeGreaterThan(300);
  });

  it("keeps an ordinary gate card independent of the structured frame ceiling", () => {
    const bundle = buildContextBundle(createDemoDataset(), purposeInput("gate"));
    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "gate",
      maxFrameTokens: 1
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    expect(frame.diagnostics.budget?.overBudget).toBe(true);

    const compact = renderCompactContextFrame(frame, "gate");
    expect(compact.diagnostics.budget.overBudget).toBe(false);
    expect(compact.diagnostics.budget.reason).toBeUndefined();
    expect(compact.diagnostics.budget.neededTokens).toBeUndefined();
    expect(compact.text).toContain(`hashes contract=${frame.contractHash} state=${frame.stateHash}`);
    expect(compact.hydrationHints).toBeUndefined();
  });

  it("treats equality as in-budget and reports a one-token overflow without truncating the card", () => {
    const frame = gateFrame();
    const baseline = renderCompactContextFrame(frame, "gate");
    const atBoundary = renderCompactContextFrame(
      frame,
      "gate",
      tuningWithCompactBudget(baseline.bodyTokens)
    );
    const belowBoundary = renderCompactContextFrame(
      frame,
      "gate",
      tuningWithCompactBudget(baseline.bodyTokens - 1)
    );

    expect(atBoundary.diagnostics.budget).toEqual({
      maxTokens: baseline.bodyTokens,
      bodyTokens: baseline.bodyTokens,
      overBudget: false
    });
    expect(belowBoundary.diagnostics.budget).toEqual({
      maxTokens: baseline.bodyTokens - 1,
      bodyTokens: baseline.bodyTokens,
      overBudget: true
    });
    expect(belowBoundary.text).toBe(baseline.text);
  });

  it.each([
    [100, true],
    [1_000, false]
  ])("honors a resolved compact budget override of %i tokens", (maxTokens, overBudget) => {
    const compact = renderCompactContextFrame(
      gateFrame(),
      "gate",
      tuningWithCompactBudget(maxTokens)
    );
    expect(compact.diagnostics.budget).toEqual({
      maxTokens,
      bodyTokens: compact.bodyTokens,
      overBudget
    });
  });

  it("carries the full dereferenceable hashes, identity scope, and the standing rule line", () => {
    const frame = gateFrame();
    const compact = renderCompactContextFrame(frame, "gate");
    expect(compact.text).toContain(`contract=${frame.contractHash}`);
    expect(compact.text).toContain(`state=${frame.stateHash}`);
    // The snapshot id rides the structured envelope only: diet frames omit `resources`, so
    // it has nothing to dereference in the card, and its 64 hex chars alone threaten the budget.
    expect(compact.text).not.toContain("snapshot=");
    expect(compact.text).toContain(`ws=${frame.scope.workspaceId}`);
    expect(compact.text).toContain(`surface=${frame.scope.surface}`);
    expect(compact.text).toContain(COMPACT_FRAME_RULE_LINE);
    expect(compact.contractHash).toBe(frame.contractHash);
    expect(compact.stateHash).toBe(frame.stateHash);
    expect(compact.contextSnapshotId).toBe(frame.contextSnapshotId);
  });

  it("renders byte-identically for the same scope and carries no wall-clock timestamps (P7)", () => {
    const first = renderCompactContextFrame(gateFrame(), "gate");
    const second = renderCompactContextFrame(gateFrame(), "gate");
    expect(first.text).toBe(second.text);
    expect(first.bodyTokens).toBe(second.bodyTokens);
    // No ISO timestamps — the system clock is frozen at a known instant, so any leak is exact.
    expect(first.text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  // Push-only active-mode surfacing on the compact card's access line.
  it("extends the access line with mode=<name>(<enforcement>) when a mode is set", () => {
    const dataset = createDemoDataset();
    seedProjectMode(dataset, "read-only", "binding");
    const bundle = buildContextBundle(dataset, purposeInput("gate"));
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "gate" } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: string });
    const accessLine = renderCompactContextFrame(frame, "gate").text.split("\n").find((line) => line.startsWith("access "))!;
    expect(accessLine).toContain(" mode=read-only(binding)");
    expect(accessLine).not.toContain(",expired");
  });

  it("omits the mode tag entirely when no mode is set (access line byte-identical to prior output)", () => {
    const accessLine = renderCompactContextFrame(gateFrame(), "gate").text.split("\n").find((line) => line.startsWith("access "))!;
    expect(accessLine).not.toContain("mode=");
  });

  it("omits the purpose tag when none is given and the project segment when scope has none", () => {
    const frame = gateFrame();
    const untagged = renderCompactContextFrame(frame);
    expect(untagged.purpose).toBeUndefined();
    expect(untagged.text.split("\n")[0]).toBe("context-frame.compact.v1");

    const projectless = renderCompactContextFrame({
      ...frame,
      scope: { ...frame.scope, projectId: undefined }
    });
    expect(projectless.text).not.toContain("proj=");
    expect(projectless.text).toContain(`ws=${frame.scope.workspaceId}`);
  });
});
