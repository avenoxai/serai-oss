import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache, retrieveForContext } from "../src/retrieval.js";
import {
  buildRetrievalNegativeFeedbackIndex,
  RETRIEVAL_NEGATIVE_FEEDBACK_MAX_PENALTY,
  retrievalNegativeFeedbackPenalty,
  type RetrievalNegativeFeedbackSignal
} from "../src/retrieval/usage.js";
import type { HubDataset, MemoryRecord, ToolEnrichmentFeedback } from "../src/types.js";

const NOW = new Date("2026-07-16T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function memory(id: string, subject: string, content: string, namespace = "retrieval.feedback"): MemoryRecord {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace,
    subject,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  };
}

function addNegativeFeedback(dataset: HubDataset, target: MemoryRecord, count = 24): void {
  const feedback = Array.from({ length: count }, (_, index): ToolEnrichmentFeedback => ({
    id: `feedback_${target.id}_${index}`,
    workspaceId: target.workspaceId,
    projectId: target.projectId,
    scope: target.scope,
    actorId: "agent_codex",
    traceId: `trace_${target.id}_${index}`,
    verdict: "wrong",
    usedItems: [{ sourceKind: "memories", sourceId: target.id }],
    createdAt: NOW.toISOString()
  }));
  dataset.toolEnrichmentFeedback.push(...feedback);
}

function receiptItem(result: ReturnType<typeof retrieveForContext>, sourceId: string) {
  const items = result.receipt.metadata?.items as Array<{ sourceId: string; feedbackPenalty: number }>;
  return items.find((item) => item.sourceId === sourceId);
}

describe("negative retrieval feedback deranking", () => {
  it.each([
    ["wrong", "wrongCount", "lastWrongAt"],
    ["stale", "staleCount", "lastStaleAt"],
    ["misleading", "misleadingCount", "lastMisleadingAt"]
  ] as const)("retains exact negative feedback chronology for %s without changing counts", (outcome, countKey, timeKey) => {
    const latest = "2026-07-16T15:00:00.000000200+03:00";
    const signals: RetrievalNegativeFeedbackSignal[] = [
      "2026-07-16T12:00:00.000000100Z", latest,
      "2026-07-16T12:00:00.000000200Z", "2026-02-30T12:00:00Z"
    ].map((observedAt) => ({
      workspaceId: "ws_demo", projectId: "proj_serai", sourceKind: "memories",
      sourceId: "exact-feedback", outcome, observedAt
    }));
    const result = buildRetrievalNegativeFeedbackIndex(signals, "ws_demo", "proj_serai").get("memories:exact-feedback");
    expect(result?.workspace).toMatchObject({ [countKey]: 4, [timeKey]: latest });
    expect(result?.project).toMatchObject({ [countKey]: 4, [timeKey]: latest });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("folds wrong, stale, and misleading counters into a capped workspace prior plus project residual that decays", () => {
    const target = { sourceKind: "memories", sourceId: "subject-under-test" } as const;
    const signals: RetrievalNegativeFeedbackSignal[] = [
      { workspaceId: "ws_demo", projectId: "proj_serai", ...target, outcome: "wrong", observedAt: NOW.toISOString() },
      { workspaceId: "ws_demo", projectId: "proj_serai", ...target, outcome: "misleading", observedAt: NOW.toISOString() },
      { workspaceId: "ws_demo", projectId: "proj_other", ...target, outcome: "stale", observedAt: NOW.toISOString() }
    ];
    const localIndex = buildRetrievalNegativeFeedbackIndex(signals, "ws_demo", "proj_serai");
    const otherProjectIndex = buildRetrievalNegativeFeedbackIndex(signals, "ws_demo", "proj_unrelated");
    const counters = localIndex.get(`${target.sourceKind}:${target.sourceId}`);

    expect(counters?.workspace).toMatchObject({ wrongCount: 1, staleCount: 1, misleadingCount: 1 });
    expect(counters?.project).toMatchObject({ wrongCount: 1, staleCount: 0, misleadingCount: 1 });

    const fresh = retrievalNegativeFeedbackPenalty(localIndex, target, new Date());
    const workspacePriorOnly = retrievalNegativeFeedbackPenalty(otherProjectIndex, target, new Date());
    expect(fresh).toBeLessThan(workspacePriorOnly);
    expect(fresh).toBeGreaterThanOrEqual(1 - RETRIEVAL_NEGATIVE_FEEDBACK_MAX_PENALTY);
    expect(fresh).toBeLessThan(1);

    vi.setSystemTime(new Date(NOW.getTime() + 30 * DAY_MS));
    const aged = retrievalNegativeFeedbackPenalty(localIndex, target, new Date());
    expect(aged).toBeGreaterThan(fresh);
    expect(aged).toBeLessThan(1);
    expect(retrievalNegativeFeedbackPenalty(localIndex, target, new Date(), true)).toBe(1);
  });

  it("deranks negatively reviewed sources while preserving exact-anchor and policy/contract immunity", () => {
    const dataset = createDemoDataset();
    const penalized = memory(
      "memory_feedback_penalized",
      "violet deployment primary",
      "Violet deployment checklist verifies the production health endpoint before release."
    );
    const control = memory(
      "memory_feedback_control",
      "violet deployment alternate",
      "Violet deployment checklist verifies the production health endpoint before release."
    );
    const anchored = memory(
      "memory_feedback_anchor",
      "ZOR-4401 resolution",
      "ZOR-4401 resolves the violet deployment health failure by refreshing the readiness probe."
    );
    const contract = memory(
      "memory_feedback_contract",
      "approved routing contract",
      "Approved routing contract requires governed tools for production writes.",
      "policy.contract"
    );
    dataset.memories.push(penalized, control, anchored, contract);
    addNegativeFeedback(dataset, penalized);
    addNegativeFeedback(dataset, anchored);
    addNegativeFeedback(dataset, contract);

    const ordinary = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "violet deployment checklist production health endpoint",
      budget: { tier: "custom", maxItems: 40, maxTokens: 8_000, perSourceSoftCap: 1, budgetMode: "content" },
      forceRefresh: true
    }, NOW);
    const ordinaryScores = new Map(ordinary.items.map((item) => [item.sourceId, item.score]));
    expect(ordinaryScores.get(control.id)).toBeGreaterThan(ordinaryScores.get(penalized.id)!);
    expect(receiptItem(ordinary, penalized.id)?.feedbackPenalty).toBeLessThan(1);

    const exact = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "investigate ZOR-4401",
      forceRefresh: true
    }, NOW);
    expect(exact.items[0]?.sourceId).toBe(anchored.id);
    expect(receiptItem(exact, anchored.id)?.feedbackPenalty).toBe(1);

    const policy = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "approved routing contract governed tools production writes",
      forceRefresh: true
    }, NOW);
    expect(receiptItem(policy, contract.id)?.feedbackPenalty).toBe(1);
  });
});
