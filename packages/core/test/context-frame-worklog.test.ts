import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { createWorklogEntry } from "../src/worklog.js";
import type { ContextBundle, HubDataset, WorklogEntryKind } from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const NOW = "2026-07-06T12:00:00.000Z";

const bundleInput = {
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  actorId: ACTOR_ID,
  surface: "codex" as const
};

function appendWorklogEntry(
  dataset: HubDataset,
  input: {
    title: string;
    kind?: WorklogEntryKind;
    recordedAt: string;
    projectId?: string;
    global?: boolean;
  }
): void {
  const projectId = input.global ? undefined : input.projectId ?? PROJECT_ID;
  const { record } = createWorklogEntry({
    dataset,
    workspaceId: WORKSPACE_ID,
    projectId,
    actorId: ACTOR_ID,
    surface: "codex",
    kind: input.kind ?? "milestone",
    title: input.title,
    summary: `${input.title} summary for later agents.`,
    recordedAt: input.recordedAt,
    now: input.recordedAt
  });
  dataset.worklogEntries.push(record);
}

describe("worklog boot digest — bundle and context frame", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a 5-line project plus workspace-global digest when entries exist", () => {
    const dataset = createDemoDataset();
    appendWorklogEntry(dataset, { title: "Global direction", kind: "direction", recordedAt: "2026-07-06T10:00:00.000Z", global: true });
    appendWorklogEntry(dataset, { title: "Project milestone", recordedAt: "2026-07-06T11:00:00.000Z" });
    appendWorklogEntry(dataset, { title: "Other project ignored", recordedAt: "2026-07-06T11:30:00.000Z", projectId: "proj_other" });

    const bundle = buildContextBundle(dataset, bundleInput);

    expect(bundle.worklogDigest).toEqual([
      "[milestone] 1h ago · Project milestone (codex)",
      "[direction] 2h ago · Global direction (codex)"
    ]);
  });

  it("keeps the bundle digest empty and omits the frame block when no entries exist", () => {
    const bundle = buildContextBundle(createDemoDataset(), bundleInput);
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "boot" });

    expect(bundle.worklogDigest).toEqual([]);
    expect(frame.worklogDigest).toBeUndefined();
  });

  it("guards pre-worklog fixture bundles that carry no worklogDigest property", () => {
    const legacyBundle = { ...buildContextBundle(createDemoDataset(), bundleInput) } as Partial<ContextBundle> as ContextBundle;
    delete (legacyBundle as Partial<ContextBundle>).worklogDigest;

    expect(() => buildContextFrameFromBundle(legacyBundle, { framePurpose: "boot" })).not.toThrow();
    expect(buildContextFrameFromBundle(legacyBundle, { framePurpose: "boot" }).worklogDigest).toBeUndefined();
  });

  it("surfaces worklogDigest on boot and reanchor frames, then drops it after hints but before operational blocks under a hostile budget", () => {
    const dataset = createDemoDataset();
    appendWorklogEntry(dataset, { title: "Keep verifier lanes anchored", kind: "decision", recordedAt: "2026-07-06T11:45:00.000Z" });
    const bundle = buildContextBundle(dataset, { ...bundleInput, framePurpose: "boot" });

    const boot = buildContextFrameFromBundle(bundle, { framePurpose: "boot", maxFrameTokens: 999_999 });
    const reanchor = buildContextFrameFromBundle(bundle, { framePurpose: "reanchor", maxFrameTokens: 999_999 });
    const delegate = buildContextFrameFromBundle(bundle, { framePurpose: "delegate", maxFrameTokens: 999_999 });
    const starved = buildContextFrameFromBundle(bundle, { framePurpose: "boot", maxFrameTokens: 1 });

    expect(boot.worklogDigest).toEqual(["[decision] 15m ago · Keep verifier lanes anchored (codex)"]);
    expect(reanchor.worklogDigest).toEqual(boot.worklogDigest);
    expect(delegate.worklogDigest).toBeUndefined();
    expect(starved.worklogDigest).toBeUndefined();
    const trimmedBlocks = starved.diagnostics.trimmed?.spineBlocks ?? [];
    expect(trimmedBlocks).toContain("worklogDigest");
    // Drop order contract: hints go before the digest; the digest goes before the
    // operational trio (handoffs, runs, pending work). Only present blocks are recorded.
    const worklogIndex = trimmedBlocks.indexOf("worklogDigest");
    for (const hintBlock of ["skillHints", "toolHints"] as const) {
      const hintIndex = trimmedBlocks.indexOf(hintBlock);
      if (hintIndex !== -1) expect(hintIndex).toBeLessThan(worklogIndex);
    }
    for (const operationalBlock of ["openHandoffsSummary", "activeRunsSummary", "pendingWork"] as const) {
      const operationalIndex = trimmedBlocks.indexOf(operationalBlock);
      if (operationalIndex !== -1) expect(operationalIndex).toBeGreaterThan(worklogIndex);
    }
  });
});
