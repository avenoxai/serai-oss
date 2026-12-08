import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createBufferingBenchTraceCollector,
  createNoopBenchTraceCollector,
  type BenchTraceCollector,
  type BenchTraceRecord
} from "../src/bench-trace/index.js";
import { buildContextBundle, buildContextFrame, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import {
  buildSearchableRecords,
  clearRetrievalCache,
  retrieveForContext,
  retrieveForContextFromSqlRows
} from "../src/retrieval/index.js";
import type { ContextBundleInput, HubDataset } from "../src/types.js";

const NOW = new Date("2026-05-20T12:00:00.000Z");
const SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

const baseInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex"
} as const satisfies Pick<ContextBundleInput, "workspaceId" | "projectId" | "actorId" | "surface">;

function collector(): BenchTraceCollector {
  let next = 0;
  return createBufferingBenchTraceCollector({
    idFactory: () => `00000000-0000-4000-8000-${String(next++).padStart(12, "0")}`
  });
}

function payloads(records: BenchTraceRecord[]) {
  return records.map((record) => record.payload);
}

function byKind(records: BenchTraceRecord[]) {
  return records.reduce<Record<string, number>>((counts, record) => {
    counts[record.decisionKind] = (counts[record.decisionKind] ?? 0) + 1;
    return counts;
  }, {});
}

function normalizeDrafts(records: BenchTraceRecord[]) {
  return records.map((record) => ({
    ...record,
    timingMs: 0
  }));
}

function frameInput(extra: Partial<ContextBundleInput> = {}): ContextBundleInput {
  return {
    ...baseInput,
    task: "serai governed session skill forge diagnostics context",
    budget: { tier: "custom", maxItems: 1, maxTokens: 1_500, perSourceSoftCap: 1, budgetMode: "wire" },
    forceRefresh: true,
    ...extra
  };
}

describe("bench trace capture instrumentation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    clearRetrievalCache();
  });

  afterEach(() => {
    clearRetrievalCache();
    vi.useRealTimers();
  });

  it("emits each capture family once with well-formed payloads", () => {
    const dataset = createDemoDataset();
    const traces = collector();

    buildContextFrame(dataset, frameInput(), traces);
    evaluateHookEvent(dataset, {
      ...baseInput,
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      toolInput: { branch: "main" }
    }, { benchTrace: traces });

    const records = traces.drain();
    expect(byKind(records)).toMatchObject({
      "retrieval.rank": 1,
      "hints.skills": 1,
      "hints.tools": 1,
      "frame.compile": 1,
      "hook.decision": 1
    });

    const retrieval = payloads(records).find((payload) => payload.kind === "retrieval.rank");
    expect(retrieval).toMatchObject({ kind: "retrieval.rank", arm: "in-memory", cacheStatus: "bypass" });
    if (!retrieval || retrieval.kind !== "retrieval.rank") throw new Error("missing retrieval trace");
    expect(retrieval.queryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(retrieval.retrievalReceiptId).toMatch(/^retrieval_/);
    expect(retrieval.candidates.some((candidate) => candidate.selected)).toBe(true);
    expect(retrieval.candidates.some((candidate) => !candidate.selected && candidate.dropReason)).toBe(true);
    for (const candidate of retrieval.candidates) {
      expect(candidate.recordId).toBeTruthy();
      expect(candidate.sourceKind).toBeTruthy();
      expect(candidate.sourceId).toBeTruthy();
      expect(typeof candidate.lexicalScore).toBe("number");
      expect(typeof candidate.semanticScore).toBe("number");
      expect(typeof candidate.fusedScore).toBe("number");
      expect(typeof candidate.finalScore).toBe("number");
      if (candidate.selected) expect(candidate.dropReason).toBeUndefined();
    }

    const skillHints = payloads(records).find((payload) => payload.kind === "hints.skills");
    expect(skillHints).toMatchObject({ kind: "hints.skills", limit: 3, floor: 1 });
    if (!skillHints || skillHints.kind !== "hints.skills") throw new Error("missing skill hint trace");
    expect(skillHints.candidates.length).toBeGreaterThan(0);
    expect(skillHints.candidates.some((candidate) => candidate.selected)).toBe(true);
    expect(skillHints.candidates[0]).toMatchObject({
      id: expect.any(String),
      ref: expect.any(String),
      totalScore: expect.any(Number),
      selected: expect.any(Boolean)
    });
    // F-BENCH-SKILL-HINT-TRACE-OMITS-RETRIEVAL: the skill-hint trace must surface the semantic
    // signal (raw score + the normalized weight folded into rawRelevance) so a trace can
    // attribute a selection — and its "retrieval-match" why — to retrieval vs task/intent/goal.
    for (const candidate of skillHints.candidates) {
      expect(typeof candidate.retrievalScore).toBe("number");
      expect(typeof candidate.retrievalWeight).toBe("number");
    }
    expect(JSON.stringify(skillHints)).not.toContain("description");

    const toolHints = payloads(records).find((payload) => payload.kind === "hints.tools");
    expect(toolHints).toMatchObject({ kind: "hints.tools", limit: 8 });
    if (!toolHints || toolHints.kind !== "hints.tools") throw new Error("missing tool hint trace");
    expect(toolHints.candidates.length).toBeGreaterThan(0);
    expect(toolHints.candidates[0]).toMatchObject({
      ref: expect.any(String),
      retrievalScore: expect.any(Number),
      riskPenalty: expect.any(Number),
      totalScore: expect.any(Number)
    });
    expect(JSON.stringify(toolHints)).not.toContain("description");

    const frame = payloads(records).find((payload) => payload.kind === "frame.compile");
    expect(frame).toMatchObject({
      kind: "frame.compile",
      contractHash: expect.any(String),
      stateHash: expect.any(String),
      contextSnapshotId: expect.any(String),
      contextRenderId: expect.any(String),
      retrievalReceiptId: expect.any(String),
      renderedFrameHash: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
    if (!frame || frame.kind !== "frame.compile") throw new Error("missing frame trace");
    expect(frame.collections.length).toBeGreaterThan(0);
    expect(frame.collections[0]).toMatchObject({
      name: expect.any(String),
      returnedIds: expect.any(Array),
      head: expect.any(String),
      total: expect.any(Number),
      returned: expect.any(Number),
      truncated: expect.any(Boolean),
      limit: expect.any(Number)
    });

    const hook = payloads(records).find((payload) => payload.kind === "hook.decision");
    expect(hook).toMatchObject({
      kind: "hook.decision",
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      inputEnvelopeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      toolInputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      decision: "needs_approval",
      requiredAction: "request_approval",
      branch: "pretool.needs-approval",
      receiptId: expect.any(String),
      hookEventId: expect.any(String)
    });
  });

  it("emits SQL retrieval rank traces from materialized rows", () => {
    const dataset = createDemoDataset();
    const traces = collector();
    const [record] = buildSearchableRecords(dataset, frameInput(), NOW);
    if (!record) throw new Error("missing searchable record");

    retrieveForContextFromSqlRows(dataset, frameInput({ forceRefresh: true }), [{
      id: "00000000-0000-4000-8000-000000000001",
      source_kind: record.sourceKind,
      source_metadata: { retrievalRecordId: record.id },
      lexical_score: 0.25,
      semantic_score: 0.75,
      semantic_rrf: 0.01,
      exact_score: 0,
      fused_relevance: 0.12,
      pure_semantic_escape: false
    }], NOW, traces);

    const [trace] = traces.drain();
    expect(trace?.decisionKind).toBe("retrieval.rank");
    expect(trace?.payload).toMatchObject({
      kind: "retrieval.rank",
      arm: "sql",
      cacheStatus: "bypass",
      candidates: [
        expect.objectContaining({
          recordId: record.id,
          selected: true,
          lexicalScore: 0.25,
          semanticScore: 0.75,
          fusedScore: 0.12
        })
      ]
    });
  });

  it("emits cache-hit retrieval traces with selected candidates only", () => {
    const dataset = createDemoDataset();
    const input = frameInput({ forceRefresh: false, budget: { tier: "high", maxItems: 5, maxTokens: 4_000 } });
    const first = retrieveForContext(dataset, input, NOW);
    expect(first.summary.cacheStatus).toBe("miss");

    const traces = collector();
    const second = retrieveForContext(dataset, input, NOW, traces);
    expect(second.summary.cacheStatus).toBe("hit");

    const [trace] = traces.drain();
    expect(trace?.payload).toMatchObject({ kind: "retrieval.rank", cacheStatus: "hit" });
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing cache-hit trace");
    expect(trace.payload.candidates).toHaveLength(second.items.length);
    expect(trace.payload.candidates.every((candidate) => candidate.selected && !candidate.dropReason)).toBe(true);
  });

  it("keeps frame bytes identical with capture disabled or enabled", () => {
    const input = frameInput({ forceRefresh: true });
    const noop = createNoopBenchTraceCollector();
    const withoutBundle = buildContextBundle(createDemoDataset(), input, {}, noop);
    const withoutCapture = buildContextFrameFromBundle(withoutBundle, input, noop);
    const traces = collector();
    const withBundle = buildContextBundle(createDemoDataset(), input, {}, traces);
    const withCapture = buildContextFrameFromBundle(withBundle, input, traces);

    expect(withBundle.contextRenderId).toBe(withoutBundle.contextRenderId);
    expect(withCapture.stateHash).toBe(withoutCapture.stateHash);
    expect(JSON.stringify(withCapture)).toBe(JSON.stringify(withoutCapture));
    expect(traces.drain().length).toBeGreaterThan(0);
  });

  it("emits deterministic drafts for identical frame builds modulo timingMs", () => {
    const firstCollector = collector();
    buildContextFrame(createDemoDataset(), frameInput({ forceRefresh: true }), firstCollector);
    const first = normalizeDrafts(firstCollector.drain());

    const secondCollector = collector();
    buildContextFrame(createDemoDataset(), frameInput({ forceRefresh: true }), secondCollector);
    const second = normalizeDrafts(secondCollector.drain());

    expect(second).toEqual(first);
  });

  it("does not leak secret-shaped values from retrieval bodies or hook inputs", () => {
    const dataset: HubDataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_secret_trace_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "bench.secret",
      subject: "secret trace probe",
      content: `This body contains ${SECRET} and must never enter bench traces.`,
      source: "human",
      confidence: 1,
      createdAt: NOW.toISOString()
    });
    const traces = collector();

    retrieveForContext(dataset, frameInput({
      taskHint: "secret trace probe",
      forceRefresh: true,
      budget: { tier: "high", maxItems: 10, maxTokens: 6_000 }
    }), NOW, traces);
    evaluateHookEvent(dataset, {
      ...baseInput,
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      toolInput: { token: SECRET, branch: "main" }
    }, { benchTrace: traces });

    expect(JSON.stringify(traces.drain())).not.toContain(SECRET);
  });

  it("noop collector emits nothing", () => {
    const noop = createNoopBenchTraceCollector();
    buildContextFrame(createDemoDataset(), frameInput({ forceRefresh: true }), noop);
    evaluateHookEvent(createDemoDataset(), {
      ...baseInput,
      eventName: "PreToolUse",
      toolName: "github.push_branch"
    }, { benchTrace: noop });

    expect(noop.drain()).toEqual([]);
  });
});
