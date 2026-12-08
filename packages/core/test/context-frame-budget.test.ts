import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache, retrieveForContext, type RetrievalResult } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import { countTokens } from "../src/tokenizer.js";
import type { ContextFrameInclude } from "../src/types.js";
import type { HubTuning } from "../src/tuning/index.js";

const ALL_INCLUDES: ContextFrameInclude[] = [
  "contractBody", "tools", "versionLedger", "receipts", "checkpoints", "agentDirectory",
  "mcpConnections", "skillForgeClusters", "skillImprovements", "goals", "documents", "memories", "facts", "skills"
];

function demoBundle() {
  return buildContextBundle(createDemoDataset(), {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task: "frame budget probe"
  });
}

function tuningWithSectionDropOrder(order: ContextFrameInclude[]): HubTuning {
  const knob = DEFAULT_TUNING.knobs["frame.sectionDropOrder"];
  if (!knob) throw new Error("missing frame.sectionDropOrder knob");
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.frameorder`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "frame.sectionDropOrder": { ...knob, value: order }
    }
  };
}

// P2.A6: opt-in global frame token budget — included sections degrade in priority order.
describe("context frame token budget (P2.A6)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    clearRetrievalCache();
  });

  it("reports no budget diagnostics when the knob is not set (behavior unchanged)", () => {
    const frame = buildContextFrameFromBundle(demoBundle(), { include: ALL_INCLUDES });
    expect(frame.diagnostics.budget).toBeUndefined();
    expect(frame.diagnostics.requestDiagnostics).toBeUndefined();
    expect(frame.included?.memories).toBeDefined();
  });

  it.each([NaN, Infinity, -Infinity, "1000", null])("refuses an invalid explicit frame cap %s", (maxFrameTokens) => {
    const bundle = demoBundle();
    const before = structuredClone(bundle);
    expect(() => buildContextFrameFromBundle(bundle, {
      include: ALL_INCLUDES,
      maxFrameTokens: maxFrameTokens as number
    })).toThrow(/maxFrameTokens.*finite number/);
    expect(bundle).toEqual(before);
  });

  it.each([0, -1])("preserves the finite disabled frame cap %s", (maxFrameTokens) => {
    const frame = buildContextFrameFromBundle(demoBundle(), { include: ALL_INCLUDES, maxFrameTokens });
    expect(frame.diagnostics.budget).toBeUndefined();
    expect(frame.diagnostics.bodyTokens).toBeGreaterThan(0);
    expect(frame.included?.memories).toBeDefined();
  });

  it("summarizes hydration inventories on boot and capped frames, and reports the diagnostic wire cost", () => {
    const bundle = demoBundle();
    bundle.diagnostics.hydration.tables = Array.from({ length: 80 }, (_, index) => ({
      table: `table_${index}`,
      status: index % 2 ? "windowed" as const : "degraded" as const,
      returned: 1
    }));
    const full = buildContextFrameFromBundle(bundle, {});
    const capped = buildContextFrameFromBundle(bundle, { maxFrameTokens: 2_000 });
    const boot = buildContextFrameFromBundle(bundle, { framePurpose: "boot" });
    const lowTier = buildContextFrameFromBundle(bundle, { budget: { tier: "low" } });
    const verboseBoot = buildContextFrameFromBundle(bundle, { framePurpose: "boot", verboseHydrationDiagnostics: true });

    expect(full.diagnostics.hydration.tables).toHaveLength(80);
    expect(verboseBoot.diagnostics.hydration.tables).toHaveLength(80);
    for (const frame of [capped, boot, lowTier]) {
      expect(frame.diagnostics.hydration.tables).toBeUndefined();
      expect(frame.diagnostics.hydration.tableCounts).toMatchObject({ degraded: 40, windowed: 40 });
      expect(frame.diagnostics.wireTokens).toBe(countTokens(JSON.stringify(frame), "mixed"));
      expect(frame.diagnostics.wireTokens).toBeGreaterThan(frame.diagnostics.bodyTokens);
    }
    expect(capped.diagnostics.wireTokens).toBeLessThan(countTokens(JSON.stringify(full), "mixed"));
  });

  it("distinguishes retrieval, frame, and collection caps with requested/effective/returned diagnostics", () => {
    const dataset = createDemoDataset();
    const template = dataset.skillForgeClusters[0]!;
    dataset.skillForgeClusters = Array.from({ length: 75 }, (_, index) => ({
      ...template,
      id: `skill_forge_budget_${index}`,
      workflowFingerprint: `budget-fingerprint-${index}`
    }));
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "custom budget diagnostics",
      budget: {
        tier: "custom" as const,
        maxTokens: 6_000,
        maxItems: 30,
        budgetMode: "content" as const
      },
      collectionLimits: { skillForgeClusters: 2_000 },
      framePurpose: "reanchor" as const
    };
    const bundle = buildContextBundle(dataset, input);
    const frame = buildContextFrameFromBundle(bundle, input);

    expect(frame.diagnostics.requestDiagnostics?.retrieval).toMatchObject({
      requested: { maxTokens: 6_000, maxItems: 30, budgetMode: "content" },
      effective: { maxTokens: 6_000, maxItems: 30, budgetMode: "content" },
      returned: { items: expect.any(Number), tokens: expect.any(Number) },
      truncated: expect.any(Boolean),
      droppedRelevantCount: expect.any(Number)
    });
    const retrievalDiagnostics = frame.diagnostics.requestDiagnostics!.retrieval!;
    expect(retrievalDiagnostics.droppedRelevantCount).toBe(
      (retrievalDiagnostics.budgetDroppedRelevantCount ?? 0) +
      (retrievalDiagnostics.selectionRejectedRelevantCount ?? 0)
    );
    expect(frame.diagnostics.requestDiagnostics?.frame).toEqual({
      requested: { framePurpose: "reanchor" },
      effective: { maxFrameTokens: 1_000 },
      returned: { bodyTokens: frame.diagnostics.bodyTokens },
      truncated: expect.any(Boolean)
    });
    expect(frame.diagnostics.budget).toMatchObject({
      scope: "frame",
      requested: { framePurpose: "reanchor" },
      effective: { maxFrameTokens: 1_000 },
      returned: { bodyTokens: frame.diagnostics.bodyTokens },
      maxTokens: 1_000
    });
    expect(frame.diagnostics.requestDiagnostics?.collectionLimits?.skillForgeClusters).toEqual({
      requested: 2_000,
      effective: 50,
      returned: 50,
      total: 75,
      truncated: true
    });
  });

  it("keeps every section under a generous budget and reports an honest zero-drop result", () => {
    const bundle = demoBundle();
    const unbudgeted = buildContextFrameFromBundle(bundle, { include: ALL_INCLUDES });
    const frame = buildContextFrameFromBundle(bundle, {
      include: ALL_INCLUDES,
      maxFrameTokens: unbudgeted.diagnostics.bodyTokens + 1_000
    });
    expect(frame.diagnostics.budget).toMatchObject({ droppedSections: [], overBudget: false });
    expect(Object.keys(frame.included ?? {}).sort()).toEqual([...ALL_INCLUDES].sort());
  });

  it("trims retrieval first under a tight budget, then drops sections in priority order if needed", () => {
    const bundle = demoBundle();
    const unbudgeted = buildContextFrameFromBundle(bundle, { include: ALL_INCLUDES });
    // A budget between the bare frame and the fully-hydrated frame forces partial drops.
    const bare = buildContextFrameFromBundle(bundle, {});
    const maxFrameTokens = Math.floor((bare.diagnostics.bodyTokens + unbudgeted.diagnostics.bodyTokens) / 2);
    const frame = buildContextFrameFromBundle(bundle, { include: ALL_INCLUDES, maxFrameTokens });
    const trimmed = frame.diagnostics.trimmed;

    const budget = frame.diagnostics.budget;
    expect(budget).toBeDefined();
    expect(trimmed?.retrievalItems.length).toBeGreaterThan(0);
    expect(budget!.overBudget).toBe(false);
    expect(budget!.bodyTokens).toBeLessThanOrEqual(maxFrameTokens);
    for (const removed of trimmed?.retrievalItems ?? []) {
      expect(removed.estimatedTokens).toBeGreaterThan(0);
    }
    // Drop order invariant: infrastructure listings go before ranked knowledge — if
    // memories were dropped, then EVERY earlier section in the order was dropped too.
    const dropOrder: ContextFrameInclude[] = [
      "agentDirectory", "mcpConnections", "versionLedger", "checkpoints", "skillForgeClusters", "skillImprovements",
      "tools", "documents", "receipts", "facts", "goals", "skills", "memories", "contractBody"
    ];
    const droppedSet = new Set(budget!.droppedSections);
    if (budget!.droppedSections.length > 0) {
      const lastDroppedIndex = Math.max(...budget!.droppedSections.map((rel) => dropOrder.indexOf(rel)));
      for (const rel of dropOrder.slice(0, lastDroppedIndex + 1)) {
        expect(droppedSet.has(rel), `expected ${rel} to be dropped before ${dropOrder[lastDroppedIndex]}`).toBe(true);
      }
    }
    // Dropped sections are gone from included but still reachable via the resourceResolver.
    for (const rel of budget!.droppedSections) {
      expect(frame.included?.[rel]).toBeUndefined();
      expect(frame.resourceResolver?.rels.includes(rel)).toBe(true);
    }
    // The degradation is surfaced as a hydration hint, not hidden.
    expect(frame.hydrationHints?.some((hint) => hint.includes("maxFrameTokens"))).toBe(true);
  });

  it("stays honest when even the bare frame exceeds the cap: everything droppable dropped, overBudget true", () => {
    const frame = buildContextFrameFromBundle(demoBundle(), { include: ALL_INCLUDES, maxFrameTokens: 10 });
    const budget = frame.diagnostics.budget;
    expect(budget?.overBudget).toBe(true);
    expect(new Set(budget?.droppedSections)).toEqual(new Set(ALL_INCLUDES));
    expect(frame.included).toBeUndefined();
    expect(frame.retrieval.items).toHaveLength(0);
    expect(frame.diagnostics.trimmed?.retrievalItems.length).toBeGreaterThan(0);
  });

  it("keeps a ranked compact-context match by shedding worklog digest first", () => {
    const bundle = buildContextBundle(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      framePurpose: "reanchor",
      task: "launch readiness"
    });
    bundle.worklogDigest = ["milestone ".repeat(800)];
    expect(bundle.items.length).toBeGreaterThan(0);
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "reanchor", maxFrameTokens: 2_000 });
    expect(frame.retrieval.items[0]?.id).toBe(bundle.items[0]?.id);
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(2_000);
    expect(frame.diagnostics.trimmed?.spineBlocks).toContain("worklogDigest");
    expect(frame.diagnostics.retrievalDrops.droppedRelevantCount).toBe(
      bundle.retrieval.droppedRelevantCount + (frame.diagnostics.trimmed?.retrievalItems.length ?? 0)
    );
  });

  it("re-admits ranked results when dropping the worklog makes room", () => {
    const bundle = demoBundle();
    const first = bundle.items[0]!;
    bundle.items = Array.from({ length: 12 }, (_, index) => ({
      ...first,
      id: `retrieval_readmit_${index}`,
      content: `Relevant result ${index} for the requested task.`,
      tokenCount: 12
    }));
    bundle.worklogDigest = ["milestone ".repeat(800)];
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "reanchor", maxFrameTokens: 2_000 });
    expect(frame.diagnostics.trimmed?.spineBlocks).toContain("worklogDigest");
    expect(frame.retrieval.items.length).toBeGreaterThan(1);
    expect(frame.retrieval.items.map((item) => item.id)).toEqual(
      bundle.items.slice(0, frame.retrieval.items.length).map((item) => item.id)
    );
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(2_000);
  });

  it("restores default context when the ranked retrieval floor still cannot fit", () => {
    const bundle = demoBundle();
    const first = bundle.items[0]!;
    bundle.items = [{
      ...first,
      id: "retrieval_floor_too_large",
      content: "ranked evidence ".repeat(400),
      tokenCount: 400
    }];
    bundle.worklogDigest = ["Recent project decision that should survive a failed retrieval floor."];

    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "reanchor", maxFrameTokens: 1_000 });

    expect(frame.retrieval.items).toEqual([]);
    expect(frame.worklogDigest).toEqual(bundle.worklogDigest);
    expect(frame.diagnostics.trimmed?.spineBlocks).not.toContain("worklogDigest");
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(1_000);
  });

  it("yields the ranked floor before dropping warm boot persona blocks", () => {
    const bundle = demoBundle();
    bundle.items = [{
      ...bundle.items[0]!,
      content: "ranked evidence ".repeat(15),
      tokenCount: 45
    }];
    const options = { framePurpose: "boot" as const, knownContractHash: bundle.contractHash, maxFrameTokens: 2_000 };
    const withoutRetrieval = buildContextFrameFromBundle({ ...bundle, items: [], citations: [] }, options);
    const frame = buildContextFrameFromBundle(bundle, options);

    expect(withoutRetrieval.operator).toBeDefined();
    expect(withoutRetrieval.soul).toBeDefined();
    expect(frame.operator).toEqual(withoutRetrieval.operator);
    expect(frame.soul).toEqual(withoutRetrieval.soul);
    expect(frame.retrieval.items).toEqual([]);
    expect(frame.diagnostics.trimmed?.spineBlocks).not.toContain("operator");
    expect(frame.diagnostics.trimmed?.spineBlocks).not.toContain("soul");
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    const { diagnostics, ...body } = frame;
    expect(diagnostics.bodyTokens).toBe(countTokens(JSON.stringify(body), "mixed"));
  });

  // Measured, not tuned: the smallest cap that keeps both requested floors was 1_328 body tokens, and
  // the pair sat 12 and 22 above it. git.push adds one demo catalog tool, whose new snapshot and state
  // hash hex re-tokenizes the unchanged frame to 1_348 (+20, mostly contextSnapshotId +7, contract +8,
  // stateHash +2 and state.hash +2). The pair moves by the same +20; the content is identical.
  it.each([1_360, 1_370])("keeps requested memories and facts ahead of split counters at %i tokens", (maxFrameTokens) => {
    const bundle = demoBundle();
    bundle.retrieval.selectionRejectedRelevantCount = 1;
    bundle.retrieval.droppedRelevantCount += 1;
    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "boot", include: ["memories", "facts"], maxFrameTokens
    });
    expect(frame.included?.memories?.length).toBeGreaterThan(0);
    expect(frame.included?.facts?.length).toBeGreaterThan(0);
    expect(frame.state.retrievalSummary).not.toHaveProperty("budgetDroppedRelevantCount");
    expect(frame.state.retrievalSummary).not.toHaveProperty("selectionRejectedRelevantCount");
    expect(frame.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    const { diagnostics, ...body } = frame;
    expect(diagnostics.bodyTokens).toBe(countTokens(JSON.stringify(body), "mixed"));
  });

  it("reports drop counts only in metadata even without budget pressure", () => {
    const bundle = demoBundle();
    bundle.retrieval.selectionRejectedRelevantCount = 2;
    bundle.retrieval.budgetDroppedRelevantCount = 3;
    bundle.retrieval.droppedRelevantCount = 5;
    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "boot", include: ["memories", "facts"], maxFrameTokens: 100_000
    });
    expect(frame.diagnostics.retrievalDrops).toEqual({
      selectionRejectedRelevantCount: 2, droppedRelevantCount: 5
    });
    for (const counter of ["droppedRelevantCount", "selectionRejectedRelevantCount", "budgetDroppedRelevantCount"]) {
      expect(frame.state.retrievalSummary).not.toHaveProperty(counter);
    }
    expect(frame.included?.memories).toEqual(bundle.memories);
    expect(frame.included?.facts).toEqual(bundle.facts);
    expect(frame.diagnostics.budget?.truncated).toBe(false);
  });

  it("keeps a cold reanchor answer at the 1,075-token main boundary", () => {
    const input = {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const,
      task: "serai skill forge retrieval receipts", framePurpose: "reanchor" as const
    };
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, { ...input, maxFrameTokens: 1_075 });
    expect(frame.retrieval.items.length).toBeGreaterThanOrEqual(1);
    expect(frame.retrieval.items[0]?.id).toBe(bundle.items[0]?.id);
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
  });

  it("keeps soul with requested memories in a warm boot at 2,150 tokens", () => {
    const input = {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const,
      task: "serai skill forge retrieval receipts", framePurpose: "boot" as const
    };
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, {
      ...input, knownContractHash: bundle.contractHash, include: ["memories"], maxFrameTokens: 2_150
    });
    expect(frame.soul).toBeDefined();
    expect(frame.included?.memories).toEqual(bundle.memories);
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
  });

  it.each(["reanchor", "boot"] as const)("retains main's content across %s budget cliffs regardless of diagnostic counts", (framePurpose) => {
    const input = {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const,
      task: "serai skill forge retrieval receipts", framePurpose
    };
    const bundle = buildContextBundle(createDemoDataset(), input);
    const counted = structuredClone(bundle);
    counted.retrieval.droppedRelevantCount = 1_000_000;
    counted.retrieval.selectionRejectedRelevantCount = 400_000;
    counted.retrieval.budgetDroppedRelevantCount = 600_000;
    // Measured against origin/main ad28fca2a with this dataset, task and the fixed clock
    // above. Cold reanchor gains its first answer at 1075 (1073 body tokens); warm boot
    // keeps all three memories throughout and gains soul at 2150 (2143 body tokens).
    const caps = framePurpose === "reanchor"
      ? [1_000, 1_025, 1_050, 1_075, 1_100, 1_125]
      : [2_075, 2_100, 2_125, 2_150, 2_175, 2_200];
    for (const maxFrameTokens of caps) {
      const options = {
        ...input, maxFrameTokens,
        ...(framePurpose === "boot" ? { knownContractHash: bundle.contractHash, include: ["memories" as const] } : {})
      };
      const frame = buildContextFrameFromBundle(bundle, options);
      const withCounters = buildContextFrameFromBundle(counted, options);
      if (framePurpose === "reanchor") {
        expect(frame.retrieval.items.length, `main retrieval floor at ${maxFrameTokens}`)
          .toBeGreaterThanOrEqual(maxFrameTokens >= 1_075 ? 1 : 0);
      } else {
        expect(frame.included?.memories).toEqual(bundle.memories);
        expect(frame.projectAbout).toBeDefined();
        expect(frame.toolRouteContract).toBeDefined();
        if (maxFrameTokens >= 2_150) expect(frame.soul).toBeDefined();
      }
      // Every body block, including content not present in main's small fixture, must
      // be identical whether the compiler receives large drop counters or the originals.
      const { diagnostics, ...body } = frame;
      const { diagnostics: countedDiagnostics, ...countedBody } = withCounters;
      expect(countedBody, `counter-independent body at ${maxFrameTokens}`).toEqual(body);
      expect(diagnostics.bodyTokens).toBe(countTokens(JSON.stringify(body), "mixed"));
      expect(countedDiagnostics.bodyTokens).toBe(diagnostics.bodyTokens);
      expect(diagnostics.budget?.overBudget).toBe(false);
    }
  });

  it("drops optional boot envelopes before overflowing a tight micro-contract frame", () => {
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      framePurpose: "boot" as const,
      task: "boot under pressure and keep the operating contract"
    };
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, { ...input, maxFrameTokens: 1_200 });

    expect(frame.diagnostics.budget).toMatchObject({ maxTokens: 1_200, overBudget: false });
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(1_200);
    expect(frame.contract.body?.version).toBe("context-contract-micro.v1");
    expect(frame.resourceResolver).toBeDefined();
    expect(frame.operator).toBeUndefined();
    expect(frame.soul).toBeUndefined();
    expect(frame.projectAbout).toBeUndefined();
    expect(frame.toolRouteContract).toBeUndefined();
    expect(frame.facetHashes).toBeUndefined();
    expect(frame.facetStatus).toBeUndefined();
    expect(frame.diagnostics.trimmed?.spineBlocks).toEqual(expect.arrayContaining([
      "operator",
      "soul",
      "projectAbout",
      "toolRouteContract",
      "facetEnvelope",
      "livenessHash",
      "contractSummary"
    ]));
  });

  it("cold boot default degrades the lowest-priority explicit section before requested knowledge", () => {
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      framePurpose: "boot" as const,
      task: "cold boot full include budget"
    };
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["tools", "receipts", "facts", "goals", "memories", "skills"]
    });

    // SP-9: `tools` is the lowest-priority requested section here, so it is the one the budget
    // degrades — but a requested section is never deleted while a floor-sized slice fits, so it
    // is truncated to the reserved floor instead of dropped. The higher-priority knowledge
    // sections the caller asked for stay whole, and nothing lands in droppedSections.
    expect(frame.diagnostics.budget).toMatchObject({ maxTokens: 3_400, overBudget: false });
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(3_400);
    expect(frame.diagnostics.budget?.droppedSections).toEqual([]);
    expect(frame.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(frame.included?.memories).toEqual(bundle.memories);
    expect(frame.included?.skills).toEqual(bundle.skills.map((skill) => expect.objectContaining({
      id: skill.id,
      name: skill.name,
      status: skill.status,
      pointer: { tool: "hub_read_context_resource", rel: `skill/${skill.id}`, cli: expect.stringMatching(/^hub skill-get [a-z0-9-]+$/) }
    })));
    expect(frame.included?.tools).toHaveLength(1);
    expect(bundle.tools.length).toBeGreaterThan(1);
    expect(frame.included?.tools).toEqual([bundle.tools[0]]);
    expect(frame.diagnostics.trimmed?.requestedFloors).toEqual([
      { rel: "tools", keptItems: 1, droppedItems: bundle.tools.length - 1, totalItems: bundle.tools.length }
    ]);
    expect(frame.resourceResolver?.rels).toEqual(expect.arrayContaining(["tools"]));
    expect(frame.hydrationHints).toEqual(expect.arrayContaining([
      `explicit include "tools" truncated to 1 of ${bundle.tools.length} items: budget`
    ]));
  });

  it("slims hydrationHints to bounded explicit-drop markers plus the trim note (finding #8)", () => {
    const frame = buildContextFrameFromBundle(demoBundle(), { include: ALL_INCLUDES, maxFrameTokens: 10 });
    const trimmed = frame.diagnostics.trimmed;

    // Under an impossibly tight cap the bulky base hints are dropped, while one bounded marker per
    // explicitly-dropped include and the slim trim note remain. Previously remeasure() re-added
    // [baseHints, note] (larger than before the "drop"), giving the savings back; and dropPointer
    // falsely listed hydrationHints in trimmed.pointers though the field was still present.
    expect(frame.hydrationHints).toEqual([
      ...(frame.diagnostics.budget?.droppedSections ?? []).map((rel) => `explicit include "${rel}" dropped: budget`),
      expect.stringContaining("maxFrameTokens")
    ]);
    expect(trimmed?.pointers ?? []).not.toContain("hydrationHints");
  });

  it("honors tuned section drop order with contractBody still in the frozen tail", () => {
    const defaultOrder: ContextFrameInclude[] = [
      "agentDirectory", "mcpConnections", "versionLedger", "checkpoints", "skillForgeClusters", "skillImprovements",
      "tools", "documents", "receipts", "facts", "goals", "skills", "memories", "contractBody"
    ];
    const tunedOrder: ContextFrameInclude[] = [
      "memories",
      ...defaultOrder.filter((rel) => rel !== "memories")
    ];
    const frame = buildContextFrameFromBundle(demoBundle(), {
      include: ALL_INCLUDES,
      maxFrameTokens: 10,
      tuning: tuningWithSectionDropOrder(tunedOrder)
    });
    expect(frame.diagnostics.budget?.droppedSections[0]).toBe("memories");
    expect(frame.diagnostics.budget?.droppedSections.at(-1)).toBe("contractBody");
  });

  it("keeps the LARGEST fitting retrieval prefix: retaining one more item would exceed maxFrameTokens", () => {
    // Pins the binary-search correction loop (frame.ts:844-864): k is not merely *a* fitting
    // prefix, it is the largest one. A regression that stops one item short (off-by-one in the
    // correction loop) still fits the budget, so only a "k+1 would overflow" assertion catches it.
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "largest prefix probe"
    } as const;
    const retrieval = retrieveForContext(dataset, input);
    // A synthetic ~20-item list of varied tokenCount so the largest-fitting prefix is non-trivial
    // (each step changes the body size by a different amount).
    const template = retrieval.items[0]!;
    const citation = { ...retrieval.citations[0]!, id: "citation_largest_prefix" };
    const items = Array.from({ length: 20 }, (_, i) => {
      const tokenCount = 12 + (i % 5) * 9; // 12,21,30,39,48,12,... varied widths
      return {
        ...template,
        id: `retrieval_prefix_${i}`,
        citationId: citation.id,
        content: Array.from({ length: tokenCount }, () => `w${i}`).join(" "),
        tokenCount
      };
    });
    const syntheticRetrieval: RetrievalResult = {
      ...retrieval,
      items,
      citations: [citation],
      receipt: {
        ...retrieval.receipt,
        itemIds: items.map((item) => item.id),
        citationIds: [citation.id]
      },
      summary: { ...retrieval.summary, truncated: false, droppedRelevantCount: 0 }
    };
    const bundle = buildContextBundle(dataset, input, { retrieval: syntheticRetrieval });
    const unbudgeted = buildContextFrameFromBundle(bundle, { maxFrameTokens: 999_999 });
    expect(unbudgeted.retrieval.items).toHaveLength(items.length);

    // Find a budget where retrieval is partially trimmed (some kept, some dropped).
    let partial: ReturnType<typeof buildContextFrameFromBundle> | undefined;
    let maxFrameTokens = 0;
    for (let cap = unbudgeted.diagnostics.bodyTokens - 1; cap > 0; cap -= 5) {
      const candidate = buildContextFrameFromBundle(bundle, { maxFrameTokens: cap });
      const droppedCount = candidate.diagnostics.trimmed?.retrievalItems.length ?? 0;
      const keptCount = candidate.retrieval.items.length;
      if (droppedCount > 0 && keptCount > 0) {
        partial = candidate;
        maxFrameTokens = cap;
        break;
      }
    }
    expect(partial, "expected a budget that partially trims the synthetic retrieval list").toBeDefined();
    expect(partial!.diagnostics.bodyTokens).toBeLessThanOrEqual(maxFrameTokens);

    const keptIds = partial!.retrieval.items.map((item) => item.id);
    const k = keptIds.length;
    // Retrieval is trimmed as a contiguous prefix of the original ranking.
    expect(keptIds).toEqual(items.slice(0, k).map((item) => item.id));

    // The distinguishing invariant: keeping one MORE item must overflow the same budget. We probe
    // it by re-budgeting the same bundle just high enough to retain the (k+1)th item, and asserting
    // that frame's body exceeds the original cap — i.e. prefix k+1 does not fit under maxFrameTokens.
    let oneMore: ReturnType<typeof buildContextFrameFromBundle> | undefined;
    for (let cap = maxFrameTokens + 1; cap <= unbudgeted.diagnostics.bodyTokens; cap += 1) {
      const candidate = buildContextFrameFromBundle(bundle, { maxFrameTokens: cap });
      if (candidate.retrieval.items.length === k + 1) {
        oneMore = candidate;
        break;
      }
    }
    expect(oneMore, "expected a higher budget that retains exactly one more item").toBeDefined();
    expect(oneMore!.retrieval.items.map((item) => item.id)).toEqual(items.slice(0, k + 1).map((item) => item.id));
    // Retaining the (k+1)th item costs strictly more than the chosen budget allowed.
    expect(oneMore!.diagnostics.bodyTokens).toBeGreaterThan(maxFrameTokens);
  });

  it("preserves citations still referenced by retained retrieval items after trimming", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "shared citation trim"
    } as const;
    const retrieval = retrieveForContext(dataset, input);
    const sharedCitation = {
      ...retrieval.citations[0]!,
      id: "citation_shared_budget_trim"
    };
    const retainedItem = {
      ...retrieval.items[0]!,
      id: "retrieval_shared_retained",
      citationId: sharedCitation.id,
      content: "retained item with shared citation",
      tokenCount: 8
    };
    const trimmedItem = {
      ...retrieval.items[1]!,
      id: "retrieval_shared_trimmed",
      citationId: sharedCitation.id,
      content: Array.from({ length: 600 }, () => "trimmed").join(" "),
      tokenCount: 600
    };
    const sharedRetrieval: RetrievalResult = {
      ...retrieval,
      items: [retainedItem, trimmedItem],
      citations: [sharedCitation],
      receipt: {
        ...retrieval.receipt,
        itemIds: [retainedItem.id, trimmedItem.id],
        citationIds: [sharedCitation.id]
      },
      summary: {
        ...retrieval.summary,
        truncated: false,
        droppedRelevantCount: 0
      }
    };
    const bundle = buildContextBundle(dataset, input, { retrieval: sharedRetrieval });
    const unbudgeted = buildContextFrameFromBundle(bundle, { maxFrameTokens: 999_999 });

    let trimmedOnce: ReturnType<typeof buildContextFrameFromBundle> | undefined;
    for (let maxFrameTokens = unbudgeted.diagnostics.bodyTokens - 1; maxFrameTokens > 0; maxFrameTokens -= 25) {
      const candidate = buildContextFrameFromBundle(bundle, { maxFrameTokens });
      if ((candidate.diagnostics.trimmed?.retrievalItems ?? []).length === 1) {
        trimmedOnce = candidate;
        break;
      }
    }

    expect(trimmedOnce, "expected a budget boundary that trims only the shared-citation tail item").toBeDefined();
    expect(trimmedOnce?.retrieval.items.map((item) => item.id)).toEqual([retainedItem.id]);
    expect(trimmedOnce?.retrieval.citations.map((citation) => citation.id)).toContain(sharedCitation.id);
  });

  it("slims boot retrieval telemetry before dropping a paired-memory answer", () => {
    const dataset = createDemoDataset();
    dataset.memories.push(
      {
        id: "memory_budget_pair_endpoint",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "incident.qzx",
        subject: "QZX-9 production endpoint",
        content: "QZX-9 incident replay requires endpoint https://qzx-active.serai.internal/replay. Use this endpoint together with the QZX-9 authorization header.",
        source: "human",
        confidence: 1,
        createdAt: "2026-06-09T12:00:00.000Z"
      },
      {
        id: "memory_budget_pair_header",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "incident.qzx",
        subject: "QZX-9 authorization header",
        content: "QZX-9 incident replay requires authorization header X-QZX-Mode: replay-safe. Use this header together with the QZX-9 production endpoint.",
        source: "human",
        confidence: 1,
        createdAt: "2026-06-09T12:00:00.000Z"
      }
    );
    dataset.tools.push({
      id: "tool_budget_pair_noise",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      provider: "composio",
      integrationConnectionId: "int_composio",
      providerToolSlug: "qzx_replay_noise",
      name: "qzx.replay_noise",
      namespace: "qzx",
      description: "Generic QZX-9 incident replay utility that mentions endpoint and authorization header vocabulary but does not contain either required value.",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: { incidentId: "string" }
    });
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      framePurpose: "boot" as const,
      task: "QZX-9 incident replay endpoint and authorization header",
      budget: {
        tier: "custom" as const,
        maxItems: 2,
        maxTokens: 2_000,
        budgetMode: "wire" as const
      }
    };

    // Derive the ceiling from the frame's OWN untrimmed size instead of leaning on the boot
    // default happening to sit just under it. Before 2026-09-05 this frame cleared the boot
    // default only because two skill hints rode along on English filler-word matches ("and",
    // "the"); once the hint scorer stopped counting those, the untrimmed body fell under the
    // default and the trim path this test exists to prove stopped running at all.
    const bundle = buildContextBundle(dataset, input);
    const untrimmed = buildContextFrameFromBundle(bundle, { ...input, maxFrameTokens: 999_999 });
    const maxFrameTokens = untrimmed.diagnostics.bodyTokens - 50;
    const frame = buildContextFrameFromBundle(bundle, { ...input, maxFrameTokens });

    expect(new Set(frame.retrieval.items.map((item) => item.sourceId))).toEqual(new Set([
      "memory_budget_pair_header",
      "memory_budget_pair_endpoint"
    ]));
    expect(frame.diagnostics.trimmed?.retrievalItems ?? []).toEqual([]);
    expect(frame.diagnostics.trimmed?.spineBlocks).toContain("state.retrievalSummary");
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(maxFrameTokens);
    expect(frame.diagnostics.bodyTokens).toBeLessThan(untrimmed.diagnostics.bodyTokens);
  });
});
