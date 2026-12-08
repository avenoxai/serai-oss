import { afterEach, describe, expect, it, vi } from "vitest";
import { computeHubHealth, createHealthScoreSnapshot, HUB_HEALTH_SCORE_VERSION, HUB_HEALTH_THRESHOLDS } from "../src/hub-health.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/tuning/index.js";
import type {
  DelegationRecord,
  HubDataset,
  RetrievalReceipt,
  RetrievalUsageRecord,
  RunEventRecord,
  RunRecord,
  SkillImprovementRecommendation,
  SkillUsageRecord,
  ToolCallReceipt,
  WorkflowTask
} from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const NOW = "2026-07-02T12:00:00.000Z";

function freshDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.retrievalReceipts = [];
  dataset.retrievalUsage = [];
  dataset.skillUsage = [];
  dataset.skillImprovements = [];
  dataset.receipts = [];
  dataset.runs = [];
  dataset.runEvents = [];
  dataset.workflowTasks = [];
  dataset.delegationRecords = [];
  return dataset;
}

function receipt(overrides: Partial<RetrievalReceipt> = {}): RetrievalReceipt {
  return {
    id: `retrieval_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    query: "demo",
    budget: { tier: "medium", maxItems: 3, maxTokens: 1000, perSourceSoftCap: 3, budgetMode: "wire" },
    itemIds: [],
    citationIds: [],
    truncated: false,
    cacheStatus: "miss",
    sourceCounts: {},
    createdAt: NOW,
    metadata: {
      execution: "supabase_pgvector_rpc",
      retrievalExecution: { arm: "supabase_pgvector_rpc", degraded: false },
      degraded: false,
      droppedRelevantCount: 0
    },
    ...overrides
  };
}

function retrievalUsage(overrides: Partial<RetrievalUsageRecord> = {}): RetrievalUsageRecord {
  return {
    id: `retrieval_usage_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    sourceKind: "docs",
    sourceId: "doc_1",
    useCount: 2,
    lastUsedAt: NOW,
    injectionCount: 4,
    usedAfterInjectionCount: 2,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

function skillUsage(overrides: Partial<SkillUsageRecord> = {}): SkillUsageRecord {
  return {
    id: `usage_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: "skill_context_router",
    name: "Context Router",
    origin: "human",
    lifecycleState: "active",
    agentCreated: false,
    pinned: true,
    viewCount: 1,
    useCount: 1,
    patchCount: 0,
    outcomes: { helped: 4, neutral: 1, misled: 1, stale: 0 },
    lastOutcomeAt: "2026-07-02T10:00:00.000Z",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-02T10:00:00.000Z",
    ...overrides
  };
}

function improvement(overrides: Partial<SkillImprovementRecommendation> = {}): SkillImprovementRecommendation {
  return {
    id: `skill_improve_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: "skill_context_router",
    skillName: "Context Router",
    sources: [{ kind: "staleness", detail: "old" }],
    verdict: null,
    status: "open",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides
  };
}

function governanceReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id: `receipt_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: "agent_codex",
    toolName: "demo.tool",
    riskLevel: "read",
    inputHash: "in",
    status: "executed",
    startedAt: NOW,
    ...overrides
  };
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: `run_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    status: "succeeded",
    safeSummary: {},
    lastSequence: 0,
    startedAt: "2026-07-02T09:00:00.000Z",
    updatedAt: "2026-07-02T09:30:00.000Z",
    finishedAt: "2026-07-02T09:30:00.000Z",
    ...overrides
  };
}

function runEvent(overrides: Partial<RunEventRecord> = {}): RunEventRecord {
  return {
    id: `event_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    runId: "run_active",
    sequence: 0,
    eventType: "RunStarted",
    safePayload: {},
    occurredAt: "2026-07-02T08:00:00.000Z",
    ...overrides
  };
}

function workflowTask(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: `task_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    kind: "manual",
    status: "succeeded",
    title: "Task",
    actorId: "agent_codex",
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: "2026-07-02T09:00:00.000Z",
    updatedAt: "2026-07-02T09:30:00.000Z",
    ...overrides
  };
}

function delegation(overrides: Partial<DelegationRecord> = {}): DelegationRecord {
  return {
    id: `delegation_${Math.random()}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    taskId: "task_1",
    actorId: "agent_codex",
    assignedActorId: "agent_claude_code",
    status: "succeeded",
    instructions: "Do it",
    safeContext: {},
    createdAt: "2026-07-02T09:00:00.000Z",
    updatedAt: "2026-07-02T09:30:00.000Z",
    completedAt: "2026-07-02T09:30:00.000Z",
    ...overrides
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("computeHubHealth", () => {
  it("returns honest null axes for an empty workspace without fabricating neutral scores", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const dataset = createEmptyDataset();
    dataset.workspaces.push({ id: WS, ownerId: "user_avenox", slug: "demo", name: "Demo", defaultSharingMode: "private", createdAt: NOW });
    dataset.projects.push({ id: PROJECT, workspaceId: WS, ownerId: "user_avenox", slug: "serai", name: "Serai", createdAt: NOW });

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(health.computedAt).toBe(NOW);
    expect(health.axes.retrieval).toMatchObject({ score: null, status: "insufficient-data" });
    expect(health.axes.skills).toMatchObject({ score: null, status: "insufficient-data" });
    expect(health.axes.governance).toMatchObject({ score: null, status: "insufficient-data" });
    expect(health.axes.reliability).toMatchObject({ score: null, status: "insufficient-data" });
    expect(health.missingSignals.map((signal) => signal.signal)).toEqual(expect.arrayContaining([
      "retrieval_receipts",
      "skill_usage_records.outcomes",
      "tool_call_receipts",
      "runs"
    ]));
  });

  it("creates health snapshots that preserve null axes honestly", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const dataset = createEmptyDataset();
    dataset.workspaces.push({ id: WS, ownerId: "user_avenox", slug: "demo", name: "Demo", defaultSharingMode: "private", createdAt: NOW });
    dataset.projects.push({ id: PROJECT, workspaceId: WS, ownerId: "user_avenox", slug: "serai", name: "Serai", createdAt: NOW });

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT });
    const snapshot = createHealthScoreSnapshot(health);

    expect(snapshot).toMatchObject({
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      computedAt: NOW,
      createdAt: NOW,
      scoreVersion: HUB_HEALTH_SCORE_VERSION
    });
    expect(snapshot.axes.retrieval).toMatchObject({ score: null, status: "insufficient-data" });
    expect(snapshot.missingSignals).toEqual(health.missingSignals);
  });

  it("computes retrieval health from degradation, healthy arms, truncation pressure, and usage feedback", () => {
    const dataset = freshDataset();
    dataset.retrievalReceipts.push(
      receipt(),
      receipt({
        truncated: true,
        cacheStatus: "hit",
        metadata: {
          execution: "in_memory_token_overlap",
          retrievalExecution: { arm: "in_memory_token_overlap", degraded: true, degradedFrom: "supabase_pgvector_rpc" },
          degraded: true,
          droppedRelevantCount: 5
        }
      })
    );
    dataset.retrievalUsage.push(retrievalUsage());

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.retrieval.score).toBe(0.575);
    expect(health.axes.retrieval.evidence).toMatchObject({
      receiptCount: 2,
      degradedCount: 1,
      degradationRate: 0.5,
      healthyArmShare: 0.5,
      truncatedCount: 1,
      averageDroppedRelevant: 2.5,
      usageConversionRate: 0.5,
      cacheStatusCounts: { hit: 1, miss: 1, bypass: 0 }
    });
    expect(health.axes.retrieval.strongestEvidence).toBe("1/2 degraded, avg dropped relevant 2.5");
  });

  it("marks retrieval usage conversion missing when usage rows have no served-vs-used counters", () => {
    const dataset = freshDataset();
    dataset.retrievalReceipts.push(receipt());
    dataset.retrievalUsage.push(retrievalUsage({ injectionCount: undefined, usedAfterInjectionCount: undefined }));

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.retrieval.score).toBe(1);
    expect(health.axes.retrieval.evidence.usageConversionRate).toBeNull();
    expect(health.axes.retrieval.missingSignals).toContainEqual({
      axis: "retrieval",
      signal: "retrieval_usage_conversion",
      reason: "usage records have no injection counters yet"
    });
  });

  it("computes skills health using exported skill effectiveness and gardener stale window", () => {
    const dataset = freshDataset();
    dataset.workspaces[0]!.settings = { gardener: { inProgressStaleHours: 4 } };
    dataset.skillUsage.push(skillUsage());
    dataset.skillImprovements.push(
      improvement({ createdAt: "2026-06-22T12:00:00.000Z" }),
      improvement({ status: "in-progress", updatedAt: "2026-07-02T03:00:00.000Z" })
    );

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.skills.status).toBe("scored");
    expect(health.axes.skills.score).toBeGreaterThan(0);
    expect(health.axes.skills.evidence).toMatchObject({
      usageRecordCount: 1,
      outcomeRecordCount: 1,
      outcomeCount: 6,
      openImprovementCount: 1,
      inProgressImprovementCount: 1,
      staleInProgressCount: 1,
      oldestOpenAgeHours: 240,
      gardenerStaleWindowHours: 4
    });
    expect(health.axes.skills.strongestEvidence).toBe("6 outcomes, 1 open improvements, 1 stale in-progress");
  });

  it("keeps skills axis null when backlog exists but no outcome data exists", () => {
    const dataset = freshDataset();
    dataset.skillImprovements.push(improvement());

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.skills.score).toBeNull();
    expect(health.axes.skills.evidence.openImprovementCount).toBe(1);
    expect(health.axes.skills.missingSignals).toContainEqual({
      axis: "skills",
      signal: "skill_usage_records.outcomes",
      reason: "no skill usage records with recorded outcomes in scope"
    });
  });

  it("renormalizes skills health to outcome-only weights when improvement rows are absent", () => {
    const dataset = freshDataset();
    dataset.skillUsage.push(skillUsage({
      outcomes: { helped: 2, neutral: 0, misled: 0, stale: 0 },
      lastOutcomeAt: NOW
    }));

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.skills.score).toBe(0.75);
    expect(health.axes.skills.score).not.toBe(0.8625);
    expect(health.axes.skills.evidence).toMatchObject({
      outcomeRecordCount: 1,
      outcomeCount: 2,
      openImprovementCount: 0,
      inProgressImprovementCount: 0,
      staleInProgressCount: 0,
      oldestOpenAgeHours: null
    });
    expect(health.axes.skills.missingSignals).toContainEqual({
      axis: "skills",
      signal: "skill_improvements",
      reason: "no skill improvement backlog rows in scope"
    });
  });

  it("wraps governance ROI outputs without re-deriving receipt rollups", () => {
    const dataset = freshDataset();
    dataset.receipts.push(
      governanceReceipt({ status: "executed", sequence: 0 }),
      governanceReceipt({ status: "failed", riskLevel: "write", sequence: 1 }),
      governanceReceipt({ status: "blocked", riskLevel: "external", approvalId: "approval_1", sequence: 2 })
    );

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.governance.evidence).toMatchObject({
      receiptCount: 3,
      failureRate: 0.3333,
      blockedRate: 0.3333,
      approvalGatedRate: 0.3333,
      visibleSequenceAdjacency: true
    });
    // Governance composition introduced in hub-health-v2: three scored terms only —
    // 0.4375 * (1 - 1/3) + 0.3125 * (1 - 1/3)
    // + 0.25 * approvalScore(1/3), where approvalScore(1/3) = 1 - (1/3 - 0.2) / 0.6.
    expect(health.axes.governance.score).toBe(0.6944);
  });

  describe("governance axis excludes visible-sequence adjacency from the score", () => {
    // A metric that checks integer adjacency inside a bounded hydration window cannot prove
    // chain integrity, so it must not move the axis score at all — only the evidence.
    function governanceScoreFor(sequences: [number, number, number]): { score: number | null; adjacency: unknown } {
      const dataset = freshDataset();
      dataset.receipts.push(
        governanceReceipt({ status: "executed", sequence: sequences[0] }),
        governanceReceipt({ status: "failed", riskLevel: "write", sequence: sequences[1] }),
        governanceReceipt({ status: "blocked", riskLevel: "external", approvalId: "approval_1", sequence: sequences[2] })
      );
      const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });
      return {
        score: health.axes.governance.score,
        adjacency: (health.axes.governance.evidence as { visibleSequenceAdjacency: unknown }).visibleSequenceAdjacency
      };
    }

    it("scores a gapped ledger identically to a contiguous one", () => {
      const contiguous = governanceScoreFor([0, 1, 2]);
      const gapped = governanceScoreFor([0, 1, 9]); // 2 is missing → adjacency false

      expect(contiguous.adjacency).toBe(true);
      expect(gapped.adjacency).toBe(false);
      expect(gapped.score).toBe(contiguous.score);
    });

    it("still reports adjacency as evidence rather than dropping the signal", () => {
      const gapped = governanceScoreFor([0, 1, 9]);
      expect(gapped.adjacency).toBe(false);
      expect(gapped.score).not.toBeNull();
    });

    it("keeps the three surviving governance weights summing to 1", () => {
      // Derived from the public output, not from private constants: with the failure and
      // blocked terms pinned at 1 (no failures, no blocks) and approval saturation pinned
      // at 0, the score equals the failure+blocked weight share.
      const dataset = freshDataset();
      for (let i = 0; i < 5; i += 1) {
        dataset.receipts.push(governanceReceipt({ status: "executed", sequence: i, approvalId: `approval_${i}` }));
      }
      const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });
      // gatedRate 1.0 >= saturation 0.8 → approvalScore 0; failed/blocked rates are 0 → both terms 1.
      // score = 0.4375 + 0.3125 = 0.75, which is exactly 1 - the 0.25 approval weight.
      expect(health.axes.governance.score).toBe(0.75);
    });
  });

  it("computes reliability from terminal failures, stuck active runs, workflow tasks, and delegation success", () => {
    const dataset = freshDataset();
    dataset.runs.push(
      run({ id: "run_ok", status: "succeeded" }),
      run({ id: "run_failed", status: "failed" }),
      run({ id: "run_active", status: "running", startedAt: "2026-07-02T06:00:00.000Z", updatedAt: "2026-07-02T06:00:00.000Z", finishedAt: undefined })
    );
    dataset.runEvents.push(runEvent({ runId: "run_active", occurredAt: "2026-07-02T08:30:00.000Z" }));
    dataset.workflowTasks.push(workflowTask(), workflowTask({ status: "blocked" }));
    dataset.delegationRecords.push(
      delegation(),
      delegation({
        status: "failed",
        createdAt: "2026-06-25T12:00:00.000Z",
        updatedAt: "2026-06-25T12:00:00.000Z",
        completedAt: "2026-06-25T12:00:00.000Z"
      })
    );

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.reliability.evidence).toMatchObject({
      runCount: 3,
      terminalRunCount: 2,
      failedRunCount: 1,
      runFailureRate: 0.5,
      runningRunCount: 1,
      stuckRunCount: 1,
      stuckRunShare: 1,
      terminalWorkflowTaskCount: 2,
      workflowTaskFailureRate: 0.5,
      terminalDelegationCount: 2,
      delegationSuccessRate: 0.5,
      delegationSuccessRateUnavailableReason: null,
      delegationSuccessRateCoverage: {
        windowDays: 7,
        observedSpan: {
          from: "2026-06-25T12:00:00.000Z",
          to: "2026-07-02T09:30:00.000Z"
        },
        complete: true,
        basis: "retained-records"
      }
    });
    expect(health.axes.reliability.score).toBe(0.375);
  });

  it("qualifies a truncated retained delegation slice without presenting it as complete", () => {
    const dataset = freshDataset();
    dataset.delegationRecords.push(delegation(), delegation({ status: "failed" }));

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.reliability.evidence).toMatchObject({
      delegationCount: 2,
      terminalDelegationCount: 2,
      delegationSuccessRate: 0.5,
      delegationSuccessRateUnavailableReason: null,
      delegationSuccessRateCoverage: {
        windowDays: 7,
        observedSpan: {
          from: "2026-07-02T09:30:00.000Z",
          to: "2026-07-02T09:30:00.000Z"
        },
        complete: false,
        basis: "retained-records"
      }
    });
  });

  it("makes delegation success unavailable when the explicit window has no terminal outcomes", () => {
    const dataset = freshDataset();
    dataset.delegationRecords.push(
      delegation({ status: "running", completedAt: undefined }),
      delegation({
        status: "succeeded",
        createdAt: "2026-06-24T12:00:00.000Z",
        updatedAt: "2026-06-24T12:00:00.000Z",
        completedAt: "2026-06-24T12:00:00.000Z"
      }),
      delegation({
        status: "succeeded",
        updatedAt: "malformed",
        completedAt: "malformed"
      })
    );

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.reliability).toMatchObject({
      score: null,
      status: "insufficient-data",
      evidence: {
        delegationCount: 1,
        terminalDelegationCount: 0,
        delegationSuccessRate: null,
        delegationSuccessRateUnavailableReason: "no terminal delegations in the last 7d window",
        delegationSuccessRateCoverage: {
          windowDays: 7,
          observedSpan: {
            from: "2026-07-02T09:30:00.000Z",
            to: "2026-07-02T09:30:00.000Z"
          },
          complete: true,
          basis: "retained-records"
        }
      }
    });
    expect(health.axes.reliability.missingSignals).toContainEqual({
      axis: "reliability",
      signal: "terminal_delegations",
      reason: "no terminal delegations in the last 7d window"
    });
  });

  it("counts aged waiting-approval runs as stuck instead of scoring them as healthy fallback", () => {
    const dataset = freshDataset();
    dataset.runs.push(
      run({
        id: "run_waiting_1",
        status: "waiting_approval",
        startedAt: "2026-07-02T07:00:00.000Z",
        updatedAt: "2026-07-02T08:00:00.000Z",
        finishedAt: undefined
      }),
      run({
        id: "run_waiting_2",
        status: "waiting_approval",
        startedAt: "2026-07-02T07:30:00.000Z",
        updatedAt: "2026-07-02T08:30:00.000Z",
        finishedAt: undefined
      })
    );

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.reliability.status).toBe("scored");
    expect(health.axes.reliability.score).toBe(0);
    expect(health.axes.reliability.evidence).toMatchObject({
      runCount: 2,
      terminalRunCount: 0,
      runningRunCount: 0,
      stuckRunPopulationCount: 2,
      stuckRunCount: 2,
      stuckRunShare: 1
    });
    expect(health.axes.reliability.missingSignals).toContainEqual({
      axis: "reliability",
      signal: "terminal_runs",
      reason: "runs exist but none are terminal yet"
    });
  });

  it("filters every axis by workspace and project scope", () => {
    const dataset = freshDataset();
    dataset.retrievalReceipts.push(receipt(), receipt({ projectId: "proj_avenoxos" }));
    dataset.skillUsage.push(skillUsage(), skillUsage({ projectId: "proj_avenoxos" }));
    dataset.receipts.push(governanceReceipt(), governanceReceipt({ projectId: "proj_avenoxos" }));
    dataset.runs.push(run(), run({ projectId: "proj_avenoxos" }));
    dataset.workflowTasks.push(workflowTask(), workflowTask({ projectId: "proj_avenoxos" }));
    dataset.delegationRecords.push(delegation(), delegation({ projectId: "proj_avenoxos" }));

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.retrieval.evidence.receiptCount).toBe(1);
    expect(health.axes.skills.evidence.usageRecordCount).toBe(1);
    expect(health.axes.governance.evidence.receiptCount).toBe(1);
    expect(health.axes.reliability.evidence.runCount).toBe(1);
    expect(health.axes.reliability.evidence.workflowTaskCount).toBe(1);
    expect(health.axes.reliability.evidence.delegationCount).toBe(1);
  });

  it("uses fake timers for computedAt and age math when now is omitted", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const dataset = freshDataset();
    dataset.skillUsage.push(skillUsage());
    dataset.skillImprovements.push(improvement({ createdAt: "2026-07-01T12:00:00.000Z" }));

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(health.computedAt).toBe(NOW);
    expect(health.axes.skills.evidence.oldestOpenAgeHours).toBe(24);
  });

  it("exposes monotonic threshold constants used by the transforms", () => {
    expect(HUB_HEALTH_THRESHOLDS).toMatchObject({
      retrievalDroppedRelevantSaturation: 5,
      skillOpenBacklogSaturation: 10,
      governanceApprovalComfortRate: 0.2,
      reliabilityStuckRunHours: 2,
      delegationSuccessWindowDays: 7
    });
  });

  it("throws exact errors for invalid input paths", () => {
    const dataset = freshDataset();
    expect(() => computeHubHealth(undefined as unknown as HubDataset, { workspaceId: WS }, { now: NOW }))
      .toThrow("computeHubHealth: dataset is required");
    expect(() => computeHubHealth(dataset, { workspaceId: "" }, { now: NOW }))
      .toThrow("computeHubHealth: scope.workspaceId is required");
    expect(() => computeHubHealth(dataset, { workspaceId: "missing" }, { now: NOW }))
      .toThrow("computeHubHealth: workspace not found: missing");
    expect(() => computeHubHealth(dataset, { workspaceId: WS, projectId: "missing" }, { now: NOW }))
      .toThrow("computeHubHealth: project not found in workspace: missing");
    expect(() => computeHubHealth(dataset, { workspaceId: WS }, { now: "not a date" }))
      .toThrow("computeHubHealth: options.now must be a valid date");
  });
});

describe("computeHubHealth retrieval rolling window (ctx-v3 T1a)", () => {
  // Default window is 14 days back from NOW (2026-07-02T12:00), i.e. window start
  // 2026-06-18T12:00. These dates straddle that boundary deliberately.
  const OLD = "2026-05-01T00:00:00.000Z"; // 62 days back — outside the default window
  const RECENT = "2026-06-25T12:00:00.000Z"; // 7 days back — inside the default window

  it("excludes old-but-in-scope receipts from the axis so healed wounds age out", () => {
    const dataset = freshDataset();
    dataset.retrievalReceipts.push(
      receipt(), // createdAt NOW, healthy arm, not degraded
      receipt({
        createdAt: OLD,
        truncated: true,
        metadata: {
          execution: "in_memory_token_overlap",
          retrievalExecution: { arm: "in_memory_token_overlap", degraded: true },
          degraded: true,
          droppedRelevantCount: 5
        }
      })
    );
    dataset.retrievalUsage.push(retrievalUsage());

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    // The old degraded receipt is out of window: it must not drag the score.
    expect(health.axes.retrieval.status).toBe("scored");
    expect(health.axes.retrieval.evidence.receiptCount).toBe(1);
    expect(health.axes.retrieval.evidence.windowedReceiptCount).toBe(1);
    expect(health.axes.retrieval.evidence.degradedCount).toBe(0);
    expect(health.axes.retrieval.evidence.degradationRate).toBe(0);
    expect(health.axes.retrieval.evidence.truncatedCount).toBe(0);
  });

  it("returns insufficient-data (never a fake 0) when all-time receipts exist but none fall in-window", () => {
    const dataset = freshDataset();
    dataset.retrievalReceipts.push(
      receipt({ createdAt: OLD }),
      receipt({ createdAt: "2026-05-20T00:00:00.000Z" })
    );
    dataset.retrievalUsage.push(retrievalUsage({ createdAt: OLD }));

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.retrieval.score).toBeNull();
    expect(health.axes.retrieval.status).toBe("insufficient-data");
    expect(health.axes.retrieval.evidence.receiptCount).toBe(0);
    expect(health.axes.retrieval.evidence.windowedReceiptCount).toBe(0);
    const receiptSignal = health.axes.retrieval.missingSignals.find((signal) => signal.signal === "retrieval_receipts");
    expect(receiptSignal?.reason).toMatch(/none within the last 14d window/);
    const usageSignal = health.axes.retrieval.missingSignals.find((signal) => signal.signal === "retrieval_usage_records");
    expect(usageSignal?.reason).toMatch(/none within the last 14d window/);
  });

  it("emits windowDays and windowedReceiptCount so the score is self-describing", () => {
    const dataset = freshDataset();
    dataset.retrievalReceipts.push(receipt(), receipt());
    dataset.retrievalUsage.push(retrievalUsage());

    const health = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });

    expect(health.axes.retrieval.evidence.windowDays).toBe(14);
    expect(health.axes.retrieval.evidence.windowedReceiptCount).toBe(2);
    expect(health.axes.retrieval.evidence.windowedReceiptCount).toBe(health.axes.retrieval.evidence.receiptCount);
  });

  it("honors a per-workspace override of health.retrievalAxisWindowDays through knobNumber", () => {
    const dataset = freshDataset();
    dataset.retrievalReceipts.push(
      receipt({ createdAt: RECENT }), // 7 days back
      receipt({ createdAt: OLD }) // 62 days back
    );

    // Default 14d window: only the 7-day receipt is recent enough to score.
    const base = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });
    expect(base.axes.retrieval.evidence.windowDays).toBe(14);
    expect(base.axes.retrieval.evidence.windowedReceiptCount).toBe(1);
    expect(base.axes.retrieval.status).toBe("scored");

    // Narrow to 3 days: even the 7-day receipt ages out → honest insufficient-data.
    const narrowed = applyTuningOverrides(DEFAULT_TUNING, { "health.retrievalAxisWindowDays": 3 }, 1);
    const tight = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW, tuning: narrowed });
    expect(tight.axes.retrieval.evidence.windowDays).toBe(3);
    expect(tight.axes.retrieval.status).toBe("insufficient-data");
    expect(tight.axes.retrieval.score).toBeNull();
    expect(tight.axes.retrieval.evidence.windowedReceiptCount).toBe(0);
    const tightSignal = tight.axes.retrieval.missingSignals.find((signal) => signal.signal === "retrieval_receipts");
    expect(tightSignal?.reason).toMatch(/none within the last 3d window/);

    // Widen to 365 days: both receipts come back into view.
    const widened = applyTuningOverrides(DEFAULT_TUNING, { "health.retrievalAxisWindowDays": 365 }, 1);
    const wide = computeHubHealth(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW, tuning: widened });
    expect(wide.axes.retrieval.evidence.windowDays).toBe(365);
    expect(wide.axes.retrieval.evidence.windowedReceiptCount).toBe(2);
    expect(wide.axes.retrieval.status).toBe("scored");
  });
});
