import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle } from "../src/context/bundle.js";
import { buildContextFrameFromBundle, parseContextFrameResourceUri } from "../src/context/frame.js";
import { COMPACT_FRAME_RECOVERY_LINE, COMPACT_FRAME_RULE_LINE, renderCompactContextFrame } from "../src/context/compact.js";
import {
  compareContextContinuationSources,
  contextContinuationSourceDigests,
  resolveContextContinuationFromBundle
} from "../src/context/continuation.js";
import { createDemoDataset } from "../src/fixtures.js";
import { countTokens } from "../src/tokenizer.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, lifecycle: "session-start" as const };
const tokens = (value: unknown) => countTokens(JSON.stringify(value), "mixed");
function section(result: ReturnType<typeof resolveContextContinuationFromBundle>) {
  if (!("section" in result)) throw new Error("Expected a collection section, received a skill resource.");
  return result.section;
}
function sectionIds(result: ReturnType<typeof resolveContextContinuationFromBundle>): string[] {
  const rows = section(result);
  if (!Array.isArray(rows)) throw new Error("Expected an available collection section.");
  return rows.map(row => {
    if (!row || typeof row !== "object" || typeof row.id !== "string") throw new Error("Expected a section record with an id.");
    return row.id;
  });
}


describe("current scoped context continuation", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z")); });
  afterEach(() => vi.useRealTimers());

  it.each([NaN, Infinity, -Infinity])("rejects nonfinite maxTokens %s with the budget validation error", maxTokens => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
    expect(() => resolveContextContinuationFromBundle(bundle, {
      requestedSnapshotId: bundle.contextSnapshotId, rel: "memories", maxTokens
    })).toThrowError(new Error("Context resource maxTokens must be an integer from 1 to 16384."));
  });

  it.each([NaN, Infinity, -Infinity])("rejects nonfinite offset %s with the offset validation error", offset => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
    expect(() => resolveContextContinuationFromBundle(bundle, {
      requestedSnapshotId: bundle.contextSnapshotId, rel: "memories", maxTokens: 8000, offset
    })).toThrowError(new Error("Context resource offset must be a nonnegative safe integer."));
  });

  it.each([NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid host token measurement %s with the measurement validation error", measured => {
      const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
      const measureTokens = vi.fn(() => measured);
      expect(() => resolveContextContinuationFromBundle(bundle, {
        requestedSnapshotId: bundle.contextSnapshotId, rel: "memories", maxTokens: 8000, measureTokens
      })).toThrowError(new Error("Context continuation measurement must return a nonnegative token count."));
      expect(measureTokens).toHaveBeenCalled();
      expect(measureTokens.mock.calls[0]).toEqual([expect.objectContaining({
        contextSnapshotId: bundle.contextSnapshotId,
        rel: "memories"
      })]);
    }
  );

  it("bounds scoped pointer inputs before a recovery envelope can echo them", () => {
    const oversized = "UNTRUSTED_POINTER_MARKER_".repeat(50);
    for (const uri of [
      `serai://context/${oversized}/memories`,
      `serai://context/${"x".repeat(257)}/memories`,
      `serai://context/snapshot/skill/${"x".repeat(257)}`
    ]) {
      try {
        parseContextFrameResourceUri(uri);
        throw new Error("Expected a bounded pointer validation failure.");
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        expect(error.message).not.toContain(oversized);
        expect(error.message).toMatch(/at most (256|1024) characters/);
      }
    }
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
    expect(() => resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: oversized, rel: "memories", maxTokens: 1 }))
      .toThrow(/snapshot.*at most 256 characters/);
  });

  it("detects changed content even when collection IDs, timestamps, and snapshot summaries stay equal", () => {
    const dataset = createDemoDataset();
    const before = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    const first = resolveContextContinuationFromBundle(before, { requestedSnapshotId: before.contextSnapshotId, rel: "memories", maxTokens: 8000 });
    const oldContent = dataset.memories[0]!.content;
    dataset.memories[0]!.content = "The supported endpoint moved to the current scoped service.";
    const after = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    expect(after.contextSnapshotId).toBe(before.contextSnapshotId);
    const second = resolveContextContinuationFromBundle(after, { requestedSnapshotId: before.contextSnapshotId, rel: "memories", expectedContentHash: first.continuation.contentHash, maxTokens: 8000 });
    expect(second.continuation.status).toBe("changed");
    expect(second.continuation.contentComparison).toBe("changed");
    expect(JSON.stringify(section(second))).not.toContain(oldContent);
    expect(JSON.stringify(section(second))).toContain(dataset.memories[0]!.content);
    expect(second.continuation.authority.rule).toBe(COMPACT_FRAME_RULE_LINE);
  });

  it("recovers without a previous process cache and does not assert unobserved equality", () => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
    const recovered = resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: "facts" });
    expect(recovered.continuation).toMatchObject({ status: "unverified", contentComparison: "unknown", scope, completeness: { complete: true } });
    expect(section(recovered)).toHaveLength(bundle.facts.length);
    expect(recovered.continuation.recovery.uri).toBe(`serai://context/${bundle.contextSnapshotId}/facts`);
    expect(recovered.served).toBe("compiled"); // Pure input is not authenticated runtime evidence.
  });

  it.each(["contractBody", "agentDirectory"] as const)("reports healthy facet-only %s coverage as complete", rel => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
    const result = resolveContextContinuationFromBundle(bundle, {
      requestedSnapshotId: bundle.contextSnapshotId, rel, maxTokens: 16384
    });
    expect(result.continuation.completeness).toMatchObject({
      complete: true, hydration: "complete", budgetLimited: false
    });
    expect(result.continuation.recovery.action).toBe("none");
  });

  it.each([
    ["contractBody", "workspace"],
    ["agentDirectory", "kernel"]
  ] as const)("does not claim %s coverage when admitted authority %s is unavailable", (rel, facet) => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
    bundle.diagnostics.hydration.degradedFacets = [facet];
    const result = resolveContextContinuationFromBundle(bundle, {
      requestedSnapshotId: bundle.contextSnapshotId, rel, maxTokens: 16384
    });
    expect(result.continuation.completeness).toMatchObject({ complete: false, hydration: "degraded" });
    expect(result.continuation.recovery.action).toBe("use-targeted-domain-read-for-unobserved-state");
  });

  it("reports checkpoint truncation in a compound version ledger even when latest versions are complete", () => {
    const dataset = createDemoDataset();
    dataset.checkpoints = Array.from({ length: 30 }, (_, index) => ({
      ...dataset.checkpoints[0]!, id: `checkpoint_ledger_${index}`
    }));
    const bundle = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    expect(bundle.diagnostics.counts.latestVersions.truncated).toBe(false);
    expect(bundle.versionLedger.checkpoints).toHaveLength(16);
    const result = resolveContextContinuationFromBundle(bundle, {
      requestedSnapshotId: bundle.contextSnapshotId, rel: "versionLedger", maxTokens: 16384
    });
    expect(result.continuation.completeness).toMatchObject({
      complete: false, collectionTruncated: true, budgetLimited: false,
      collections: {
        latestVersions: { collectionTruncated: false },
        checkpoints: { totalInHydratedScope: 30, returned: 16, collectionTruncated: true }
      }
    });
    expect(result.continuation.recovery.action).toBe("use-targeted-domain-read-for-unobserved-state");
    expect(result.continuation.recovery.unobservedCollections).toEqual(["checkpoints"]);
    const full = buildContextBundle(dataset, { ...scope, framePurpose: "gate", collectionLimits: { checkpoints: 32 } });
    const complete = resolveContextContinuationFromBundle(full, {
      requestedSnapshotId: full.contextSnapshotId, rel: "versionLedger", maxTokens: 16384
    });
    expect(complete.continuation.completeness.complete).toBe(true);
    expect(complete.continuation.recovery.action).toBe("none");
    full.diagnostics.hydration.collections.checkpoints!.status = "windowed";
    const windowed = resolveContextContinuationFromBundle(full, {
      requestedSnapshotId: full.contextSnapshotId, rel: "versionLedger", maxTokens: 16384
    });
    expect(windowed.continuation.completeness).toMatchObject({ complete: false, hydration: "windowed", collectionTruncated: false });
    expect(windowed.continuation.recovery.unobservedCollections).toEqual(["checkpoints"]);
    full.diagnostics.hydration.degradedFacets = ["versionLedger"];
    const unavailable = resolveContextContinuationFromBundle(full, {
      requestedSnapshotId: full.contextSnapshotId, rel: "versionLedger", maxTokens: 16384
    });
    expect(section(unavailable)).toBeUndefined();
    expect(unavailable.continuation.completeness).toMatchObject({ complete: false, hydration: "degraded" });
    expect(unavailable.continuation.recovery.unobservedCollections).toEqual(["latestVersions", "checkpoints"]);
  });

  it("stops returning an expired record after the clock changes, with no content cache reuse", () => {
    const dataset = createDemoDataset();
    dataset.memories[0]!.validUntil = "2026-09-12T00:00:01.000Z";
    const before = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    const previous = resolveContextContinuationFromBundle(before, { requestedSnapshotId: before.contextSnapshotId, rel: "memories", maxTokens: 8000 });
    vi.advanceTimersByTime(2000);
    const after = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    const recovered = resolveContextContinuationFromBundle(after, { requestedSnapshotId: before.contextSnapshotId, rel: "memories", expectedContentHash: previous.continuation.contentHash, maxTokens: 8000 });
    expect(JSON.stringify(section(recovered))).not.toContain(dataset.memories[0]!.content);
    expect(recovered.continuation.status).toBe("changed");
  });

  it("pages whole evidence records within budget and invalidates offsets on changed content", () => {
    const dataset = createDemoDataset();
    dataset.memories = [0, 1].map((index) => ({ ...dataset.memories[0]!, id: `continuation-memory-${index}`, content: `Essential record ${index}. ${"Evidence with source provenance. ".repeat(90)}` }));
    const bundle = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    const first = resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: "memories", maxTokens: 1600 });
    expect(first.continuation.completeness).toMatchObject({ complete: false, returned: 1, budgetLimited: true });
    expect(tokens(first)).toBeLessThanOrEqual(1600);
    const next = first.continuation.recovery;
    const second = resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: "memories", offset: next.offset, expectedContentHash: next.expectedContentHash, maxTokens: 1600 });
    expect(second.continuation.completeness).toMatchObject({ returned: 1, budgetLimited: false });
    expect(tokens(second)).toBeLessThanOrEqual(1600);
    expect([...sectionIds(first), ...sectionIds(second)].sort())
      .toEqual(dataset.memories.map(row => row.id).sort());
    dataset.memories[0]!.content += " A changed condition.";
    const changed = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    expect(() => resolveContextContinuationFromBundle(changed, { requestedSnapshotId: bundle.contextSnapshotId, rel: "memories", offset: next.offset, expectedContentHash: next.expectedContentHash })).toThrow(/restart at offset 0/);
    expect(() => resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: "memories", offset: 1 })).toThrow(/restart at offset 0/);
  });

  it("keeps the authority floor visible and reports optional missing context without stale bytes", () => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, framePurpose: "gate" });
    const refused = resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: "facts", maxTokens: 1 });
    expect(refused.continuation.budget.overBudget).toBe(true);
    expect(section(refused)).toBeUndefined();
    expect(refused.continuation.authority.rule).toBe(COMPACT_FRAME_RULE_LINE);
    bundle.diagnostics.hydration.degraded = true;
    bundle.diagnostics.hydration.degradedFacets = ["memory"];
    const missing = resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: "facts" });
    expect(section(missing)).toBeUndefined();
    expect(missing.continuation.completeness).toMatchObject({ complete: false, hydration: "degraded" });
  });

  it.each(["absent", "degraded"] as const)("returns body-free %s skill recovery from a cold optional projection", hydration => {
    const dataset = createDemoDataset();
    const skillId = dataset.skills[0]!.id;
    dataset.skills = [];
    const bundle = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    bundle.diagnostics.hydration.collections.skills!.status = hydration;
    if (hydration === "degraded") bundle.diagnostics.hydration.degradedFacets = ["skills"];
    const missing = resolveContextContinuationFromBundle(bundle, {
      requestedSnapshotId: "previous-skill-observation", rel: `skill/${skillId}`, maxTokens: 8000
    });
    expect(missing).toMatchObject({ kind: "skill", skillId, continuation: {
      completeness: { complete: false, hydration, available: 0, returned: 0 },
      recovery: { action: "use-targeted-domain-read-for-unobserved-state" }
    } });
    expect(missing).not.toHaveProperty("skill");
    expect(missing).not.toHaveProperty("markdown");
    expect(missing.continuation.recovery.uri).toBe(`serai://context/${bundle.contextSnapshotId}/skill/${skillId}`);
  });

  it("suppresses residual skill bodies on a degraded facet but refuses invisible skills in successfully observed state", () => {
    const dataset = createDemoDataset();
    const bundle = buildContextBundle(dataset, { ...scope, framePurpose: "gate" });
    const skill = bundle.skills[0]!;
    bundle.diagnostics.hydration.degradedFacets = ["skills"];
    const degraded = resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: `skill/${skill.id}` });
    expect(degraded).not.toHaveProperty("skill");
    expect(degraded).not.toHaveProperty("markdown");
    expect(JSON.stringify(degraded)).not.toContain(skill.draftContent);
    bundle.diagnostics.hydration.degradedFacets = [];
    expect(() => resolveContextContinuationFromBundle(bundle, { requestedSnapshotId: bundle.contextSnapshotId, rel: "skill/invisible_skill" }))
      .toThrow(/not visible/);
  });

  it("retains explicit compact recovery and saves delivered tokens with zero targeted retrieval executions", () => {
    const dataset = createDemoDataset();
    let fullRetrievals = 0;
    let targetedRetrievals = 0;
    const full = buildContextBundle(dataset, { ...scope, task: "release checklist and approvals", framePurpose: "boot" }, { onRetrieval: () => { fullRetrievals += 1; } });
    const fullFrame = buildContextFrameFromBundle(full, { include: ["memories", "facts", "documents", "receipts", "contractBody"] });
    const compact = renderCompactContextFrame(fullFrame, "gate");
    const targeted = buildContextBundle(dataset, { ...scope, framePurpose: "gate" }, { onRetrieval: () => { targetedRetrievals += 1; } });
    const memory = resolveContextContinuationFromBundle(targeted, { requestedSnapshotId: full.contextSnapshotId, rel: "memories" });
    const facts = resolveContextContinuationFromBundle(targeted, { requestedSnapshotId: full.contextSnapshotId, rel: "facts" });
    expect(compact.text).toContain(COMPACT_FRAME_RECOVERY_LINE);
    expect(compact.text).toContain(COMPACT_FRAME_RULE_LINE);
    expect(compact.continuation.freshness).toBe("requires-current-read");
    expect(fullRetrievals).toBe(1);
    expect(targetedRetrievals).toBe(0);
    expect(tokens(compact) + tokens(memory) + tokens(facts)).toBeLessThan(tokens(fullFrame));
    expect(memory.continuation.completeness.complete).toBe(true);
    expect(facts.continuation.completeness.complete).toBe(true);
    // This test observes one initial bundle and one shared targeted bundle. Hosts may build
    // once per targeted request; backend read counts are tested separately at their boundary.
  });

  it("separates same-source content changes from changed ranking and reports absent digests unknown", () => {
    const bundle = buildContextBundle(createDemoDataset(), { ...scope, task: "Serai external agents" });
    expect(bundle.items.length).toBeGreaterThan(0);
    const before = contextContinuationSourceDigests(bundle.items);
    const reordered = contextContinuationSourceDigests([...bundle.items].reverse().map(item => ({ ...item, id: `changed-${item.id}`, score: 0 })));
    expect(reordered).toEqual(before);
    const changed = contextContinuationSourceDigests(bundle.items.map((item, index) => index === 0 ? { ...item, content: "Corrected current content" } : item));
    expect(compareContextContinuationSources(before, changed).changed.length).toBeGreaterThan(0);
    expect(compareContextContinuationSources(undefined, changed).comparison).toBe("unknown");
  });
});
