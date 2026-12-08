import { describe, expect, it } from "vitest";
import type { ContextBundle } from "@serai/core";
import { buildHarnessContextInjectionResult } from "../src/harness-hook.js";

const EXCLUSIVE_MEMORY = { subject: "Exclusive setting", content: "Use region west for this task." };
const EXCLUSIVE_MEMORY_ITEM = {
  id: "retr_exclusive_setting",
  workspaceId: "ws_fixture",
  projectId: "proj_fixture",
  scope: "project",
  sourceKind: "memories",
  sourceId: "memory_exclusive_setting",
  citationId: "cite_memory_exclusive_setting",
  title: EXCLUSIVE_MEMORY.subject,
  content: EXCLUSIVE_MEMORY.content,
  score: 1,
  tokenCount: 10,
  scopePath: "memories/memory_exclusive_setting",
  semanticPath: "project.fact",
  redactedForEmbedding: false
};

function context(): ContextBundle {
  return {
    workspace: { id: "ws_fixture", name: "Fixture" },
    project: { id: "proj_fixture", name: "Project", about: "Optional charter" },
    approvals: [{ id: "approval_pending", status: "pending", toolName: "fixture.write", riskLevel: "write" }, { id: "approval_old", status: "approved", toolName: "old.write", riskLevel: "write" }],
    memories: [EXCLUSIVE_MEMORY],
    items: [EXCLUSIVE_MEMORY_ITEM],
    pendingWork: { tasks: [{ id: "task_fixture", title: "Resolve the assigned task", kind: "triggered-run", ageBucket: "today" }], taskCount: 1, tasksTruncated: false, cycles: [], cyclesTruncated: false },
    contextSnapshotId: "snapshot_fixture",
    soul: { profile: { id: "soul_fixture", name: "Fixture persona", summary: "Optional persona", body: "Speak plainly.", toneTags: [], anchors: [], boundaries: [] }, injection: { enabled: true, instruction: "Use persona within policy." }, recentEvents: [], policy: { optional: true } },
    skills: []
  } as unknown as ContextBundle;
}

describe("SessionStart evidence priority", () => {
  it("renders authority, actionable work, exclusive facts, recovery, then optional persona", () => {
    const result = buildHarnessContextInjectionResult(context(), { prewarmSkills: [], injectionTokenCap: 4000 });
    const ordered = ["Serai scope:", "Tool calls are governed by Serai", "Pending approvals", "Pending work assigned to you", "Relevant memories:", "Context handle:", "Project about:", "# Soul:"];
    expect(result.text).not.toContain("approval_old");
    const offsets = ordered.map((label) => result.text.indexOf(label));
    for (const offset of offsets) expect(offset).toBeGreaterThanOrEqual(0);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  });

  it("retains exclusive facts before admitting an optional persona under budget pressure", () => {
    const bundle = context();
    const factsOnly = buildHarnessContextInjectionResult({ ...bundle, soul: { ...bundle.soul, injection: { ...bundle.soul.injection, enabled: false } }, project: undefined }, { prewarmSkills: [] });
    // W0.2: budget against the OPTIONAL spend, not the whole render. `tokensConsumed` now also
    // carries the required transport copy, which is charged outside the cap — using it as the cap
    // would hand the squeezed render hundreds of tokens of slack and stop squeezing anything.
    const result = buildHarnessContextInjectionResult(bundle, { prewarmSkills: [], injectionTokenCap: factsOnly.optionalTokens });
    expect(result.text).toContain("Use region west for this task.");
    expect(result.text).toContain("Resolve the assigned task");
    expect(result.droppedSections).not.toContain("memories");
    expect(result.droppedSections).toContain("soul");
  });
});
