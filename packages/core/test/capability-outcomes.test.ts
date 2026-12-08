import { describe, expect, it } from "vitest";
import {
  CAPABILITY_OUTCOME_CONTRACT_VERSION, computeCapabilityOutcomes, markDelegationHydrationCutoff,
  markDelegationHydrationRetention, markSettledTaskHydrationCutoff
} from "../src/capability-outcomes.js";
import { markDelegationHydrationRetention as markDelegationHydrationRetentionFromRoot } from "../src/index.js";
import { buildMetricSnapshotBatch } from "../src/metric-snapshots.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import type { HubDataset } from "../src/types.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", scope: "project" as const };
const NOW = "2026-07-14T12:00:00.000Z";

function row<T extends keyof HubDataset>(value: NonNullable<HubDataset[T]>[number]): NonNullable<HubDataset[T]>[number] {
  return value;
}

describe("capability outcome contracts", () => {
  it("projects explicitly named observed numerators and denominators for all eight capabilities", () => {
    const dataset = createDemoDataset();

    dataset.toolEnrichmentFeedback.push(
      row<"toolEnrichmentFeedback">({
        id: "feedback-useful",
        ...SCOPE,
        traceId: "trace-useful",
        actorId: "agent_codex",
        component: "context",
        verdict: "useful",
        createdAt: NOW
      }),
      row<"toolEnrichmentFeedback">({
        id: "feedback-wrong",
        ...SCOPE,
        traceId: "trace-wrong",
        actorId: "agent_codex",
        component: "context",
        verdict: "wrong",
        createdAt: NOW
      })
    );

    const finalizedReceipt = createReceipt({
      id: "receipt-finalized", ...SCOPE, actorId: "agent_codex", toolName: "provider.write",
      riskLevel: "write", status: "executed", completedAt: NOW, input: { action: "write" }
    });
    dataset.receipts.push(finalizedReceipt,
      createReceipt({ id: "route-ok", ...SCOPE, actorId: "agent_codex", toolName: "hub_documents_search", riskLevel: "read", status: "executed", completedAt: NOW, input: {} }),
      createReceipt({ id: "route-failed", ...SCOPE, actorId: "agent_codex", toolName: "hub_documents_search", riskLevel: "read", status: "failed", completedAt: NOW, input: {} }),
      createReceipt({
        id: "frontend-run",
        ...SCOPE,
        actorId: "agent_codex",
        toolName: "hub_bench_frontend_run",
        riskLevel: "read",
        status: "failed",
        completedAt: NOW,
        metadata: { scenarioCount: 4, failedScenarioCount: 1 },
        input: {}
      })
    );

    dataset.toolInvocationOutbox = [
      row<"toolInvocationOutbox">({
        id: "outbox-finalized",
        ...SCOPE,
        actorId: "agent_codex",
        toolName: "provider.write",
        provider: "provider",
        inputHash: finalizedReceipt.inputHash,
        idempotent: true,
        finalReceiptId: "receipt-finalized",
        state: "finalized",
        attemptCount: 1,
        createdAt: NOW,
        updatedAt: NOW
      }),
      row<"toolInvocationOutbox">({
        id: "outbox-manual",
        ...SCOPE,
        actorId: "agent_codex",
        toolName: "provider.write",
        provider: "provider",
        inputHash: "hash-manual",
        idempotent: false,
        finalReceiptId: "receipt-manual",
        state: "needs_manual",
        attemptCount: 1,
        createdAt: NOW,
        updatedAt: NOW
      }),
      row<"toolInvocationOutbox">({
        id: "outbox-ancient-pending",
        ...SCOPE,
        actorId: "agent_codex",
        toolName: "provider.write",
        provider: "provider",
        inputHash: "hash-ancient",
        idempotent: true,
        finalReceiptId: "receipt-ancient",
        state: "pending_effect",
        attemptCount: 1,
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z"
      })
    ];

    dataset.skillOutcomeEvents.push(
      row<"skillOutcomeEvents">({ id: "skill-helped", ...SCOPE, skillId: "skill-a", outcome: "helped", inferred: false, recordedAt: NOW, createdAt: NOW }),
      row<"skillOutcomeEvents">({ id: "skill-misled", ...SCOPE, skillId: "skill-a", outcome: "misled", inferred: false, recordedAt: NOW, createdAt: NOW })
    );

    dataset.delegationRecords.push(
      row<"delegationRecords">({ id: "delegation-ok", ...SCOPE, taskId: "task-ok", actorId: "agent_codex", status: "succeeded", instructions: "do work", safeContext: {}, createdAt: NOW, updatedAt: NOW, completedAt: NOW }),
      row<"delegationRecords">({ id: "delegation-failed", ...SCOPE, taskId: "task-failed", actorId: "agent_codex", status: "failed", instructions: "do work", safeContext: {}, createdAt: NOW, updatedAt: NOW, completedAt: NOW })
    );

    dataset.workflowTasks.push(
      row<"workflowTasks">({ id: "schedule-ok", ...SCOPE, kind: "scheduled-run", status: "succeeded", title: "nightly", actorId: "agent_codex", safeInput: {}, sourceReceiptIds: [], createdAt: NOW, updatedAt: NOW, completedAt: NOW }),
      row<"workflowTasks">({ id: "schedule-failed", ...SCOPE, kind: "scheduled-run", status: "failed", title: "nightly", actorId: "agent_codex", safeInput: {}, sourceReceiptIds: [], createdAt: NOW, updatedAt: NOW, completedAt: NOW })
    );

    dataset.hookEvents.push(
      row<"hookEvents">({ id: "hook-bound", ...SCOPE, actorId: "agent_codex", surface: "codex", eventName: "PreToolUse", decision: "allow", reason: "allowed", createdAt: NOW }),
      row<"hookEvents">({ id: "hook-orphan", ...SCOPE, actorId: "agent_missing", surface: "codex", eventName: "PreToolUse", decision: "allow", reason: "allowed", createdAt: NOW })
    );

    const outcomes = computeCapabilityOutcomes(dataset, SCOPE, { now: NOW, windowDays: 7 });
    const byCapability = Object.fromEntries(outcomes.map((item) => [item.capability, item]));

    for (const capability of [
      "retrieval",
      "tool_routing",
      "storage_durability",
      "skills",
      "delegation",
      "operations_schedule",
      "identity_security"
    ]) {
      expect(byCapability[capability]).toMatchObject({ successCount: 1, failureCount: 1, sampleCount: 2, successRate: 0.5 });
    }
    expect(byCapability.critical_web_journey).toMatchObject({
      successCount: 3,
      failureCount: 1,
      sampleCount: 4,
      successRate: 0.75
    });

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW, windowDays: 7 });
    const metric = (key: string) => batch.rows.find((item) => item.metricKey === key)?.value;
    expect(metric("capability.retrieval.success_rate")).toBe(0.5);
    expect(metric("capability.retrieval.sample_count")).toBe(2);
    expect(metric("capability.critical_web_journey.success_rate")).toBe(0.75);
  });

  it("returns null rates instead of manufacturing success when evidence is absent", () => {
    const outcomes = computeCapabilityOutcomes(createDemoDataset(), SCOPE, { now: "2030-01-01T00:00:00.000Z" });
    expect(outcomes).toHaveLength(8);
    expect(outcomes.every((item) => item.sampleCount === 0 && item.successRate === null)).toBe(true);
  });
});

function isolatedOutcomeDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.receipts = [];
  dataset.retrievalReceipts = [];
  dataset.toolEnrichmentFeedback = [];
  dataset.skillOutcomeEvents = [];
  dataset.hookEvents = [];
  dataset.delegationRecords = [];
  dataset.workflowTasks = [];
  dataset.toolInvocationOutbox = [];
  return dataset;
}

function contract(dataset: HubDataset, capability: string, windowDays = 7) {
  return computeCapabilityOutcomes(dataset, SCOPE, { now: NOW, windowDays })
    .find((item) => item.capability === capability)!;
}

function receipt(
  id: string,
  status: HubDataset["receipts"][number]["status"],
  metadata: Record<string, unknown> = {},
  toolName = "hub_invoke_tool"
) {
  return createReceipt({
    id, ...SCOPE, actorId: "agent_codex", sessionId: "session-a", toolName,
    riskLevel: "write", status, completedAt: NOW,
    input: { envelope: id },
    metadata: { targetToolName: "provider.write", targetInputHash: "target-input-hash", ...metadata }
  });
}

function outbox(
  id: string,
  finalReceiptId: string,
  state: NonNullable<HubDataset["toolInvocationOutbox"]>[number]["state"] = "finalized",
  overrides: Partial<NonNullable<HubDataset["toolInvocationOutbox"]>[number]> = {}
) {
  return row<"toolInvocationOutbox">({
    id, ...SCOPE, actorId: "agent_codex", sessionId: "session-a",
    toolName: "provider.write", provider: "provider", inputHash: "target-input-hash",
    idempotent: false, finalReceiptId, state, attemptCount: 1, createdAt: NOW, updatedAt: NOW,
    ...overrides
  });
}

describe("capability outcome evidence meaning", () => {
  it("names every observation, its denominator, and unmeasured stronger claims", () => {
    const dataset = isolatedOutcomeDataset();
    const outcomes = computeCapabilityOutcomes(dataset, SCOPE, { now: NOW });
    expect(outcomes.map((item) => item.observedOutcome)).toEqual([
      "reported_retrieval_helpfulness", "recorded_tool_execution_success",
      "outbox_settlement_receipt_consistency", "explicit_skill_helpfulness_report",
      "recorded_delegation_completion", "recorded_scheduled_task_completion",
      "current_hook_actor_owner_binding", "recorded_frontend_scenario_result"
    ]);
    for (const item of outcomes) {
      expect(item.contractVersion).toBe(CAPABILITY_OUTCOME_CONTRACT_VERSION);
      expect(item.successContract.length).toBeGreaterThan(30);
      expect(item.failureContract.length).toBeGreaterThan(30);
      expect(item.denominator.definition.length).toBeGreaterThan(30);
      expect(item.coverage).toBe("retained_snapshot");
      expect(item.claims).toMatchObject({
        executionSuccess: "UNKNOWN", authorizationCorrectness: "UNKNOWN", storageDurability: "UNKNOWN", agentTaskBenefit: "UNKNOWN"
      });
      expect(item.measurementGaps.map((gap) => gap.code)).toContain("agent_task_benefit_unknown");
      expect(item.measurementGaps.map((gap) => gap.code)).toContain("no_classified_samples");
      expect(item.window).toEqual({ start: "2026-07-07T12:00:00.000Z", end: NOW, days: 7 });
    }
  });

  it("keeps reported retrieval helpfulness separate from scoped receipt linkage and actual use", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.retrievalReceipts.push({
      id: "retrieval-ok", ...SCOPE, actorId: "agent_codex", surface: "codex", query: "task",
      budget: { tier: "low", maxTokens: 100, maxItems: 5, perSourceSoftCap: 5, budgetMode: "wire" },
      itemIds: [], citationIds: [], truncated: false, cacheStatus: "miss", sourceCounts: {},
      createdAt: "2026-07-14T11:00:00.000Z"
    });
    dataset.retrievalReceipts.push({
      ...dataset.retrievalReceipts[0]!, id: "retrieval-future", createdAt: "2026-07-14T13:00:00.000Z"
    }, {
      ...dataset.retrievalReceipts[0]!, id: "retrieval-foreign", projectId: "other-project"
    });
    for (const [id, retrievalReceiptId] of [
      ["valid", "retrieval-ok"], ["later", "retrieval-future"], ["foreign", "retrieval-foreign"], ["absent", "missing"]
    ]) dataset.toolEnrichmentFeedback.push({
      id: id!, ...SCOPE, traceId: id!, actorId: "agent_codex", component: "context",
      verdict: "useful", retrievalReceiptId, createdAt: NOW
    });
    const result = contract(dataset, "retrieval");
    expect(result).toMatchObject({ successCount: 4, sampleCount: 4, successRate: 1 });
    expect(result.evidenceDetails).toMatchObject({ receipt_linked_feedback: 1, unlinked_feedback: 3 });
    expect(result.claims).toMatchObject({ executionSuccess: "UNKNOWN", agentTaskBenefit: "UNKNOWN" });
    expect(result.measurementGaps.map((gap) => gap.code)).toContain("retrieval_linkage_unknown");
  });

  it("separates execution outcomes from blocks, plans, diagnostics and executor contradictions", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(
      receipt("executed", "executed", { executorOutcome: "executed" }),
      receipt("failed", "failed", { executorOutcome: "adapter_failed" }),
      receipt("blocked", "blocked"),
      receipt("attempt", "planned", { attemptPurpose: "pre_side_effect_audit" }),
      receipt("recovery", "planned", { finalizationStage: "after_execution_recovery" }),
      receipt("diagnostic", "executed", { metricClass: "diagnostic" }),
      receipt("bench", "executed", {}, "hub_bench_latency"),
      receipt("snapshot", "executed", {}, "hub_metrics_snapshot"),
      receipt("foreign", "executed", {}, "provider.unclassified"),
      receipt("contradictory", "executed", { executorOutcome: "adapter_failed" })
    );
    const result = contract(dataset, "tool_routing");
    expect(result).toMatchObject({
      successCount: 1, failureCount: 1, sampleCount: 2, successRate: null,
      observed: { successRate: 0.5 },
      denominator: { observedRecordCount: 6, classifiedRecordCount: 2, excludedRecordCount: 3, unknownRecordCount: 1 },
      evidenceDetails: { blocked: 1, audit_or_recovery_marker: 2, contradictory_executor_outcome: 1 }
    });
    expect(result.claims).toMatchObject({ executionSuccess: "RECORDED", authorizationCorrectness: "UNKNOWN" });
  });

  it("uses exact target binding to corroborate outbox settlement and keeps compensation separate", () => {
    const dataset = isolatedOutcomeDataset();
    const executed = receipt("settled", "executed", { invocationId: "saga-settled" });
    const compensated = receipt("no-effect", "blocked", { executorOutcome: "rejected", invocationId: "saga-compensated" });
    expect(executed.inputHash).not.toBe("target-input-hash");
    dataset.receipts.push(executed, compensated);
    dataset.toolInvocationOutbox!.push(
      outbox("saga-settled", "settled"),
      outbox("saga-compensated", "no-effect", "compensated"),
      outbox("saga-manual", "no-receipt", "needs_manual")
    );
    const result = contract(dataset, "storage_durability");
    expect(result).toMatchObject({
      successCount: 2, failureCount: 1, sampleCount: 3, successRate: 0.666667,
      evidenceDetails: { finalized_with_receipt: 1, compensated_with_receipt: 1, needs_manual: 1 }
    });
    expect(result.claims.storageDurability).toBe("UNKNOWN");
    expect(contract(dataset, "tool_routing")).toMatchObject({ successCount: 1, sampleCount: 1 });
  });

  it("labels legacy terminal receipt timestamps instead of implying observed completion timing", () => {
    const dataset = isolatedOutcomeDataset();
    const legacy = receipt("legacy", "executed");
    legacy.completedAt = undefined;
    legacy.startedAt = NOW;
    dataset.receipts.push(legacy);
    expect(contract(dataset, "tool_routing")).toMatchObject({
      successCount: 1, evidenceDetails: { legacy_started_at_fallback: 1 },
      denominator: { definition: expect.stringContaining("legacy startedAt") }
    });
  });

  it("does not turn a finalized label or a missing receipt into durability success", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.toolInvocationOutbox!.push(outbox("saga-missing", "missing"));
    const result = contract(dataset, "storage_durability");
    expect(result).toMatchObject({
      successCount: 0, failureCount: 0, sampleCount: 0, successRate: null,
      denominator: { unknownRecordCount: 1 },
      evidenceDetails: { missing_final_receipt: 1 }
    });
    expect(result.measurementGaps.map((gap) => gap.code)).toContain("storage_durability_unknown");
  });

  it.each([
    ["actor", { actorId: "different-actor" }],
    ["session", { sessionId: "different-session" }],
    ["input", { inputHash: "different-target-hash" }],
    ["tool", { toolName: "provider.other" }]
  ])("rejects an outbox final receipt with a mismatched %s binding", (_label, overrides) => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(receipt("claimed-final", "executed"));
    dataset.toolInvocationOutbox!.push(outbox("saga", "claimed-final", "finalized", overrides));
    expect(contract(dataset, "storage_durability")).toMatchObject({
      successCount: 0, failureCount: 1, evidenceDetails: { contradictory_final_receipt: 1 }
    });
  });

  it("does not confirm a compensated effect with an executed receipt or a foreign scope", () => {
    const dataset = isolatedOutcomeDataset();
    const foreign = receipt("foreign", "executed");
    foreign.projectId = "other-project";
    dataset.receipts.push(receipt("executed", "executed"), foreign);
    dataset.toolInvocationOutbox!.push(
      outbox("saga-compensated", "executed", "compensated"), outbox("saga-foreign", "foreign")
    );
    expect(contract(dataset, "storage_durability")).toMatchObject({
      successCount: 0, failureCount: 2, evidenceDetails: { contradictory_final_receipt: 2 }
    });
  });

  it("keeps incomplete optional bindings unknown and rejects present contradictory binding evidence", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(receipt("no-approval", "executed"), receipt("no-output", "executed"));
    const wrong = receipt("wrong-approval", "executed");
    wrong.approvalId = "other-approval";
    dataset.receipts.push(wrong);
    dataset.toolInvocationOutbox!.push(
      outbox("a", "no-approval", "finalized", { approvalId: "expected-approval" }),
      outbox("b", "no-output", "finalized", { outputHash: "expected-output" }),
      outbox("c", "wrong-approval", "finalized", { approvalId: "expected-approval" })
    );
    expect(contract(dataset, "storage_durability")).toMatchObject({
      successCount: 0, failureCount: 1, successRate: null,
      denominator: { unknownRecordCount: 2 },
      evidenceDetails: { incomplete_final_receipt_binding: 2, contradictory_final_receipt: 1 }
    });
  });

  it("counts stale and fresh pending outbox records separately from older unresolved work", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.toolInvocationOutbox!.push(
      outbox("fresh", "none-fresh", "pending_effect"),
      outbox("stale", "none-stale", "effect_observed", { updatedAt: "2026-07-14T11:00:00.000Z" }),
      outbox("old", "none-old", "pending_effect", { updatedAt: "2026-06-01T00:00:00.000Z" })
    );
    expect(contract(dataset, "storage_durability")).toMatchObject({
      successCount: 0, failureCount: 1, sampleCount: 1,
      denominator: { observedRecordCount: 2, excludedRecordCount: 1 },
      evidenceDetails: { stale_nonterminal: 1, pending_within_grace: 1, unresolved_before_window: 1 }
    });
  });

  it("labels a clean in-window settlement rate when older outbox work is still unresolved", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(receipt("settled", "executed", { invocationId: "saga-settled" }));
    dataset.toolInvocationOutbox!.push(
      outbox("saga-settled", "settled"),
      outbox("stuck-a", "none-a", "pending_effect", { updatedAt: "2026-06-01T00:00:00.000Z" }),
      outbox("stuck-b", "none-b", "effect_observed", { updatedAt: "2026-06-02T00:00:00.000Z" })
    );
    const result = contract(dataset, "storage_durability");
    // The update cohort is honest about its own rows, but 1/1 must not read as "all settled".
    expect(result).toMatchObject({
      successCount: 1, failureCount: 0, sampleCount: 1, successRate: 1,
      evidenceDetails: { unresolved_before_window: 2 }
    });
    expect(result.measurementGaps).toContainEqual({
      code: "outbox_unresolved_before_window",
      reason: expect.stringContaining("2 nonterminal outbox records")
    });
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW });
    const row = batch.rows.find((item) => item.metricKey === "capability.storage_durability.success_rate");
    expect(row?.value).toBe(1);
    expect(String(row?.dims?.measurementGaps).split(",")).toContain("outbox_unresolved_before_window");

    dataset.toolInvocationOutbox = dataset.toolInvocationOutbox!.filter((item) => item.id === "saga-settled");
    expect(contract(dataset, "storage_durability").measurementGaps.map((gap) => gap.code))
      .not.toContain("outbox_unresolved_before_window");
  });

  it("does not promote inferred skill ratings or global benchmark fixtures to explicit helpfulness", () => {
    const dataset = isolatedOutcomeDataset();
    const benchmark = { ...dataset.skills[0]!, id: "benchmark-global", projectId: undefined, scope: "global" as const,
      name: "fixture-skill", metadata: { bench: true } };
    dataset.skills.push(benchmark);
    const event = (id: string, outcome: HubDataset["skillOutcomeEvents"][number]["outcome"], inferred: boolean, skillId = "real-skill") => ({
      id, ...SCOPE, skillId, outcome, inferred, recordedAt: NOW, createdAt: NOW
    });
    dataset.skillOutcomeEvents.push(
      event("helped", "helped", false), event("neutral", "neutral", false), event("misled", "misled", false),
      event("stale", "stale", false), event("inferred-help", "helped", true),
      event("bench-help", "helped", false, "benchmark-global")
    );
    expect(contract(dataset, "skills")).toMatchObject({
      successCount: 1, failureCount: 3, sampleCount: 4, successRate: 0.25,
      denominator: { observedRecordCount: 6, excludedRecordCount: 2 },
      evidenceDetails: { helped: 1, neutral: 1, misled: 1, stale: 1, inferred_outcome: 1, benchmark_outcome: 1 }
    });
  });

  it("makes unfinished and cancelled task populations explicit without calling them task value", () => {
    const dataset = isolatedOutcomeDataset();
    for (const status of ["succeeded", "failed", "cancelled", "blocked", "running"] as const) {
      dataset.delegationRecords.push({
        id: "delegation-" + status, ...SCOPE, taskId: "task-" + status, actorId: "agent_codex", status,
        instructions: "task", safeContext: {}, createdAt: NOW, updatedAt: NOW
      });
      dataset.workflowTasks.push({
        id: "task-" + status, ...SCOPE, kind: "scheduled-run", status, title: "scheduled task",
        actorId: "agent_codex", safeInput: {}, sourceReceiptIds: [], createdAt: NOW, updatedAt: NOW
      });
    }
    for (const key of ["delegation", "operations_schedule"]) {
      const result = contract(dataset, key);
      expect(result).toMatchObject({
        successCount: 1, failureCount: 3, sampleCount: 4, successRate: 0.25,
        denominator: { observedRecordCount: 5, excludedRecordCount: 1 },
        evidenceDetails: { succeeded: 1, failed: 1, cancelled: 1, blocked: 1, running: 1 }
      });
      expect(result.claims.agentTaskBenefit).toBe("UNKNOWN");
    }
  });

  it("assesses current owner bindings without manufacturing event-time authorization evidence", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.hookEvents.push({
      id: "historical-hook", ...SCOPE, actorId: "agent_codex", surface: "codex",
      eventName: "PreToolUse", decision: "allow", reason: "recorded allow", createdAt: NOW
    });
    expect(contract(dataset, "identity_security")).toMatchObject({ successCount: 1, sampleCount: 1 });
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    actor.ownerId = "no-current-member";
    const result = contract(dataset, "identity_security");
    expect(result).toMatchObject({ successCount: 0, failureCount: 1, claims: { authorizationCorrectness: "UNKNOWN" } });
    expect(result.measurementGaps.map((gap) => gap.code)).toContain("historical_authorization_unknown");
  });

  it.each([
    ["absent", {}],
    ["fractional", { scenarioCount: 2.5, failedScenarioCount: 0 }],
    ["negative", { scenarioCount: -1, failedScenarioCount: 0 }],
    ["nonfinite", { scenarioCount: Number.POSITIVE_INFINITY, failedScenarioCount: 0 }],
    ["unsafe integer", { scenarioCount: Number.MAX_SAFE_INTEGER + 1, failedScenarioCount: 0 }],
    ["too many failures", { scenarioCount: 2, failedScenarioCount: 3 }],
    ["contradictory status", { scenarioCount: 2, failedScenarioCount: 1 }]
  ])("withholds frontend success when scenario evidence is %s", (_label, metadata) => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(receipt("frontend", "executed", metadata, "hub_bench_frontend_run"));
    expect(contract(dataset, "critical_web_journey")).toMatchObject({
      successCount: 0, failureCount: 0, sampleCount: 0, successRate: null,
      denominator: { observedRecordCount: 1, classifiedRecordCount: 0, unknownRecordCount: 1 }
    });
  });

  it("does not count a planned frontend run or use a failed empty wrapper as a passing scenario", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(
      receipt("plan", "planned", { scenarioCount: 100, failedScenarioCount: 0 }, "hub_bench_frontend_run"),
      receipt("failed-empty", "failed", { scenarioCount: 10, failedScenarioCount: 0 }, "hub_bench_frontend_run")
    );
    expect(contract(dataset, "critical_web_journey")).toMatchObject({
      successCount: 0, sampleCount: 0, successRate: null,
      denominator: { observedRecordCount: 2, excludedRecordCount: 1, unknownRecordCount: 1 }
    });
  });

  it("retains valid observed scenarios beside unknown run records without publishing a partial success rate", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(
      receipt("valid", "failed", { scenarioCount: 4, failedScenarioCount: 1 }, "hub_bench_frontend_run"),
      receipt("missing", "executed", {}, "hub_bench_frontend_run")
    );
    const result = contract(dataset, "critical_web_journey");
    expect(result).toMatchObject({
      successCount: 3, failureCount: 1, sampleCount: 4, successRate: null,
      observed: { successRate: 0.75 },
      denominator: { unit: "benchmark_scenario", observedRecordCount: 2, classifiedRecordCount: 1, unknownRecordCount: 1 }
    });
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW });
    const row = batch.rows.find((item) => item.metricKey === "capability.critical_web_journey.observed_success_count");
    expect(row).toMatchObject({
      value: 3, dims: {
        contractVersion: CAPABILITY_OUTCOME_CONTRACT_VERSION,
        observedOutcome: "recorded_frontend_scenario_result", denominatorUnit: "benchmark_scenario",
        unknownRecords: true, executionSuccess: "RECORDED", agentTaskBenefit: "UNKNOWN"
      }
    });
    expect(batch.rows.some((item) => item.metricKey === "capability.critical_web_journey.success_rate")).toBe(false);
    expect(batch.skipped.find((item) => item.metricKey === "capability.critical_web_journey.success_rate")?.reason)
      .toContain("cannot be classified");
  });

  it("withholds requested-window numbers on known partial hydration and keeps observed counts visible", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(receipt("executed", "executed"));
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase", generatedAt: NOW, degraded: false,
      tables: [{ table: "tool_call_receipts", status: "windowed", returned: 1, window: 1 }]
    });
    expect(contract(dataset, "tool_routing")).toMatchObject({
      coverage: "known_partial", successCount: null, sampleCount: null, successRate: null,
      observed: { successCount: 1, sampleCount: 1, successRate: 1 }
    });
    expect(contract(dataset, "tool_routing").measurementGaps.map((gap) => gap.code)).toContain("incomplete_hydration");
  });

  it("does not treat retained complete table stamps as fresh evidence after an owning facet degrades", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.receipts.push(receipt("executed", "executed"));
    const diagnostics = {
      source: "supabase" as const, generatedAt: NOW, degraded: true,
      tables: [{ table: "tool_call_receipts", status: "complete" as const, returned: 1 }]
    };
    setDatasetHydrationDiagnostics(dataset, { ...diagnostics, degradedFacets: ["skills"] });
    expect(contract(dataset, "tool_routing")).toMatchObject({ coverage: "retained_snapshot", successRate: 1 });
    setDatasetHydrationDiagnostics(dataset, { ...diagnostics, degradedFacets: ["receipts"] });
    expect(contract(dataset, "tool_routing")).toMatchObject({
      coverage: "known_partial", successCount: null, successRate: null,
      observed: { successCount: 1, successRate: 1 }
    });
    expect(contract(dataset, "tool_routing").measurementGap).toContain("degraded facets receipts");
  });

  it("does not classify a missing actor row as a failed binding when identity hydration is absent", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.actors = [];
    dataset.hookEvents.push({
      id: "hook", ...SCOPE, actorId: "not-hydrated", surface: "codex", eventName: "PreToolUse",
      decision: "allow", reason: "allow", createdAt: NOW
    });
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase", generatedAt: NOW, degraded: true,
      tables: [{ table: "hook_events", status: "complete", returned: 1 }]
    });
    expect(contract(dataset, "identity_security")).toMatchObject({
      coverage: "known_partial", successRate: null, observed: { successCount: 0, failureCount: 0 },
      denominator: { unknownRecordCount: 1 }
    });
  });

  function identityHydration(dataset: HubDataset, workspaces: { status: "windowed" | "empty"; returned: number }) {
    dataset.hookEvents.push(
      { id: "hook-bound", ...SCOPE, actorId: "agent_codex", surface: "codex", eventName: "PreToolUse", decision: "allow", reason: "allow", createdAt: NOW },
      { id: "hook-orphan", ...SCOPE, actorId: "agent_missing", surface: "codex", eventName: "PreToolUse", decision: "allow", reason: "allow", createdAt: NOW }
    );
    // The shape SupabaseHubStore stamps after a healthy kernel + host refresh: the scoped
    // workspace is a limit-1 point read that the store excludes from saturation accounting.
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase", generatedAt: NOW, degraded: false,
      tables: [
        { table: "workspaces", ...workspaces, window: 1, countsAsSaturation: false },
        { table: "workspace_members", status: "complete", returned: dataset.members.length, window: 500 },
        { table: "agent_identities", status: "complete", returned: dataset.actors.length, window: 500 },
        { table: "hook_events", status: "complete", returned: 2, window: 500 }
      ]
    });
  }

  it("does not read the one-row workspace point lookup as a truncated identity table", () => {
    const dataset = isolatedOutcomeDataset();
    identityHydration(dataset, { status: "windowed", returned: 1 });
    const result = contract(dataset, "identity_security");
    expect(result).toMatchObject({
      coverage: "retained_snapshot", successCount: 1, failureCount: 1, sampleCount: 2, successRate: 0.5,
      denominator: { unknownRecordCount: 0 },
      evidenceDetails: { current_owner_bound: 1, missing_current_actor: 1 }
    });
    expect(result.measurementGaps.map((gap) => gap.code)).not.toContain("incomplete_hydration");
  });

  it("withholds identity numbers when a hydrating backend retained no scoped workspace row", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.workspaces = dataset.workspaces.filter((workspace) => workspace.id !== SCOPE.workspaceId);
    identityHydration(dataset, { status: "empty", returned: 0 });
    const result = contract(dataset, "identity_security");
    // The owner binding was not read: a missing binding is unknown, never an observed failure.
    expect(result).toMatchObject({
      coverage: "known_partial", successCount: null, failureCount: null, sampleCount: null, successRate: null,
      observed: { failureCount: 0 }
    });
    expect(result.denominator.unknownRecordCount).toBeGreaterThanOrEqual(1);
    expect(result.measurementGap).toContain("scoped workspaces row is not retained");
  });

  it("preserves the delegation retention refusal and exact time-window boundaries", () => {
    const dataset = isolatedOutcomeDataset();
    for (const [id, completedAt] of [
      ["boundary", "2026-07-07T15:00:00+03:00"],
      ["too-old", "2026-07-07T11:59:59.999Z"],
      ["future", "2026-07-14T12:00:00.001Z"]
    ]) dataset.delegationRecords.push({
      id: id!, ...SCOPE, taskId: id!, actorId: "agent_codex", status: "succeeded", instructions: "task",
      safeContext: {}, createdAt: completedAt!, updatedAt: completedAt!, completedAt
    });
    expect(contract(dataset, "delegation")).toMatchObject({ successCount: 1, sampleCount: 1 });
    markDelegationHydrationCutoff(dataset, "2026-07-07T12:00:00.000Z");
    expect(contract(dataset, "delegation", 8)).toMatchObject({
      successCount: null, failureCount: null, sampleCount: null, successRate: null,
      measurementGap: expect.stringMatching(/requested 8d.*starts before.*2026-07-07T12:00:00.000Z.*refusing a partial count/)
    });
  });

  it("keeps the legacy delegation-retention package export without overriding an exact cutoff", () => {
    expect(markDelegationHydrationRetentionFromRoot).toBe(markDelegationHydrationRetention);
    const legacyDataset = isolatedOutcomeDataset();
    markDelegationHydrationRetentionFromRoot(legacyDataset, 2 * 24 * 60 * 60 * 1000);
    expect(contract(legacyDataset, "delegation", 3)).toMatchObject({
      coverage: "known_partial", successRate: null,
      measurementGap: expect.stringContaining("delegation-record cutoff")
    });
    expect(() => markDelegationHydrationRetentionFromRoot(legacyDataset, 0)).toThrow(/positive finite duration/);

    const exactDataset = isolatedOutcomeDataset();
    markDelegationHydrationCutoff(exactDataset, "2026-07-11T12:00:00.000Z");
    markDelegationHydrationRetentionFromRoot(exactDataset, 24 * 60 * 60 * 1000);
    expect(contract(exactDataset, "delegation", 3)).toMatchObject({
      coverage: "retained_snapshot", successRate: null
    });
  });

  it("writes companion count rows only for capabilities that have source records", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.workflowTasks = [{
      id: "schedule-ok", ...SCOPE, kind: "scheduled-run", status: "succeeded", title: "nightly", actorId: "agent_codex",
      safeInput: {}, sourceReceiptIds: [], createdAt: NOW, updatedAt: NOW, completedAt: NOW
    }];
    const batch = buildMetricSnapshotBatch({ snapshot: () => dataset }, SCOPE, { now: NOW });
    const companions = batch.rows.filter((item) => /^capability\.[a-z_]+\.(observed_|record_count|unknown_record_count|excluded_record_count)/.test(item.metricKey));
    expect(companions.map((item) => item.metricKey).sort()).toEqual([
      "capability.operations_schedule.excluded_record_count",
      "capability.operations_schedule.observed_failure_count",
      "capability.operations_schedule.observed_success_count",
      "capability.operations_schedule.record_count",
      "capability.operations_schedule.unknown_record_count"
    ]);
    // An empty capability still says so once, through its sample count.
    expect(batch.rows.find((item) => item.metricKey === "capability.delegation.sample_count")?.value).toBe(0);
  });

  it("refuses a scheduled-task window beyond the settled-task read floor and keeps what was observed", () => {
    const dataset = isolatedOutcomeDataset();
    dataset.workflowTasks = [{
      id: "schedule-ok", ...SCOPE, kind: "scheduled-run", status: "succeeded", title: "nightly", actorId: "agent_codex",
      safeInput: {}, sourceReceiptIds: [], createdAt: NOW, updatedAt: NOW, completedAt: NOW
    }];
    // A store that holds the whole relation marks nothing and reports the window as retained.
    expect(contract(dataset, "operations_schedule")).toMatchObject({ coverage: "retained_snapshot", successCount: 1, successRate: 1 });
    markSettledTaskHydrationCutoff(dataset, "2026-07-12T12:00:00.000Z");
    expect(contract(dataset, "operations_schedule", 2)).toMatchObject({ coverage: "retained_snapshot", successCount: 1, successRate: 1 });
    const refused = contract(dataset, "operations_schedule", 3);
    expect(refused).toMatchObject({
      coverage: "known_partial", successCount: null, failureCount: null, sampleCount: null, successRate: null,
      observed: { successCount: 1, sampleCount: 1 },
      measurementGap: expect.stringMatching(/requested 3d.*starts before the hydrated settled-task cutoff.*refusing a partial count/)
    });
    // The refusal reaches the durable series: no rate row, and the skip reason names the floor.
    const batch = buildMetricSnapshotBatch({ snapshot: () => dataset }, SCOPE, { now: NOW, windowDays: 3 });
    expect(batch.rows.some((item) => item.metricKey === "capability.operations_schedule.success_rate")).toBe(false);
    expect(batch.skipped).toContainEqual(expect.objectContaining({
      metricKey: "capability.operations_schedule.success_rate",
      dims: expect.objectContaining({ coverage: "known_partial" }),
      reason: expect.stringMatching(/settled-task cutoff/)
    }));
    expect(() => markSettledTaskHydrationCutoff(dataset, "not-a-date")).toThrow(/valid timestamp/);
  });
});
