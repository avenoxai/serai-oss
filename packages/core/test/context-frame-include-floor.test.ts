import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { countTokens } from "../src/tokenizer.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";
import { PROMOTED_TUNING_OVERRIDE_KEYS } from "../src/tuning/promoted-overrides.js";
import { validateTuningRegistry } from "../src/tuning/validate.js";
import { REQUESTED_INCLUDE_RESERVATION_SDK_IMPACT } from "../src/sdk-evolution.js";
import type { ContextFrameInclude } from "../src/types.js";

const FIXED_NOW = new Date("2026-08-01T12:00:00.000Z");
// Whole-frame golden hash: the tripwire for UNINTENDED frame-byte drift from the include-floor
// reservation machinery. It moves only when the frame contract itself intentionally changes,
// and every move must name the change here.
//   2026-09-05  UNMOVED across the retrieval-authority split and RetrievalItem.asOf. Both are
//               deliberately inert on a DEFAULT_TUNING frame: the authority knobs default to 0,
//               and `asOf` is a retrieval-result field the frame renders into `content` and then
//               strips, so it never reaches the frame body. A move here from either change would
//               mean the default frame started paying for a dark feature.
//   2026-09-05  MOVED by SKR-3 (skill-hint decision content). `ContextFrameSkillDescriptor` gained
//               three optional fields — a sanitized one-line `description`, the `matched` task
//               terms, and `bodyTokens` — so an explicit `include: ["skills"]` frame and the
//               passive skill retrieval items now carry them. Intentional widening, not drift.
//   2026-09-26  MOVED by the surface-native CLI retrieval pointer on skill descriptors.
//   2026-09-26  MOVED by compact hydration diagnostics and measured frame wire cost under an
//               explicit maxFrameTokens cap. The body and requested include remain unchanged.
//   2026-09-28  RECOMPUTED by the stack-0928 integrator for both moves above combined
//               (#117 fx-9b2818e5 CLI pointer + #134 fx-65b1ebef wire-cost diagnostics).
//   2026-09-28  MOVED drop counters from the budgeted body to diagnostics.retrievalDrops.
//               Content is unchanged; body/wire accounting reflects the new metadata placement.
//   2026-09-30  MOVED after git.push increased the demo catalog tool count by one. Tool hints
//               stayed identical; the new contextSnapshotId/stateHash/livenessHash hex
//               re-tokenizes the boot frame and moves its trim profile.
//   2026-10-04  MOVED by Composio readiness alignment (PR #274). The demo's unbound
//               `linear.create_issue` (tool_linear_issue, no integrationConnectionId) is now
//               `needs_credentials` and leaves the ready-tool set; it is the only demo tool whose
//               readiness changed. Tool hints and every body section stayed identical: only
//               contextSnapshotId/stateHash/livenessHash moved, and their new hex re-tokenizes
//               the body from 10367 to 10364 tokens (bodyBytes unchanged at 33489).
//   2026-10-18  MOVED by #1471 (equal-age recency percentiles break ties by binary ID instead of
//               dataset assembly order). One equal-age demo repo_code item
//               (item_fd6ba76d47abd95a7123e459, "V0 skeleton build") re-scores 0.024044 -> 0.024016
//               in retrieval.items and its citation. Item and citation order are unchanged; no
//               other frame field moved.
//   2026-12-08  MOVED by the public-export scrub: the demo workspace is renamed (Northwind) and
//               the demo soul/seat persona texts are rewritten as invented content. Only demo
//               text and the hashes derived from it moved; no frame code changed.
const BELOW_CLIFF_FRAME_SHA256 = "47e6bee7a0f2d588833acf092fc7c2863e7ecc7b2914c4a74063b8f714f4d060";

function bundleInput(task: string, framePurpose?: "boot") {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    task,
    ...(framePurpose ? { framePurpose } : {})
  };
}

function tuningWithFloorItems(floorItems: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["frame.requestedIncludeFloorItems"];
  if (!knob) throw new Error("missing frame.requestedIncludeFloorItems knob");
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.floor-items`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "frame.requestedIncludeFloorItems": { ...knob, value: floorItems }
    }
  };
}

function tuningWithSectionDropOrder(order: ContextFrameInclude[]): HubTuning {
  const knob = DEFAULT_TUNING.knobs["frame.sectionDropOrder"];
  if (!knob) throw new Error("missing frame.sectionDropOrder knob");
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.include-floor`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "frame.sectionDropOrder": { ...knob, value: order }
    }
  };
}

describe("context frame explicit include drop floor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("demotes a full contract so requested evidence fits", () => {
    const input = bundleInput("requested memories under a low implicit-purpose cap");
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: 2_600
    });
    expect(frame.contract.body).toMatchObject({
      version: "context-contract-micro.v1",
      fullBody: { rel: "contractBody", uri: expect.any(String) }
    });
    expect(frame.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(frame.included?.memories?.length).toBeGreaterThan(0);
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.trimmed?.spineBlocks).toContain("contractBody");
    expect(frame.diagnostics.budget?.truncated).toBe(true);
  });

  it("keeps the full contract when requested array flooring alone fits", () => {
    const input = bundleInput("requested memories with room for a floored array");
    const bundle = buildContextBundle(createDemoDataset(), input);
    let frame: ReturnType<typeof buildContextFrameFromBundle> | undefined;
    for (let maxFrameTokens = 5_000; maxFrameTokens <= 5_750; maxFrameTokens += 25) {
      const candidate = buildContextFrameFromBundle(bundle, { ...input, include: ["memories"], maxFrameTokens });
      if (candidate.diagnostics.trimmed?.requestedFloors?.length &&
          candidate.contract.body?.version !== "context-contract-micro.v1") {
        frame = candidate;
        break;
      }
    }
    expect(frame, "a floor-only budget must exist for the demo memories").toBeDefined();
    expect(frame?.diagnostics.budget?.overBudget).toBe(false);
    expect(frame?.diagnostics.trimmed?.spineBlocks).not.toContain("contractBody");
  });

  it("keeps a below-cliff frame byte-identical", () => {
    const input = bundleInput("explicit include floor byte baseline");
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, {
      include: ["skills"],
      maxFrameTokens: 100_000
    });
    const rendered = JSON.stringify(frame);

    expect(frame.diagnostics.bodyTokens).toBeLessThan(100_000);
    expect(frame.skillHints).toEqual([]);
    expect(rendered).not.toContain("instructionExcerpt");
    // Authority marking is dark under DEFAULT_TUNING, so the baseline covers the un-annotated
    // frame; `asOf` is stripped at the frame projection, so it never reaches a frame item either.
    // (The frame's own `state.asOf` compile instant is a different field and stays.)
    expect(rendered).not.toContain("[authority:");
    expect(rendered).not.toContain("retiredSourceIds");
    expect(frame.retrieval.items.length).toBeGreaterThan(0);
    for (const item of frame.retrieval.items) {
      expect(Object.prototype.hasOwnProperty.call(item, "asOf"), item.id).toBe(false);
    }
    expect(createHash("sha256").update(rendered).digest("hex")).toBe(BELOW_CLIFF_FRAME_SHA256);
  });

  it("drops implicit/default blocks before an explicit include", () => {
    const input = bundleInput("explicit skills survive default pressure", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["skills"],
      maxFrameTokens: 2_200
    });

    expect(frame.diagnostics.budget).toMatchObject({
      maxTokens: 2_200,
      droppedSections: [],
      overBudget: false
    });
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(2_200);
    expect(frame.diagnostics.trimmed?.spineBlocks).toEqual(expect.arrayContaining([
      "toolHints",
      "activeRunsSummary",
      "operator",
      "soul"
    ]));
    expect(frame.included?.skills).toEqual(bundle.skills.map((skill) => expect.objectContaining({
      id: skill.id,
      name: skill.name,
      status: skill.status,
      pointer: { tool: "hub_read_context_resource", rel: `skill/${skill.id}`, cli: expect.stringMatching(/^hub skill-get [a-z0-9-]+$/) }
    })));
    expect(frame.diagnostics.trimmed?.includedSections).toEqual([]);
  });

  it("marks an explicit include in-band when the hard ceiling still forces its drop", () => {
    const input = bundleInput("explicit skills hit the hard ceiling", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["skills"],
      maxFrameTokens: 10
    });
    const marker = "explicit include \"skills\" dropped: budget";

    expect(frame.included?.skills).toBeUndefined();
    expect(frame.diagnostics.budget).toMatchObject({
      maxTokens: 10,
      droppedSections: ["skills"],
      overBudget: true
    });
    expect(frame.hydrationHints).toContain(marker);
    const rendered = JSON.parse(JSON.stringify(frame)) as { hydrationHints?: string[] };
    expect(rendered.hydrationHints).toContain(marker);
    const { diagnostics, ...body } = frame;
    expect(countTokens(JSON.stringify(body), "mixed")).toBe(diagnostics.bodyTokens);
    expect(frame.diagnostics.trimmed?.includedSections).toEqual(["skills"]);
    expect(frame.diagnostics.trimmed?.retrievalItems.length).toBeGreaterThan(0);
    expect(frame.diagnostics.trimmed?.spineBlocks.length).toBeGreaterThan(0);
  });

  it("preserves tuned relative drop order among multiple explicit includes", () => {
    const input = bundleInput("multiple explicit includes hit the hard ceiling", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);
    const knob = DEFAULT_TUNING.knobs["frame.sectionDropOrder"];
    if (!knob || !Array.isArray(knob.value)) throw new Error("missing frame.sectionDropOrder values");
    const tunedOrder: ContextFrameInclude[] = [
      "memories",
      "skills",
      ...(knob.value as ContextFrameInclude[]).filter((rel) => rel !== "memories" && rel !== "skills")
    ];
    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["skills", "memories"],
      maxFrameTokens: 10,
      tuning: tuningWithSectionDropOrder(tunedOrder)
    });

    expect(frame.diagnostics.budget?.droppedSections).toEqual(["memories", "skills"]);
    expect(frame.diagnostics.trimmed?.includedSections).toEqual(["memories", "skills"]);
    expect(frame.hydrationHints).toEqual([
      "explicit include \"memories\" dropped: budget",
      "explicit include \"skills\" dropped: budget",
      expect.stringContaining("maxFrameTokens=10")
    ]);
  });
});

describe("SP-9 reserved floor for explicitly requested include[] sections", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("compacts an oversized unknown contract before dropping requested memories", () => {
    const input = bundleInput("requested memories with a large contract");
    const bundle = buildContextBundle(createDemoDataset(), input);
    const largeBrief = "contract guidance ".repeat(2_000);
    bundle.contract.operatingBrief = largeBrief;
    bundle.operatingBrief = largeBrief;

    const frame = buildContextFrameFromBundle(bundle, {
      ...input, include: ["memories"], maxFrameTokens: 3_000
    });

    expect(bundle.memories.length).toBeGreaterThan(0);
    expect(frame.included?.memories?.length).toBeGreaterThan(0);
    expect(frame.contract.body).toMatchObject({
      version: "context-contract-micro.v1",
      fullBody: { rel: "contractBody", uri: `serai://context/${bundle.contextSnapshotId}/contractBody` }
    });
    expect(frame.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(3_000);
  });

  // A 1_350-token cap cannot carry the whole memories section, even with drop counters
  // outside the body. Before SP-9 the only lever for an explicit section was `delete`:
  // the caller asked for memories and received none.
  const FLOOR_CLIFF_MAX_TOKENS = 1_350;
  // Below this cap not even the one-item floor slice fits, so the requested section must be
  // dropped — and the drop has to be reported, not swallowed.
  const BELOW_FLOOR_MAX_TOKENS = 1_000;

  it("delivers a requested section at its reserved floor instead of dropping it whole", () => {
    const input = bundleInput("requested memories survive at the floor", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: FLOOR_CLIFF_MAX_TOKENS
    });

    expect(bundle.memories.length).toBeGreaterThan(1);
    expect(frame.included?.memories).toEqual([bundle.memories[0]]);
    expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(FLOOR_CLIFF_MAX_TOKENS);
    expect(frame.diagnostics.budget).toMatchObject({
      maxTokens: FLOOR_CLIFF_MAX_TOKENS,
      overBudget: false,
      droppedSections: []
    });
    expect(frame.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(frame.diagnostics.trimmed?.requestedFloors).toEqual([
      { rel: "memories", keptItems: 1, droppedItems: bundle.memories.length - 1, totalItems: bundle.memories.length }
    ]);
    expect(frame.hydrationHints).toContain(
      `explicit include "memories" truncated to 1 of ${bundle.memories.length} items: budget`
    );
    // The delivered frame equals the measured frame: the in-band floor marker is inside the count.
    const { diagnostics, ...body } = frame;
    expect(countTokens(JSON.stringify(body), "mixed")).toBe(diagnostics.bodyTokens);
  });

  it("sheds the ranked retrieval floor before an explicit include floor", () => {
    const input = bundleInput("requested memories survive retrieval pressure", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);
    const frames = [1_100, 1_150, 1_200, 1_250, 1_300, 1_350].map((maxFrameTokens) =>
      buildContextFrameFromBundle(bundle, { ...input, include: ["memories"], maxFrameTokens }));
    const frame = frames.find((candidate) =>
      candidate.retrieval.items.length === 0 && candidate.included?.memories?.length === 1 &&
      candidate.diagnostics.budget?.overBudget === false);

    expect(frame, "a tight frame should keep the requested floor after retrieval yields").toBeDefined();
    expect(frame!.diagnostics.trimmed?.retrievalItems.length).toBeGreaterThan(0);
    expect(frame!.diagnostics.budget?.droppedSections).toEqual([]);
  });

  it("would have dropped that same requested section whole without a smaller-than-section floor", () => {
    // Counterfactual for the regression above: raising the floor to the section's own size
    // removes the partial-delivery lever and reproduces the pre-SP-9 all-or-nothing drop at the
    // identical budget. It also pins that the floor knob — not an incidental trim — is what
    // saved the section.
    const input = bundleInput("requested memories survive at the floor", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: FLOOR_CLIFF_MAX_TOKENS,
      tuning: tuningWithFloorItems(bundle.memories.length)
    });

    expect(frame.included?.memories).toBeUndefined();
    expect(frame.diagnostics.trimmed?.requestedFloors).toBeUndefined();
    expect(frame.diagnostics.budget?.droppedSections).toEqual(["memories"]);
    expect(frame.diagnostics.budget?.droppedRequested).toEqual([
      expect.objectContaining({ rel: "memories", reason: "budget" })
    ]);
  });

  it("honors a tuned floor larger than one entry", () => {
    const input = bundleInput("requested memories floored at two entries", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const roomy = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: 1_600,
      tuning: tuningWithFloorItems(2)
    });

    expect(bundle.memories.length).toBeGreaterThan(2);
    // 1_600 fits the whole section, so nothing is floored: the floor is a drop guard, not a cap.
    expect(roomy.included?.memories).toEqual(bundle.memories);
    expect(roomy.diagnostics.trimmed?.requestedFloors).toBeUndefined();

    const tight = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: FLOOR_CLIFF_MAX_TOKENS,
      tuning: tuningWithFloorItems(2)
    });

    expect(tight.included?.memories).toEqual(bundle.memories.slice(0, 2));
    expect(tight.diagnostics.trimmed?.requestedFloors).toEqual([
      { rel: "memories", keptItems: 2, droppedItems: bundle.memories.length - 2, totalItems: bundle.memories.length }
    ]);
  });

  it("reports droppedRequested with the measured cost when even the floor does not fit", () => {
    const input = bundleInput("requested memories cannot fit at all", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: BELOW_FLOOR_MAX_TOKENS
    });

    expect(frame.included?.memories).toBeUndefined();
    expect(frame.diagnostics.budget?.overBudget).toBe(true);
    // The whole point of SP-9: overBudget with zero delivered sections on an explicit ask now
    // names the section, why it went, and what it would have cost.
    const dropped = frame.diagnostics.budget?.droppedRequested;
    expect(dropped).toHaveLength(1);
    expect(dropped?.[0]).toMatchObject({ rel: "memories", reason: "budget", flooredToItems: 1 });
    expect(dropped?.[0]?.neededTokens).toBeGreaterThan(0);
    expect(dropped?.[0]?.neededBytes).toBeGreaterThan(0);
    expect(dropped?.[0]?.availableTokens).toBe(0);
    // A dropped section is never also reported as delivered-at-floor.
    expect(frame.diagnostics.trimmed?.requestedFloors).toBeUndefined();
    expect(frame.hydrationHints).toContain('explicit include "memories" dropped: budget');
    expect(frame.hydrationHints).not.toContain(
      `explicit include "memories" truncated to 1 of ${bundle.memories.length} items: budget`
    );
  });

  it("separates the delivered-attempt cost from the full-section retry cost", () => {
    const input = bundleInput("requested memories cost accounting", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: BELOW_FLOOR_MAX_TOKENS
    });
    const dropped = frame.diagnostics.budget?.droppedRequested?.[0];
    const needed = dropped?.neededTokens ?? 0;
    const full = dropped?.fullSectionTokens ?? 0;

    // neededTokens is what the frame ACTUALLY tried to deliver: the one-item floor slice. It is a
    // real number, but it is a lower bound on the shortfall, not the retry target.
    expect(dropped?.flooredToItems).toBe(1);
    expect(needed).toBeGreaterThan(0);
    expect(full).toBeGreaterThan(needed);

    // LOW-1 regression: raising the cap by neededTokens alone re-floors and re-drops the section,
    // because it only ever paid for the floor slice. The contract must not promise otherwise.
    const byNeeded = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: frame.diagnostics.bodyTokens + needed
    });
    expect(byNeeded.included?.memories).toBeUndefined();
    expect(byNeeded.diagnostics.budget?.droppedRequested).toHaveLength(1);

    // fullSectionTokens IS the retry target: bodyTokens + fullSectionTokens delivers the
    // untruncated section with nothing floored and nothing dropped.
    const byFull = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["memories"],
      maxFrameTokens: frame.diagnostics.bodyTokens + full
    });
    expect(byFull.included?.memories).toEqual(bundle.memories);
    expect(byFull.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(byFull.diagnostics.trimmed?.requestedFloors).toBeUndefined();
  });

  it("reports fullSectionTokens equal to neededTokens for a section that was never floored", () => {
    const input = bundleInput("requested contract body cost accounting", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    // contractBody is object-valued, so nothing is floored and the delivered attempt IS the
    // whole section — the two costs must coincide rather than double-count.
    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["contractBody"],
      maxFrameTokens: 10
    });
    const dropped = frame.diagnostics.budget?.droppedRequested?.[0];

    expect(dropped).toMatchObject({ rel: "contractBody", reason: "budget" });
    expect(dropped).not.toHaveProperty("flooredToItems");
    expect(dropped?.fullSectionTokens).toBe(dropped?.neededTokens);
    expect(dropped?.neededTokens).toBeGreaterThan(0);
  });

  it.each([
    [10],
    [400],
    [1_000],
    [1_200],
    [1_400],
    [1_600],
    [2_400],
    [3_400]
  ])("never leaves a requested section silently absent at maxFrameTokens=%i", (maxFrameTokens) => {
    const requested: ContextFrameInclude[] = ["memories", "skills", "facts"];
    const input = bundleInput("requested include accountability sweep", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const frame = buildContextFrameFromBundle(bundle, { ...input, include: requested, maxFrameTokens });
    const floors = frame.diagnostics.trimmed?.requestedFloors ?? [];
    const drops = frame.diagnostics.budget?.droppedRequested ?? [];
    const droppedRels = drops.map((entry) => entry.rel);
    const flooredRels = floors.map((entry) => entry.rel);

    for (const rel of requested) {
      if (frame.included?.[rel] === undefined) {
        expect(droppedRels).toContain(rel);
      }
    }
    // Floored and dropped are disjoint, and both are bounded by what the caller asked for.
    expect(flooredRels.filter((rel) => droppedRels.includes(rel))).toEqual([]);
    expect(droppedRels.every((rel) => requested.includes(rel))).toBe(true);
    expect(flooredRels.every((rel) => requested.includes(rel))).toBe(true);
    // Every structured drop carries a reason and a cost the caller can act on.
    for (const entry of drops) {
      expect(entry.reason).toBe("budget");
      expect(entry.neededTokens).toBeGreaterThan(0);
      expect(entry.neededBytes).toBeGreaterThan(0);
      expect(frame.hydrationHints).toContain(`explicit include "${entry.rel}" dropped: budget`);
    }
    // A floored section still delivered real evidence rather than an empty shell.
    for (const entry of floors) {
      expect(entry.keptItems).toBeGreaterThanOrEqual(1);
      expect(entry.totalItems).toBeGreaterThan(entry.keptItems);
      expect((frame.included?.[entry.rel] as unknown[] | undefined)?.length).toBe(entry.keptItems);
    }
  });

  it.each([
    [10],
    [400],
    [1_000],
    [1_400],
    [2_000],
    [3_400]
  ])("leaves the default no-include frame free of SP-9 fields at maxFrameTokens=%i", (maxFrameTokens) => {
    const input = bundleInput("default frame stays untouched", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const frame = buildContextFrameFromBundle(bundle, { ...input, maxFrameTokens });
    const rendered = JSON.stringify(frame);

    expect(frame.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(frame.diagnostics.trimmed?.requestedFloors).toBeUndefined();
    expect(rendered).not.toContain("droppedRequested");
    expect(rendered).not.toContain("requestedFloors");
    expect(rendered).not.toContain("truncated to");
    const { diagnostics, ...body } = frame;
    expect(countTokens(JSON.stringify(body), "mixed")).toBe(diagnostics.bodyTokens);
  });

  it("keeps an object-valued requested section atomic and still reports its drop", () => {
    const input = bundleInput("requested contract body cannot be floored", "boot");
    const bundle = buildContextBundle(createDemoDataset(), input);

    const frame = buildContextFrameFromBundle(bundle, {
      ...input,
      include: ["contractBody"],
      maxFrameTokens: 10
    });

    // contractBody is an object, so there is no slice to reserve: it drops whole, but the drop
    // is still named with its cost instead of vanishing behind overBudget.
    expect(frame.included?.contractBody).toBeUndefined();
    expect(frame.diagnostics.trimmed?.requestedFloors).toBeUndefined();
    expect(frame.diagnostics.budget?.droppedRequested).toEqual([
      expect.objectContaining({ rel: "contractBody", reason: "budget" })
    ]);
    expect(frame.diagnostics.budget?.droppedRequested?.[0]).not.toHaveProperty("flooredToItems");
  });
});

describe("SP-9 SDK-impact ledger", () => {
  it("classifies every piece of the reserved-include contract and names its owners", () => {
    expect(REQUESTED_INCLUDE_RESERVATION_SDK_IMPACT.ownerCapabilities).toEqual(["contextAssembler", "retrieval"]);
    const decisions = [
      REQUESTED_INCLUDE_RESERVATION_SDK_IMPACT.requestedIncludeFloor,
      REQUESTED_INCLUDE_RESERVATION_SDK_IMPACT.droppedRequestedDiagnostics,
      REQUESTED_INCLUDE_RESERVATION_SDK_IMPACT.requestedIncludeFloorKnob
    ];
    // Every capability is classified (portable / deferred / runtime-only) with a reason, so the
    // SDK gate cannot go silent on this change.
    for (const decision of decisions) {
      expect(["portable", "deferred", "runtime-only"]).toContain(decision.disposition);
      expect(decision.reason.length).toBeGreaterThan(40);
    }
    expect(decisions.map((decision) => decision.disposition)).toEqual([
      "runtime-only",
      "runtime-only",
      "runtime-only"
    ]);
  });

  it("keeps the floor knob inside the promoted tuning-override allowlist", () => {
    // A knob that is mutable but not promoted cannot be set through the governed override path,
    // which would make the floor untunable in practice.
    expect(DEFAULT_TUNING.knobs["frame.requestedIncludeFloorItems"]?.mutable).toBe(true);
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain("frame.requestedIncludeFloorItems");
    expect(validateTuningRegistry(DEFAULT_TUNING)).toEqual([]);
  });
});
