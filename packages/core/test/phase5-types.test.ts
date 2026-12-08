import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import type {
  ActiveRunsSummaryEntry,
  ExecutorBackendStatusMap,
  LoadableSource,
  MemoryRecord,
  OpenHandoffSummaryEntry,
  ToolExecutorBackend,
  ToolInspectionResult
} from "../src/types.js";

// P5 Group 1 — additive type/enum foundations. These pin the additive contract: existing
// fixtures predate the new optional fields and stay valid, and the new shapes carry the
// resume/manifest/supersession data the later groups consume. Behavioural tests live in the
// groups that wire these fields (G3-G12).
describe("Phase 5 type foundations (P5.R4/R5/R6/R7/R10b)", () => {
  it("MemoryRecord.supersedes is optional — demo fixtures predate it and stay valid", () => {
    const dataset = createDemoDataset();
    expect(dataset.memories.length).toBeGreaterThan(0);
    for (const memory of dataset.memories) {
      expect(memory.supersedes).toBeUndefined();
    }
  });

  it("a MemoryRecord can carry a supersedes chain linking the records it retired", () => {
    const dataset = createDemoDataset();
    const base = dataset.memories[0]!;
    const superseding: MemoryRecord = { ...base, id: "mem_new", supersedes: [base.id] };
    expect(superseding.supersedes).toEqual([base.id]);
  });

  it("ActiveRunsSummaryEntry + OpenHandoffSummaryEntry carry the one-call-resume fields", () => {
    const run: ActiveRunsSummaryEntry = {
      runId: "run_1",
      title: "ship phase 5",
      status: "waiting_approval",
      lastSequence: 4,
      latestEventTitle: "ApprovalRequired",
      staleContractHash: false,
      staleStateHash: true
    };
    const handoff: OpenHandoffSummaryEntry = {
      handoffId: "ho_1",
      task: "review the migration",
      sourceActorId: "agent_codex",
      createdAt: "2026-05-30T00:00:00.000Z"
    };
    expect(run.status).toBe("waiting_approval");
    expect(run.staleStateHash).toBe(true);
    expect(handoff.task).toBe("review the migration");
  });

  it("ExecutorBackendStatusMap covers every declared backend exactly once", () => {
    const backends: ToolExecutorBackend[] = [
      "direct",
      "local-mcp",
      "host-command",
      "composio",
      "cloudflare-sandbox",
      "daytona",
      "modal",
      "vercel"
    ];
    const map: ExecutorBackendStatusMap = {
      "direct": { status: "live" },
      "local-mcp": { status: "flagged_off", featureFlag: "SERAI_LOCAL_MCP_ENABLED" },
      "host-command": { status: "flagged_off" },
      "composio": { status: "live" },
      "cloudflare-sandbox": { status: "not_implemented" },
      "daytona": { status: "not_implemented" },
      "modal": { status: "not_implemented" },
      "vercel": { status: "not_implemented" }
    };
    expect(Object.keys(map).sort()).toEqual([...backends].sort());
    expect(map["composio"].status).toBe("live");
  });

  it("ToolInspectionResult accepts an optional STATIC remediation hint", () => {
    const result: ToolInspectionResult = {
      id: "tir_1",
      inspector: "destructive_shell",
      severity: "high",
      confidence: 0.9,
      reason: "force push detected",
      redactedEvidence: [],
      signal: "needs_approval",
      remediationHint: "Use --force-with-lease instead of --force",
      createdAt: "2026-05-30T00:00:00.000Z"
    };
    expect(result.remediationHint).toMatch(/force-with-lease/);
  });

  it("LoadableSource.content is optional — list entries stay lean, selected expands", () => {
    const lean: LoadableSource = {
      id: "src_1",
      kind: "compaction-artifact",
      title: "run summary",
      ref: "artifact:abc",
      summary: { kind: "run-summary" }
    };
    expect(lean.content).toBeUndefined();
    const expanded: LoadableSource = { ...lean, content: { briefing: "full curated safeContent" } };
    expect(expanded.content).toEqual({ briefing: "full curated safeContent" });
  });
});
