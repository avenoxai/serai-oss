import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCoachSuggestions,
  coachNudgeLine,
  coachSignalClassFromSuggestionKey,
  coachSuggestionKey,
  topCoachSuggestion
} from "../src/coach.js";
import {
  createCoachSuppression,
  isCoachSuppressionActive,
  listCoachSuppressionsForScope,
  suppressedSuggestionKeys
} from "../src/coach-suppression.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildContextBundle, buildContextFrame, selectSkillHints } from "../src/context.js";
import { createHarnessProfile, evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createRuntimeStore, setDatasetHydrationDiagnostics } from "../src/store.js";
import type { CapabilityMomentKind } from "../src/capability-cards/moments.js";
import type { AgentHarnessProfile, HookEventRecord, HubDataset, SkillCandidate, SkillForgeCluster, ToolCallReceipt } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex"; // owner-derived write access
const VIEWER = "agent_readonly"; // viewer — no write access
const SESSION = "session_coach_v2";
const NOW = "2026-06-07T10:00:00.000Z";

function makeCluster(overrides: Partial<SkillForgeCluster> = {}): SkillForgeCluster {
  return {
    id: "cluster_test_1",
    workspaceId: WS,
    scope: "project",
    projectId: PROJECT,
    workflowFingerprint: "deploy-and-verify",
    observationIds: ["obs_1", "obs_2", "obs_3", "obs_4"],
    observationCount: 4,
    sessionCount: 2,
    actorIds: [ACTOR],
    signalKinds: [],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.85,
    createdAt: NOW,
    updatedAt: NOW,
    // A new-skill cluster needs a usable proposal name to surface a forge card (FORGE-NOISE-0925 F2).
    metadata: { candidateSlug: "deploy-and-verify" },
    ...overrides
  };
}

function makeReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id: `rcpt_${Math.abs(hashId(overrides.toolName ?? "x") + (overrides.id ? hashId(overrides.id) : 0))}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    toolName: "hub_invoke_tool",
    riskLevel: "destructive",
    inputHash: "deadbeef",
    status: "executed",
    startedAt: NOW,
    ...overrides
  };
}

function hashId(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return hash;
}

/** Assert exactly one suggestion and return it (narrows away `undefined`). */
function only<T>(items: T[]): T {
  expect(items).toHaveLength(1);
  return items[0] as T;
}

/** Assert at least one item and return the first (narrows away `undefined`). */
function firstOf<T>(items: T[]): T {
  expect(items.length).toBeGreaterThan(0);
  return items[0] as T;
}

/** A dataset with the three coach-relevant collections cleared for controlled tests. */
function blankCoachDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skillForgeClusters = [];
  dataset.checkpoints = [];
  dataset.receipts = [];
  dataset.coachSuppressions = [];
  dataset.worklogEntries = [];
  dataset.workflowTasks = [];
  dataset.runs = [];
  dataset.handoffs = [];
  return dataset;
}

function matchingSkill(dataset: HubDataset, overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  const base = dataset.skills[0]!;
  return {
    ...base,
    id: overrides.id ?? "skill_release_verify",
    name: overrides.name ?? "release verify",
    description: "Use for release verification.",
    triggerReason: "release verification deploy",
    draftManifest: { triggers: ["release verification deploy"] },
    ...overrides
  };
}

function skillHintBundle(dataset: HubDataset) {
  return buildContextBundle(dataset, {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    task: "release verification deploy",
    sessionIntent: "release verification deploy",
    collectionLimits: { skills: 50 }
  });
}

function tier2Suggestions(dataset: HubDataset) {
  return buildCoachSuggestions({
    dataset,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    seatId: ACTOR,
    sessionId: SESSION,
    now: NOW,
    options: { maxSuggestions: 10 }
  });
}

function tier2Moment(dataset: HubDataset, momentKind: CapabilityMomentKind) {
  return tier2Suggestions(dataset).find((suggestion) => suggestion.suggestionKey.endsWith(`:${momentKind}`));
}

function sessionReceipt(index: number, overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return makeReceipt({
    id: `session_receipt_${index}`,
    actorId: ACTOR,
    sessionId: SESSION,
    toolName: `hub_session_tool_${index}`,
    riskLevel: "read",
    inputHash: `session_${index}`,
    ...overrides
  });
}

/** A PostToolUse hook event carrying the `metadata.bypass.bypassKind` marker the coach rolls up. */
function bypassEvent(
  toolName: string,
  bypassKind = "egress-bash",
  overrides: Partial<HookEventRecord> = {}
): HookEventRecord {
  return {
    id: `hook_bypass_${toolName}_${bypassKind}`,
    workspaceId: WS,
    scope: "project",
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    sessionId: SESSION,
    eventName: "PostToolUse",
    toolName,
    decision: "allow",
    reason: "Direct ungoverned call observed.",
    createdAt: NOW,
    metadata: { bypass: { bypassKind, toolName } },
    ...overrides
  };
}

/** A run in scope, linked to `sessionId` — the join that marks a session as a fleet lane. */
function laneRun(id: string, sessionId: string): HubDataset["runs"][number] {
  return {
    id,
    workspaceId: WS,
    scope: "project",
    projectId: PROJECT,
    sessionId,
    actorId: "agent_orchestrator",
    surface: "codex",
    status: "running",
    safeSummary: {},
    lastSequence: 0,
    startedAt: NOW,
    updatedAt: NOW
  };
}

/** An active delegation task assigned to ACTOR and carrying valid `fleet-lane.v1` metadata. */
function fleetLaneTask(id: string, runId: string, laneRole: string): HubDataset["workflowTasks"][number] {
  return {
    id,
    workspaceId: WS,
    scope: "project",
    projectId: PROJECT,
    kind: "delegation",
    status: "running",
    title: `${laneRole} lane`,
    runId,
    actorId: "agent_orchestrator",
    assignedActorId: ACTOR,
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: NOW,
    updatedAt: NOW,
    metadata: {
      fleet: {
        schemaVersion: "fleet-lane.v1",
        laneRole,
        category: "standard",
        providerAdapter: "codex/gpt-6-astra/high",
        readOnly: laneRole !== "executor",
        completionContract: {
          schemaVersion: "fleet-completion.v1",
          requiredResultFields: ["summary"],
          description: "Lane completion."
        }
      }
    }
  };
}

describe("coachSuggestionKey helpers", () => {
  it("parses all known signal classes from suggestion keys", () => {
    expect(coachSignalClassFromSuggestionKey("coach:skill-match:abc")).toBe("skill-match");
    expect(coachSignalClassFromSuggestionKey("coach:checkpoint-unused:proj")).toBe("checkpoint-unused");
    expect(coachSignalClassFromSuggestionKey("coach:skill-forge-cluster:wf")).toBe("skill-forge-cluster");
    expect(coachSignalClassFromSuggestionKey("coach:capability-unused:checkpoints-versions:proj")).toBe("capability-unused");
    expect(coachSignalClassFromSuggestionKey("coach:capability-moment:checkpoints-versions:destructive-no-checkpoint")).toBe("capability-moment");
    expect(coachSignalClassFromSuggestionKey("coach:unknown:x")).toBe("skill-forge-cluster");
  });
});

describe("buildCoachSuggestions — Tier 2 receipt-pattern moments", () => {
  it("emits retry-loop with a stable funnel key and scratchpad card anchor at three failures", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 3 }, (_unused, index) =>
      sessionReceipt(index, { toolName: "hub_broken_tool", status: "failed" })
    );

    expect(tier2Moment(dataset, "retry-loop")).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "scratchpad:retry-loop"),
      signalClass: "capability-moment",
      title: "Scratchpad",
      howTo: { tool: "hub_scratchpad_write" },
      evidence: { metrics: { failedOrBlockedReceipts: 3 } }
    });
  });
  it("suppresses receipt-history confidence claims when retention is truncated", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 3 }, (_unused, index) =>
      sessionReceipt(index, { toolName: "hub_broken_tool", status: "failed" })
    );
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: NOW,
      degraded: false,
      tables: [{
        table: "tool_call_receipts",
        collection: "receipts",
        status: "windowed",
        returned: dataset.receipts.length,
        window: dataset.receipts.length
      }]
    });

    expect(tier2Moment(dataset, "retry-loop")).toBeUndefined();
  });

  it("does not emit retry-loop at the threshold minus one", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 2 }, (_unused, index) =>
      sessionReceipt(index, { toolName: "hub_broken_tool", status: "blocked" })
    );

    expect(tier2Moment(dataset, "retry-loop")).toBeUndefined();
  });

  it("emits unlogged-session at eight write-risk receipts", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 8 }, (_unused, index) =>
      sessionReceipt(index, { riskLevel: "write" })
    );

    expect(tier2Moment(dataset, "unlogged-session")).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "worklog:unlogged-session"),
      title: "Worklog",
      evidence: { metrics: { writeRiskReceipts: 8 } }
    });
  });

  it("does not ask an assigned fleet delegate lane to create a worklog", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 8 }, (_unused, index) =>
      sessionReceipt(index, { riskLevel: "write" })
    );
    dataset.runs = [{
      id: "run_delegate_lane",
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      sessionId: SESSION,
      actorId: "agent_orchestrator",
      surface: "codex",
      status: "running",
      safeSummary: {},
      lastSequence: 0,
      startedAt: NOW,
      updatedAt: NOW
    }];
    dataset.workflowTasks = [{
      id: "task_delegate_lane",
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      kind: "delegation",
      status: "running",
      title: "Implement the assigned lane",
      runId: "run_delegate_lane",
      actorId: "agent_orchestrator",
      assignedActorId: ACTOR,
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: NOW,
      updatedAt: NOW,
      metadata: {
        fleet: {
          schemaVersion: "fleet-lane.v1",
          laneRole: "executor",
          category: "standard",
          providerAdapter: "codex/gpt-5.6-sol/xhigh",
          readOnly: false,
          completionContract: {
            schemaVersion: "fleet-completion.v1",
            requiredResultFields: ["summary"],
            description: "Executor lane completion."
          }
        }
      }
    }];

    expect(tier2Moment(dataset, "unlogged-session")).toBeUndefined();
  });

  /**
   * Both Worklog paths — the Tier-2 `unlogged-session` moment and the `capability-unused` card —
   * evaluated the way the harness calls Coach: seatId only, no sessionId.
   */
  function worklogSignalClasses(dataset: HubDataset, overrides: { laneRole?: string; sessionId?: string } = {}): string[] {
    return buildCoachSuggestions({
      dataset, workspaceId: WS, projectId: PROJECT, seatId: ACTOR, now: NOW,
      promptTokens: ["status"], domainUsage: new Map(),
      options: { minReceiptsForCheckpointNudge: 1, maxSuggestions: 20 },
      ...overrides
    })
      .filter((suggestion) => suggestion.title === "Worklog")
      .map((suggestion) => suggestion.signalClass)
      .sort();
  }

  function eightWriteReceipts(): ToolCallReceipt[] {
    return Array.from({ length: 8 }, (_unused, index) => sessionReceipt(index, { riskLevel: "write" }));
  }

  it("offers Worklog on both paths in an ordinary session (control)", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = eightWriteReceipts();

    expect(worklogSignalClasses(dataset)).toEqual(["capability-moment", "capability-unused"]);
  });

  it.each(["executor", "code-reviewer", "gate-reviewer", "qa", "planner"])(
    "keeps Worklog off both paths when the host signals a %s lane with no session-linked run",
    (laneRole) => {
      const dataset = blankCoachDataset();
      dataset.receipts = eightWriteReceipts();

      expect(worklogSignalClasses(dataset, { laneRole })).toEqual([]);
    }
  );

  it.each(["", "   "])("treats a blank host lane role %j as no lane signal", (laneRole) => {
    const dataset = blankCoachDataset();
    dataset.receipts = eightWriteReceipts();

    expect(worklogSignalClasses(dataset, { laneRole })).toEqual(["capability-moment", "capability-unused"]);
  });

  it.each([
    ["has no linked run at all", () => [] as HubDataset["runs"]],
    ["is linked to a different session", () => [laneRun("run_other_session", "session_other_lane")]]
  ])("keeps Worklog in an ordinary session when the actor's active executor lane %s and no sessionId is passed", (_label, runs) => {
    const dataset = blankCoachDataset();
    dataset.receipts = eightWriteReceipts();
    dataset.runs = runs();
    dataset.workflowTasks = [fleetLaneTask("task_unrelated_executor", "run_other_session", "executor")];

    expect(worklogSignalClasses(dataset)).toEqual(["capability-moment", "capability-unused"]);
  });

  it.each(["executor", "code-reviewer", "gate-reviewer", "qa", "planner"])(
    "keeps Worklog off both paths in a session-linked %s lane, with or without an explicit sessionId",
    (laneRole) => {
      const dataset = blankCoachDataset();
      dataset.receipts = eightWriteReceipts();
      dataset.runs = [laneRun("run_this_session", SESSION)];
      dataset.workflowTasks = [fleetLaneTask("task_this_session", "run_this_session", laneRole)];

      expect(worklogSignalClasses(dataset)).toEqual([]);
      expect(worklogSignalClasses(dataset, { sessionId: SESSION })).toEqual([]);
    }
  );

  it("does not treat a delegation task without fleet-lane metadata as a lane", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = eightWriteReceipts();
    dataset.runs = [laneRun("run_this_session", SESSION)];
    dataset.workflowTasks = [{ ...fleetLaneTask("task_plain_delegation", "run_this_session", "executor"), metadata: {} }];

    expect(worklogSignalClasses(dataset)).toEqual(["capability-moment", "capability-unused"]);
  });

  it("still asks in an ordinary session when the actor has an unrelated active fleet lane", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 8 }, (_unused, index) =>
      sessionReceipt(index, { riskLevel: "write" })
    );
    dataset.runs = [{
      id: "run_unrelated_delegate_lane",
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      sessionId: "session_unrelated_delegate_lane",
      actorId: "agent_orchestrator",
      surface: "codex",
      status: "running",
      safeSummary: {},
      lastSequence: 0,
      startedAt: NOW,
      updatedAt: NOW
    }];
    dataset.workflowTasks = [{
      id: "task_unrelated_delegate_lane",
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      kind: "delegation",
      status: "running",
      title: "Implement an unrelated lane",
      runId: "run_unrelated_delegate_lane",
      actorId: "agent_orchestrator",
      assignedActorId: ACTOR,
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: NOW,
      updatedAt: NOW,
      metadata: {
        fleet: {
          schemaVersion: "fleet-lane.v1",
          laneRole: "executor",
          category: "standard",
          providerAdapter: "codex/gpt-5.6-sol/xhigh",
          readOnly: false,
          completionContract: {
            schemaVersion: "fleet-completion.v1",
            requiredResultFields: ["summary"],
            description: "Executor lane completion."
          }
        }
      }
    }];

    expect(tier2Moment(dataset, "unlogged-session")).toMatchObject({
      title: "Worklog",
      evidence: { metrics: { writeRiskReceipts: 8 } }
    });
  });

  it("does not emit unlogged-session at the threshold minus one", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 7 }, (_unused, index) =>
      sessionReceipt(index, { riskLevel: "destructive" })
    );

    expect(tier2Moment(dataset, "unlogged-session")).toBeUndefined();
  });

  it("emits concurrent-agents after three foreign-actor receipt rows without a war-room read", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      sessionReceipt(0),
      ...Array.from({ length: 3 }, (_unused, index) =>
        sessionReceipt(index + 1, { actorId: `agent_foreign_${index}`, sessionId: `foreign_session_${index}` })
      )
    ];

    expect(tier2Moment(dataset, "concurrent-agents")).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "war-room:concurrent-agents"),
      title: "War room",
      evidence: { metrics: { foreignActorRows: 3 } }
    });
  });

  it("does not emit concurrent-agents at the threshold minus one", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      sessionReceipt(0),
      ...Array.from({ length: 2 }, (_unused, index) =>
        sessionReceipt(index + 1, { actorId: `agent_foreign_${index}`, sessionId: `foreign_session_${index}` })
      )
    ];

    expect(tier2Moment(dataset, "concurrent-agents")).toBeUndefined();
  });

  it("emits retro-question after two git-history Bash inspection receipts", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 2 }, (_unused, index) =>
      sessionReceipt(index, { toolName: "Bash", metadata: { inspectionGitHistory: true } })
    );

    expect(tier2Moment(dataset, "retro-question")).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "receipts-audit:retro-question"),
      title: "Receipts and run audit",
      evidence: { metrics: { gitHistoryInspections: 2 } }
    });
  });

  it("does not emit retro-question at the threshold minus one", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [sessionReceipt(0, { toolName: "Bash", metadata: { inspectionGitHistory: true } })];

    expect(tier2Moment(dataset, "retro-question")).toBeUndefined();
  });

  // G120 — the PRODUCER side. The two tests above hand-write `inspectionGitHistory`, so they
  // stayed green while nothing in the tree ever wrote it and the moment was dead in production.
  // A benign `git log` trips no inspector, so the PostToolUse receipt is the only place the
  // signal can be born; these tests run the real hook and assert on what it actually produced.
  function gitHistoryPostToolReceipt(dataset: HubDataset, command: string): ToolCallReceipt {
    const evaluation = evaluateHookEvent(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: SESSION,
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command },
      toolOutput: { stdout: "ok" }
    });
    if (!evaluation.receipt) throw new Error(`PostToolUse produced no receipt for: ${command}`);
    return evaluation.receipt;
  }

  it("stamps inspectionGitHistory on a real Bash git-log PostToolUse receipt", () => {
    const receipt = gitHistoryPostToolReceipt(blankCoachDataset(), "git log --oneline -20");

    expect(receipt.toolName).toBe("Bash");
    expect(receipt.metadata?.inspectionGitHistory).toBe(true);
  });

  it.each(["git status --short", "pnpm test", "git diff"])(
    "leaves a non-history Bash receipt unstamped (%s)",
    (command) => {
      expect(gitHistoryPostToolReceipt(blankCoachDataset(), command).metadata?.inspectionGitHistory)
        .toBeUndefined();
    }
  );

  it("emits retro-question from receipts the PostToolUse hook actually produced", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      gitHistoryPostToolReceipt(dataset, "git log --oneline -20"),
      gitHistoryPostToolReceipt(dataset, "git blame packages/core/src/coach.ts")
    ];

    expect(tier2Moment(dataset, "retro-question")).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "receipts-audit:retro-question"),
      evidence: { metrics: { gitHistoryInspections: 2 } }
    });
  });

  it("does not emit retro-question from non-history Bash receipts", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      gitHistoryPostToolReceipt(dataset, "git status --short"),
      gitHistoryPostToolReceipt(dataset, "pnpm build")
    ];

    expect(tier2Moment(dataset, "retro-question")).toBeUndefined();
  });

  it("emits unfinished-handoff for one non-terminal delegated task assigned to the actor", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [sessionReceipt(0)];
    dataset.workflowTasks.push({
      id: "task_unfinished",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      kind: "delegation",
      status: "running",
      title: "Unfinished delegated work",
      actorId: "agent_orchestrator",
      assignedActorId: ACTOR,
      assignedSurface: "codex",
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: NOW,
      updatedAt: NOW
    });

    expect(tier2Moment(dataset, "unfinished-handoff")).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "handoffs:unfinished-handoff"),
      title: "Handoffs and sharing",
      evidence: { metrics: { unfinishedDelegatedTasks: 1 } }
    });
  });

  it("does not emit unfinished-handoff at the threshold minus one", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [sessionReceipt(0)];

    expect(tier2Moment(dataset, "unfinished-handoff")).toBeUndefined();
  });
});

describe("buildCoachSuggestions — direct-bypass-observed moment (governed-routing rollup)", () => {
  const BYPASS_KEY = coachSuggestionKey("capability-moment", "governed-routing:direct-bypass-observed");

  it("rolls repeated bypasses up into the governed-routing card at three distinct tools", () => {
    const dataset = blankCoachDataset();
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash"),
      bypassEvent("rm", "destructive-bash"),
      bypassEvent("mcp__github__push", "external-mcp")
    ];

    expect(tier2Moment(dataset, "direct-bypass-observed")).toMatchObject({
      suggestionKey: BYPASS_KEY,
      signalClass: "capability-moment",
      action: "adopt-capability",
      title: "Governed tool routing",
      howTo: { tool: "hub_invoke_tool" },
      evidence: { metrics: { distinctBypassTools: 3, distinctBypassKinds: 3, bypassEvents: 3 } }
    });
  });

  it("does not fire at two distinct tools even with many raw events (distinct-count threshold)", () => {
    const dataset = blankCoachDataset();
    // Five raw bypass events, but only TWO distinct tools — below the distinct-tool threshold.
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash", { id: "h1" }),
      bypassEvent("curl", "egress-bash", { id: "h2" }),
      bypassEvent("curl", "egress-bash", { id: "h3" }),
      bypassEvent("rm", "destructive-bash", { id: "h4" }),
      bypassEvent("rm", "destructive-bash", { id: "h5" })
    ];

    expect(tier2Moment(dataset, "direct-bypass-observed")).toBeUndefined();
  });

  it("counts DISTINCT tools/kinds in the copy while raw events pile up", () => {
    const dataset = blankCoachDataset();
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash", { id: "h1" }),
      bypassEvent("curl", "egress-bash", { id: "h2" }),
      bypassEvent("wget", "egress-bash", { id: "h3" }),
      bypassEvent("rm", "destructive-bash", { id: "h4" }),
      bypassEvent("mcp__slack__post", "external-mcp", { id: "h5" }),
      bypassEvent("mcp__slack__post", "external-mcp", { id: "h6" })
    ];

    const moment = tier2Moment(dataset, "direct-bypass-observed");
    // 4 distinct tools, 3 distinct kinds, 6 raw events — the metrics report distinct-count.
    expect(moment?.evidence.metrics).toMatchObject({
      distinctBypassTools: 4,
      distinctBypassKinds: 3,
      bypassEvents: 6
    });
    // matchStrength is the distinct-tool count, so confidence saturates at the 0.95 cap.
    expect(moment?.confidence).toBe(0.95);
  });

  it("ignores non-bypass events, other actors, and PreToolUse observations", () => {
    const dataset = blankCoachDataset();
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash", { id: "ok1" }),
      bypassEvent("rm", "destructive-bash", { id: "ok2" }),
      // Foreign actor — not the closing agent.
      bypassEvent("wget", "egress-bash", { id: "foreign", actorId: "agent_other" }),
      // PreToolUse — a pre-call decision, not a post-hoc bypass observation.
      bypassEvent("mcp__x__y", "external-mcp", { id: "pre", eventName: "PreToolUse" }),
      // Invalid bypass kind — must not count toward the distinct-tool tally.
      {
        ...bypassEvent("psql", "egress-bash", { id: "bad" }),
        metadata: { bypass: { bypassKind: "not-a-real-kind", toolName: "psql" } }
      }
    ];

    // Only two valid in-actor PostToolUse bypass tools remain — below the threshold.
    expect(tier2Moment(dataset, "direct-bypass-observed")).toBeUndefined();
  });

  it("surfaces exactly one rollup card when per-call bypass lines already fired (bypassNudgeShown)", () => {
    const dataset = blankCoachDataset();
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash", {
        id: "h1",
        metadata: { bypass: { bypassKind: "egress-bash", toolName: "curl" }, bypassNudgeShown: true }
      }),
      bypassEvent("rm", "destructive-bash", {
        id: "h2",
        metadata: { bypass: { bypassKind: "destructive-bash", toolName: "rm" }, bypassNudgeShown: true }
      }),
      bypassEvent("mcp__github__push", "external-mcp", {
        id: "h3",
        metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__push" }, bypassNudgeShown: true }
      })
    ];

    const rollups = tier2Suggestions(dataset).filter((suggestion) => suggestion.suggestionKey === BYPASS_KEY);
    // AT MOST one closeout card — the per-call nudges neither multiply nor suppress the rollup.
    expect(rollups).toHaveLength(1);
    expect(rollups[0]?.evidence.metrics).toMatchObject({ distinctBypassTools: 3 });
  });

  it("respects a coach_suppressions dismissal for the rollup key", () => {
    const dataset = blankCoachDataset();
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash"),
      bypassEvent("rm", "destructive-bash"),
      bypassEvent("mcp__github__push", "external-mcp")
    ];
    expect(tier2Moment(dataset, "direct-bypass-observed")).toBeDefined();

    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      seatId: ACTOR,
      suggestionKey: BYPASS_KEY,
      signalClass: "capability-moment",
      now: NOW
    });
    dataset.coachSuppressions.push(record);

    expect(tier2Moment(dataset, "direct-bypass-observed")).toBeUndefined();
  });
});


describe("buildCoachSuggestions — skill-forge-cluster signal", () => {
  it("surfaces a forge-skill suggestion for an in-scope high-confidence cluster", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    const suggestion = only(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW }));
    expect(suggestion.verdict).toBeNull();
    expect(suggestion.signalClass).toBe("skill-forge-cluster");
    expect(suggestion.action).toBe("forge-skill");
    expect(suggestion.suggestionKey).toBe(coachSuggestionKey("skill-forge-cluster", "deploy-and-verify"));
    expect(suggestion.howTo.tool).toBe("hub_propose_skill");
    // EV = confidence(0.85) * observationCount(4) * 20s - 12s = 56
    expect(suggestion.expectedValue).toBeCloseTo(56, 5);
  });

  it("labels a cross-actor cluster as a shared skill", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [
      makeCluster({ recommendedAction: "create-cross-actor-skill", actorIds: [ACTOR, "agent_claude_code"] })
    ];
    const suggestion = firstOf(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW }));
    expect(suggestion.title).toMatch(/shared skill/i);
    expect(suggestion.evidence.actorIds).toHaveLength(2);
  });


  it("describes zero-session cluster evidence without claiming 0 sessions", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster({ sessionCount: 0 })];
    const suggestion = only(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW }));
    expect(suggestion.reason).toContain("in the receipt evidence");
    expect(suggestion.reason).not.toContain("0 sessions");
  });
  it("drops clusters below the confidence floor", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster({ confidence: 0.6 })];
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);
  });

  // Review F2 (FORGE-NOISE-0925): persisted clusters outside the aggregation window are never
  // re-labelled, and 505 live `create-umbrella-skill` clusters still carry hook-summary names. A
  // card for one tells the agent to forge a skill Skill Forge would now refuse to name.
  it.each([
    ["the live posttooluse-tool-bash cluster", makeCluster({ observationCount: 282, sessionCount: 45, confidence: 0.98, metadata: { candidateSlug: "posttooluse-tool-bash" } })],
    ["a cross-actor cluster named stop", makeCluster({ recommendedAction: "create-cross-actor-skill", actorIds: [ACTOR, "agent_claude_code"], confidence: 0.98, observationCount: 168, metadata: { candidateSlug: "stop" } })],
    ["the legacy template name", makeCluster({ observationCount: 24, sessionCount: 24, metadata: { candidateSlug: "session-stopped-for-untitled-task" } })],
    ["a noise candidateName over a clean slug", makeCluster({ metadata: { candidateName: "PostToolUse · tool Bash", candidateSlug: "deploy-and-verify" } })],
    ["a nameless new-skill cluster", makeCluster({ metadata: undefined })]
  ])("drops a new-skill cluster with no usable proposal name: %s", (_label, cluster) => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [cluster];
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);
  });

  it("still surfaces an update-existing-skill cluster, which targets a real skill rather than proposing a name", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster({ recommendedAction: "update-existing-skill", recommendedSkillId: "skill_real", metadata: { candidateSlug: "posttooluse-tool-bash" } })];
    expect(only(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).action).toBe("forge-skill");
  });

  it("drops record-no-skill clusters", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster({ recommendedAction: "record-no-skill" })];
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);
  });

  it("applies the expected-value gate (low-utility cluster stays silent)", () => {
    const dataset = blankCoachDataset();
    // confidence 0.7, observationCount 1 -> EV = 0.7*20 - 12 = 2 < 15 show threshold
    dataset.skillForgeClusters = [makeCluster({ confidence: 0.7, observationCount: 1, observationIds: ["obs_1"] })];
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);
  });

  it("excludes out-of-scope clusters", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster({ projectId: "proj_other" })];
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);
  });
});

describe("buildCoachSuggestions — checkpoint-unused signal", () => {
  it("nudges when destructive work ran with no checkpoint in scope", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      makeReceipt({ id: "r1" }),
      makeReceipt({ id: "r2" }),
      makeReceipt({ id: "r3" }),
      makeReceipt({ id: "r4", riskLevel: "write" }),
      makeReceipt({ id: "r5", riskLevel: "write" })
    ];
    const suggestion = firstOf(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW }));
    expect(suggestion.signalClass).toBe("checkpoint-unused");
    expect(suggestion.action).toBe("create-checkpoint");
    expect(suggestion.howTo.tool).toBe("hub_create_checkpoint");
    expect(suggestion.evidence.metrics?.destructiveReceipts).toBe(3);
  });


  it("only mirrors the checkpoint Coach nudge into context hydration for real destructive risk", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 5 }, (_unused, index) => makeReceipt({ id: `read_${index}`, riskLevel: "read" }));
    const frame = buildContextFrame(dataset, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    expect((frame.hydrationHints ?? []).filter((hint) => hint.startsWith("Coach:"))).toEqual([]);
  });

  it("honors checkpoint Coach suppression and the profile kill switch in context hydration", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      makeReceipt({ id: "r1" }),
      makeReceipt({ id: "r2" }),
      makeReceipt({ id: "r3", riskLevel: "write" }),
      makeReceipt({ id: "r4", riskLevel: "write" }),
      makeReceipt({ id: "r5", riskLevel: "write" })
    ];
    const activeFrame = buildContextFrame(dataset, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    expect((activeFrame.hydrationHints ?? []).some((hint) => hint.startsWith("Coach:"))).toBe(true);

    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      seatId: ACTOR,
      suggestionKey: coachSuggestionKey("checkpoint-unused", PROJECT),
      signalClass: "checkpoint-unused",
      now: NOW
    });
    dataset.coachSuppressions.push(record);
    const suppressedFrame = buildContextFrame(dataset, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    expect((suppressedFrame.hydrationHints ?? []).filter((hint) => hint.startsWith("Coach:"))).toEqual([]);

    const disabledDataset = blankCoachDataset();
    disabledDataset.receipts = dataset.receipts;
    const disabledProfile = createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" });
    disabledDataset.harnessProfiles = [{
      ...disabledProfile,
      rules: { ...disabledProfile.rules, coach: { ...disabledProfile.rules.coach, enabled: false } }
    }];
    const disabledFrame = buildContextFrame(disabledDataset, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    expect((disabledFrame.hydrationHints ?? []).filter((hint) => hint.startsWith("Coach:"))).toEqual([]);
  });
  it("stays silent once a checkpoint exists in scope", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = Array.from({ length: 6 }, (_unused, index) => makeReceipt({ id: `r${index}` }));
    dataset.checkpoints = [
      {
        id: "cp_1",
        workspaceId: WS,
        scope: "project",
        projectId: PROJECT,
        name: "pre-deploy",
        status: "sealed",
        resourceKinds: [],
        versionIds: [],
        sourceReceiptIds: [],
        checkpointHash: "hash_cp_1",
        createdAt: NOW
      }
    ];
    const checkpointSuggestions = buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW }).filter(
      (suggestion) => suggestion.signalClass === "checkpoint-unused"
    );
    expect(checkpointSuggestions).toEqual([]);
  });

  it("stays silent below the receipt floor", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [makeReceipt({ id: "r1" }), makeReceipt({ id: "r2" })];
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);
  });
});

describe("buildCoachSuggestions — quarantined passive skill evidence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not synthesize a use-skill directive from a strong passive hint", () => {
    const dataset = blankCoachDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const bundle = skillHintBundle(dataset);
    const suggestions = buildCoachSuggestions({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW,
      skillHints: selectSkillHints(bundle),
      intentTokens: bundle.intent.tokens
    });
    expect(suggestions).toEqual([]);
  });

  it("stays silent when a legacy skill-match suppression exists", () => {
    const store = createRuntimeStore(createDemoDataset());
    const dataset = store.snapshot();
    dataset.skillForgeClusters = [];
    dataset.checkpoints = [];
    dataset.receipts = [];
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const bundle = skillHintBundle(dataset);
    const hints = selectSkillHints(bundle);
    store.createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: coachSuggestionKey("skill-match", "legacy-passive-hint"),
      signalClass: "skill-match",
      now: NOW
    });
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW, skillHints: hints, intentTokens: bundle.intent.tokens })).toEqual([]);
  });

  it("records acceptance when a previously hinted skill is later loaded", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const store = createRuntimeStore(dataset);
    const prompt = evaluateHookEvent(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_skill_hint_accept",
      task: "release verification deploy",
      sessionIntent: "release verification deploy",
      eventName: "UserPromptSubmit"
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: prompt,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_skill_hint_accept"
    });

    const accepted = evaluateHookEvent(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_skill_hint_accept",
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      loadedSkillNames: ["release verify"]
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: accepted,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_skill_hint_accept",
      toolName: "hub.get_context"
    });

    const snapshot = store.snapshot();
    expect(snapshot.skillUsage.find((record) => record.skillId === "skill_release_verify")?.useCount).toBe(1);
    expect(snapshot.coachSuppressions.find((record) => record.signalClass === "skill-match")?.status).toBe("accepted");
  });

  it("does not turn multiple passive hints into directives under a suggestion cap", () => {
    const dataset = blankCoachDataset();
    dataset.skills = [
      matchingSkill(dataset, { id: "skill_release_one", name: "release one" }),
      matchingSkill(dataset, { id: "skill_release_two", name: "release two" })
    ];
    dataset.skillUsage = [];
    const bundle = skillHintBundle(dataset);
    const suggestions = buildCoachSuggestions({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW,
      skillHints: selectSkillHints(bundle),
      intentTokens: bundle.intent.tokens,
      options: { maxSuggestions: 1 }
    });
    expect(suggestions).toEqual([]);
  });
});

describe("buildCoachSuggestions — ranking, caps, and master switch", () => {
  it("ranks by expected value and caps at maxSuggestions", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [
      makeCluster({ id: "c_low", workflowFingerprint: "small", observationCount: 3, observationIds: ["a", "b", "c"] }),
      makeCluster({ id: "c_high", workflowFingerprint: "big", observationCount: 8, observationIds: ["a", "b", "c", "d", "e", "f", "g", "h"] })
    ];
    const ranked = buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW });
    expect(ranked.map((suggestion) => suggestion.suggestionKey)).toEqual([
      coachSuggestionKey("skill-forge-cluster", "big"),
      coachSuggestionKey("skill-forge-cluster", "small")
    ]);
    const capped = buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW, options: { maxSuggestions: 1 } });
    expect(capped).toHaveLength(1);
    expect(firstOf(capped).suggestionKey).toBe(coachSuggestionKey("skill-forge-cluster", "big"));
  });

  it("returns nothing when disabled", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW, options: { enabled: false } })).toEqual([]);
  });

  it("is deterministic for a fixed now", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    const first = buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW });
    const second = buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW });
    expect(first).toEqual(second);
  });
});

describe("topCoachSuggestion + coachNudgeLine", () => {
  it("topCoachSuggestion returns the single highest-value suggestion", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    const top = topCoachSuggestion({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW });
    expect(top?.suggestionKey).toBe(coachSuggestionKey("skill-forge-cluster", "deploy-and-verify"));
  });

  it("coachNudgeLine renders a one-line nudge with a CLI action, or undefined", () => {
    const dataset = blankCoachDataset();
    expect(coachNudgeLine({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toBeUndefined();
    dataset.skillForgeClusters = [makeCluster()];
    const line = coachNudgeLine({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW });
    expect(line).toContain("Coach:");
    expect(line).toContain("hub skill-forge-aggregate");
    expect(line).not.toContain("hub_propose_skill");
  });
});

describe("createCoachSuppression + anti-join", () => {
  it("dismissing a suggestionKey removes it from the generator output", () => {
    const store = createRuntimeStore(createDemoDataset());
    const dataset = store.snapshot();
    dataset.skillForgeClusters = [makeCluster()];
    dataset.checkpoints = [];
    dataset.receipts = [];
    const key = coachSuggestionKey("skill-forge-cluster", "deploy-and-verify");
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toHaveLength(1);

    const { record, receipt } = store.createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: key,
      signalClass: "skill-forge-cluster",
      now: NOW
    });
    expect(record.status).toBe("dismissed");
    expect(receipt.toolName).toBe("hub_coach_dismiss");
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);
  });

  it("rejects an unparseable ttlExpiresAt instead of storing a snooze that lapses at once", () => {
    const dataset = blankCoachDataset();
    expect(() => createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: "coach:snooze-bad-ttl",
      signalClass: "checkpoint-unused",
      status: "snoozed",
      ttlExpiresAt: "not-a-date",
      now: NOW
    })).toThrow(/ttlExpiresAt must be an ISO-8601 timestamp/);
  });

  it("re-dismissing the same key updates in place (idempotent, no duplicates)", () => {
    const store = createRuntimeStore(createDemoDataset());
    const dataset = store.snapshot();
    const key = coachSuggestionKey("skill-forge-cluster", "deploy-and-verify");
    const first = store.createCoachSuppression({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, suggestionKey: key, signalClass: "skill-forge-cluster", now: NOW });
    const second = store.createCoachSuppression({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, suggestionKey: key, signalClass: "skill-forge-cluster", now: "2026-06-07T12:00:00.000Z" });
    expect(second.record.id).toBe(first.record.id);
    expect(listCoachSuppressionsForScope(dataset, WS, PROJECT).filter((row) => row.suggestionKey === key)).toHaveLength(1);
  });

  it("keeps global and project dismissals for the same key as distinct suppressions", () => {
    const store = createRuntimeStore(createDemoDataset());
    const dataset = store.snapshot();
    const key = coachSuggestionKey("skill-forge-cluster", "deploy-and-verify");
    const global = store.createCoachSuppression({
      dataset,
      workspaceId: WS,
      actorId: ACTOR,
      suggestionKey: key,
      signalClass: "skill-forge-cluster",
      now: NOW
    });
    const project = store.createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: key,
      signalClass: "skill-forge-cluster",
      now: "2026-06-07T12:00:00.000Z"
    });

    expect(project.record.id).not.toBe(global.record.id);
    const stored = dataset.coachSuppressions.filter((row) => row.suggestionKey === key);
    expect(stored.find((row) => row.id === global.record.id)).toMatchObject({ scope: "global" });
    expect(stored.find((row) => row.id === global.record.id)?.projectId).toBeUndefined();
    expect(stored.find((row) => row.id === project.record.id)).toMatchObject({ scope: "project", projectId: PROJECT });
    expect(stored).toHaveLength(2);
  });

  it("never lets a later dismissal in any scope, project or seat replace another scope's suppression", () => {
    const store = createRuntimeStore(createDemoDataset());
    const dataset = store.snapshot();
    const key = coachSuggestionKey("skill-forge-cluster", "deploy-and-verify");
    const SIBLING = "proj_avenoxos";
    const dismiss = (input: { projectId?: string; seatId?: string; now: string; status?: "snoozed"; ttlExpiresAt?: string }) =>
      store.createCoachSuppression({ dataset, workspaceId: WS, actorId: ACTOR, suggestionKey: key, signalClass: "skill-forge-cluster", ...input }).record;

    // Narrowest first, then wider, then a sibling and a seat: every order that used to collide.
    const project = dismiss({ projectId: PROJECT, now: NOW });
    const global = dismiss({ now: "2026-06-07T11:00:00.000Z" });
    const sibling = dismiss({ projectId: SIBLING, now: "2026-06-07T12:00:00.000Z" });
    const seat = dismiss({ projectId: PROJECT, seatId: "seat_alpha", now: "2026-06-07T13:00:00.000Z" });
    // A project snooze that lapses must not take the permanent global dismissal with it.
    const snoozed = dismiss({ projectId: PROJECT, now: "2026-06-07T14:00:00.000Z", status: "snoozed", ttlExpiresAt: "2026-06-08T00:00:00.000Z" });

    expect(new Set([project.id, global.id, sibling.id, seat.id]).size).toBe(4);
    expect(snoozed.id).toBe(project.id);
    expect(snoozed.createdAt).toBe(NOW);

    const stored = store.snapshot().coachSuppressions.filter((row) => row.suggestionKey === key);
    expect(stored.map((row) => `${row.scope}:${row.projectId ?? "-"}:${row.seatId ?? "-"}:${row.status}`).sort()).toEqual([
      "global:-:-:dismissed",
      `project:${PROJECT}:-:snoozed`,
      `project:${PROJECT}:seat_alpha:dismissed`,
      `project:${SIBLING}:-:dismissed`
    ].sort());

    // After the snooze lapses the global dismissal still suppresses everywhere in the workspace.
    const later = "2026-06-09T00:00:00.000Z";
    for (const projectId of [PROJECT, SIBLING, undefined]) {
      expect(suppressedSuggestionKeys(store.snapshot(), { workspaceId: WS, projectId, now: later }).has(key)).toBe(true);
    }
    // And nothing crossed the workspace boundary.
    expect(suppressedSuggestionKeys(store.snapshot(), { workspaceId: "ws_other", projectId: PROJECT, now: later }).has(key)).toBe(false);
  });

  it("seat-scoped dismissals never leak across seats", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    const key = coachSuggestionKey("skill-forge-cluster", "deploy-and-verify");
    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      seatId: "seat_alpha",
      suggestionKey: key,
      signalClass: "skill-forge-cluster",
      now: NOW
    });
    dataset.coachSuppressions.push(record);
    // Hidden for the dismissing seat...
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, seatId: "seat_alpha", now: NOW })).toEqual([]);
    // ...still visible for a different seat.
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, seatId: "seat_beta", now: NOW })).toHaveLength(1);
  });

  it("dedupes active suppression keys and filters scope, seat, and expired records", () => {
    const dataset = blankCoachDataset();
    const sharedKey = "coach:shared";
    const push = (input: Partial<Parameters<typeof createCoachSuppression>[0]> & { suggestionKey: string }) => {
      const { record } = createCoachSuppression({
        dataset,
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        signalClass: "checkpoint-unused",
        now: NOW,
        ...input
      });
      dataset.coachSuppressions.push(record);
      return record;
    };

    push({ suggestionKey: sharedKey });
    push({ suggestionKey: sharedKey, seatId: "seat_alpha" });
    push({ suggestionKey: "coach:expired", status: "snoozed", ttlExpiresAt: "2026-06-07T09:59:59.000Z" });
    push({ suggestionKey: "coach:other-seat", seatId: "seat_beta" });
    push({ suggestionKey: "coach:other-project", projectId: "proj_other" });

    const keys = suppressedSuggestionKeys(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      seatId: "seat_alpha",
      now: NOW
    });

    expect([...keys]).toEqual([sharedKey]);
  });

  it("rejects a snoozed suppression without a TTL and a non-write actor", () => {
    const dataset = blankCoachDataset();
    expect(() =>
      createCoachSuppression({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, suggestionKey: "k", signalClass: "checkpoint-unused", status: "snoozed", now: NOW })
    ).toThrow(/snoozed coach suppression requires a ttlExpiresAt/i);
    expect(() =>
      createCoachSuppression({ dataset, workspaceId: WS, projectId: PROJECT, actorId: VIEWER, suggestionKey: "k", signalClass: "checkpoint-unused", now: NOW })
    ).toThrow(/editor-capable/i);
  });
});

describe("coach surfacing via the harness Stop closeout", () => {
  const SESSION = "session_coach_stop";

  function projectProfile(dataset: HubDataset): AgentHarnessProfile {
    const profile = dataset.harnessProfiles.find((item) => item.projectId === PROJECT) ?? dataset.harnessProfiles[0];
    if (!profile) throw new Error("demo dataset is missing a harness profile");
    return profile;
  }

  function seedClosingSession(dataset: HubDataset): void {
    // Keep Skill Forge quiet (no clusters/observations/skills to forge or dedup against) so the
    // coach's distinct, non-overlapping signal — destructive work with no checkpoint — is the one
    // that surfaces. When Skill Forge DOES fire, the coach defers (covered by the generator tests).
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = [];
    dataset.skills = [];
    dataset.checkpoints = [];
    dataset.coachSuppressions = [];
    dataset.receipts.push(
      ...Array.from({ length: 6 }, (_unused, index) =>
        makeReceipt({ id: `rc_close_${index}`, sessionId: SESSION, riskLevel: "destructive", inputHash: `h${index}` })
      )
    );
  }

  const stopInput = {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    surface: "codex" as const,
    eventName: "Stop" as const,
    task: "closeout"
  };

  it("surfaces an orthogonal coach signal at closeout and drops the overlapping skill-forge one", () => {
    const dataset = createDemoDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 1;
    seedClosingSession(dataset);
    // A cluster that would overlap with Skill Forge's own capture nudge.
    dataset.skillForgeClusters = [makeCluster()];
    const result = evaluateHookEvent(dataset, stopInput);
    // Skill Forge owns the "forge a skill" topic on a met budget...
    expect(result.skillForgeRecommendation).toBeDefined();
    expect(result.skillForgeRecommendation?.suggestedAction).not.toBe("record-no-skill");
    // ...so the coach surfaces only the orthogonal checkpoint signal — no double-nudge.
    expect(result.coachSuggestion?.signalClass).toBe("checkpoint-unused");
    expect(result.coachSuggestion?.verdict).toBeNull();
  });

  it("shares the skillEveryNToolCalls budget — no coach below the threshold", () => {
    const dataset = createDemoDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 99;
    seedClosingSession(dataset);
    const result = evaluateHookEvent(dataset, stopInput);
    expect(result.coachSuggestion).toBeUndefined();
  });

  it("respects coach disabled in the harness rules", () => {
    const dataset = createDemoDataset();
    const profile = projectProfile(dataset);
    profile.rules.skillEveryNToolCalls = 1;
    profile.rules.coach = { enabled: false };
    seedClosingSession(dataset);
    const result = evaluateHookEvent(dataset, stopInput);
    expect(result.coachSuggestion).toBeUndefined();
  });

  it("passes an executor host role through harness Coach evaluation", () => {
    const dataset = blankCoachDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 1;
    dataset.skillForgeObservations = [];
    dataset.skills = [];
    dataset.receipts = Array.from({ length: 8 }, (_unused, index) =>
      sessionReceipt(index, { sessionId: SESSION, riskLevel: "write" })
    );
    const ordinary = evaluateHookEvent(dataset, { ...stopInput, task: "status" });
    expect(ordinary.coachSuggestion?.title).toBe("Worklog");
    const executor = evaluateHookEvent(dataset, { ...stopInput, task: "status", laneRole: "executor" });
    expect(executor.coachSuggestion?.title).not.toBe("Worklog");
    expect(executor.event.metadata?.capabilityCardOffers).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: "worklog" })])
    );
  });

  /**
   * The harness passes Coach no sessionId (harness.ts coachSuggestionForCloseout), so these drive
   * the real Stop path and prove the lane check resolves the closing session, not the bare actor.
   * The session already packaged a handoff, so the actor's open delegation task does not add an
   * unfinished-handoff card that would outrank Worklog.
   */
  function laneStopDataset(runSessionId: string, laneRole: string): HubDataset {
    const dataset = blankCoachDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 1;
    dataset.skillForgeObservations = [];
    dataset.skills = [];
    dataset.receipts = [
      ...Array.from({ length: 8 }, (_unused, index) =>
        sessionReceipt(index, { sessionId: SESSION, riskLevel: "write" })
      ),
      sessionReceipt(8, { sessionId: SESSION, toolName: "hub_open_handoff" })
    ];
    dataset.runs = [laneRun("run_lane", runSessionId)];
    dataset.workflowTasks = [fleetLaneTask("task_lane", "run_lane", laneRole)];
    return dataset;
  }

  it("keeps Worklog at an ordinary Stop when the actor's only active executor lane belongs to another session", () => {
    const result = evaluateHookEvent(laneStopDataset("session_other_lane", "executor"), { ...stopInput, task: "status" });

    expect(result.coachSuggestion?.title).toBe("Worklog");
  });

  it.each(["executor", "code-reviewer", "gate-reviewer", "qa"])(
    "defers Worklog at Stop inside a session-linked %s lane",
    (laneRole) => {
      const result = evaluateHookEvent(laneStopDataset(SESSION, laneRole), { ...stopInput, task: "status" });

      expect(result.coachSuggestion?.title).not.toBe("Worklog");
      expect(result.event.metadata?.capabilityCardOffers ?? []).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ slug: "worklog" })])
      );
    }
  );

  it("projects a Tier-2 capability moment through the closeout offer shape counted by the funnel", () => {
    const dataset = createDemoDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 1;
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = [];
    dataset.skills = [];
    dataset.checkpoints = [];
    dataset.coachSuppressions = [];
    dataset.workflowTasks = [];
    dataset.worklogEntries = [];
    dataset.receipts = Array.from({ length: 3 }, (_unused, index) =>
      makeReceipt({
        id: `rc_retry_close_${index}`,
        sessionId: SESSION,
        toolName: "hub_broken_tool",
        riskLevel: "read",
        status: "failed",
        inputHash: `retry_${index}`
      })
    );

    const result = evaluateHookEvent(dataset, stopInput);

    expect(result.coachSuggestion).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "scratchpad:retry-loop"),
      signalClass: "capability-moment"
    });
    expect(result.event.metadata?.capabilityCardOffers).toEqual([
      { slug: "scratchpad", signalClass: "capability-moment", basis: "stop-closeout" }
    ]);
  });

  it("projects the direct-bypass rollup through the closeout offer shape end-to-end", () => {
    const dataset = createDemoDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 1;
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = [];
    dataset.skills = [];
    dataset.checkpoints = [];
    dataset.coachSuppressions = [];
    dataset.workflowTasks = [];
    dataset.worklogEntries = [];
    // Enough read receipts to clear the budget without triggering the checkpoint signal.
    dataset.receipts = Array.from({ length: 6 }, (_unused, index) =>
      makeReceipt({ id: `rc_bypass_close_${index}`, sessionId: SESSION, riskLevel: "read", inputHash: `bp_${index}` })
    );
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash", { id: "hb1", sessionId: SESSION }),
      bypassEvent("rm", "destructive-bash", { id: "hb2", sessionId: SESSION }),
      bypassEvent("mcp__github__push", "external-mcp", { id: "hb3", sessionId: SESSION })
    ];

    const result = evaluateHookEvent(dataset, stopInput);

    expect(result.coachSuggestion).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "governed-routing:direct-bypass-observed"),
      signalClass: "capability-moment"
    });
    expect(result.event.metadata?.capabilityCardOffers).toEqual([
      { slug: "governed-routing", signalClass: "capability-moment", basis: "stop-closeout" }
    ]);
  });

  it("surfaces only the orthogonal bypass rollup alongside a Skill Forge recommendation (one counter, no double-nudge)", () => {
    const dataset = createDemoDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 1;
    dataset.skillForgeObservations = [];
    dataset.skills = [];
    dataset.checkpoints = [];
    dataset.coachSuppressions = [];
    dataset.workflowTasks = [];
    dataset.worklogEntries = [];
    dataset.receipts = Array.from({ length: 6 }, (_unused, index) =>
      makeReceipt({ id: `rc_bypass_dn_${index}`, sessionId: SESSION, riskLevel: "read", inputHash: `dn_${index}` })
    );
    dataset.hookEvents = [
      bypassEvent("curl", "egress-bash", { id: "hd1", sessionId: SESSION }),
      bypassEvent("rm", "destructive-bash", { id: "hd2", sessionId: SESSION }),
      bypassEvent("mcp__github__push", "external-mcp", { id: "hd3", sessionId: SESSION })
    ];
    // A cluster that makes Skill Forge own the "forge a skill" topic on the met budget.
    dataset.skillForgeClusters = [makeCluster()];

    const result = evaluateHookEvent(dataset, stopInput);

    // Skill Forge owns forging...
    expect(result.skillForgeRecommendation).toBeDefined();
    expect(result.skillForgeRecommendation?.suggestedAction).not.toBe("record-no-skill");
    // ...so the coach surfaces only the orthogonal bypass rollup — a single card, no double-nudge.
    expect(result.coachSuggestion?.signalClass).toBe("capability-moment");
    expect(result.coachSuggestion?.suggestionKey).toBe(
      coachSuggestionKey("capability-moment", "governed-routing:direct-bypass-observed")
    );
    expect(result.coachSuggestion?.verdict).toBeNull();
  });

  it("scopes closeout suppression to the current actor seat", () => {
    const dataset = createDemoDataset();
    projectProfile(dataset).rules.skillEveryNToolCalls = 1;
    seedClosingSession(dataset);
    const key = coachSuggestionKey("checkpoint-unused", PROJECT);
    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      seatId: "agent_claude_code",
      suggestionKey: key,
      signalClass: "checkpoint-unused",
      now: NOW
    });
    dataset.coachSuppressions.push(record);

    const result = evaluateHookEvent(dataset, stopInput);

    expect(result.coachSuggestion?.suggestionKey).toBe(key);
  });
});

describe("snooze TTL expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a snoozed suppression hides until its TTL lapses, then the suggestion returns", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    const key = coachSuggestionKey("skill-forge-cluster", "deploy-and-verify");
    const ttl = "2026-06-07T11:00:00.000Z"; // +1h
    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: key,
      signalClass: "skill-forge-cluster",
      status: "snoozed",
      ttlExpiresAt: ttl
    });
    dataset.coachSuppressions.push(record);

    // During the snooze window.
    expect(isCoachSuppressionActive(record, NOW)).toBe(true);
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: NOW })).toEqual([]);

    // After the TTL lapses the key is no longer suppressed.
    const later = "2026-06-07T11:30:00.000Z";
    expect(isCoachSuppressionActive(record, later)).toBe(false);
    expect(suppressedSuggestionKeys(dataset, { workspaceId: WS, projectId: PROJECT, now: later }).has(key)).toBe(false);
    expect(buildCoachSuggestions({ dataset, workspaceId: WS, projectId: PROJECT, now: later })).toHaveLength(1);
  });

  it("treats TTL expiry as an exclusive boundary and keeps permanent suppressions active", () => {
    const dataset = blankCoachDataset();
    const ttl = "2026-06-07T11:00:00.000Z";
    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: "coach:ttl-boundary",
      signalClass: "checkpoint-unused",
      status: "snoozed",
      ttlExpiresAt: ttl
    });
    const { record: permanent } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: "coach:permanent",
      signalClass: "checkpoint-unused"
    });

    vi.setSystemTime(new Date("2026-06-07T10:59:59.999Z"));
    expect(isCoachSuppressionActive(record, new Date().toISOString())).toBe(true);

    vi.setSystemTime(new Date(ttl));
    expect(isCoachSuppressionActive(record, new Date().toISOString())).toBe(false);

    vi.setSystemTime(new Date("2026-06-07T11:00:00.001Z"));
    expect(isCoachSuppressionActive(record, new Date().toISOString())).toBe(false);

    vi.setSystemTime(new Date("2099-01-01T00:00:00.000Z"));
    expect(isCoachSuppressionActive(permanent, new Date().toISOString())).toBe(true);
  });
});
