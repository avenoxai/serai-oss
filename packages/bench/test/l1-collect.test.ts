import { describe, expect, it } from "vitest";
import type {
  BenchTraceRecord,
  RetrievalUsageRecord,
  SkillUsageRecord,
  ToolCallReceipt
} from "@serai/core";
import { buildSessionBundle, type BenchSessionSource } from "../src/l1-collect.js";
import { computeL1Metrics } from "../src/l1.js";

function retrievalTrace(id: string, sessionRef: string, at: string): BenchTraceRecord {
  return {
    id,
    at,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    sessionRef,
    decisionKind: "retrieval.rank",
    inputsRef: {},
    timingMs: 1,
    tuningVersion: "default",
    codeVersion: "test",
    payload: {
      kind: "retrieval.rank",
      arm: "in-memory",
      queryHash: "q",
      sourceWeights: {},
      pureSemantic: false,
      exactMatch: false,
      appliedResourceLinkCount: 0,
      candidates: [
        { recordId: "retr_doc_a", sourceId: "doc_a", sourceKind: "docs", lexicalScore: 0, semanticScore: 0, exactMatch: false, fusedScore: 0, finalScore: 0, selected: true },
        { recordId: "retr_doc_b", sourceId: "doc_b", sourceKind: "docs", lexicalScore: 0, semanticScore: 0, exactMatch: false, fusedScore: 0, finalScore: 0, selected: true }
      ]
    }
  };
}

function usage(sourceId: string, lastUsedAt: string): RetrievalUsageRecord {
  return {
    id: `usage_${sourceId}_${lastUsedAt}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "docs",
    sourceId,
    useCount: 1,
    lastUsedAt,
    createdAt: "2026-06-12T00:00:00.000Z",
    updatedAt: lastUsedAt
  };
}

function skillUsage(name: string, lastUsedAt: string): SkillUsageRecord {
  return {
    id: `skill_usage_${name}_${lastUsedAt}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    skillId: `skill_${name}`,
    name,
    origin: "agent",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 1,
    patchCount: 0,
    outcomes: { helped: 1, neutral: 0, misled: 0, stale: 0 },
    createdAt: "2026-06-12T00:00:00.000Z",
    updatedAt: lastUsedAt,
    lastUsedAt
  };
}

function receipt(status: ToolCallReceipt["status"], at: string): ToolCallReceipt {
  return {
    id: `receipt_${status}_${at}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: "in",
    outputHash: "out",
    status,
    startedAt: at,
    completedAt: at
  };
}

function source(input: {
  traces: BenchTraceRecord[];
  retrievalUsage?: RetrievalUsageRecord[];
  skillUsage?: SkillUsageRecord[];
  receipts?: ToolCallReceipt[];
}): BenchSessionSource {
  return {
    async listBenchTraces(query) {
      // Mirror a real store: filter by workspace + optional sessionRef + since.
      return input.traces.filter(
        (trace) =>
          trace.workspaceId === query.workspaceId &&
          (query.sessionRef === undefined || trace.sessionRef === query.sessionRef) &&
          (query.since === undefined || trace.at >= query.since)
      );
    },
    retrievalUsage: () => input.retrievalUsage ?? [],
    skillUsage: () => input.skillUsage ?? [],
    receipts: () => input.receipts ?? []
  };
}

describe("buildSessionBundle", () => {
  it("groups one session's traces by sessionRef and excludes other sessions", async () => {
    const src = source({
      traces: [
        retrievalTrace("r_s1_0", "s1", "2026-06-12T00:00:00.000Z"),
        retrievalTrace("r_s2_0", "s2", "2026-06-12T00:00:30.000Z"),
        retrievalTrace("r_s1_1", "s1", "2026-06-12T00:01:00.000Z")
      ]
    });

    const bundle = await buildSessionBundle(src, { workspaceId: "ws_demo", sessionRef: "s1" });

    expect(bundle.sessionRef).toBe("s1");
    expect(bundle.traces.map((trace) => trace.id)).toEqual(["r_s1_0", "r_s1_1"]);
  });

  it("scopes usage/skill/receipts to the session's trace window and feeds computeL1Metrics", async () => {
    const src = source({
      // The session spans 00:00:00 → 00:01:00; usage/receipts happen within it.
      traces: [
        retrievalTrace("r_s1_0", "s1", "2026-06-12T00:00:00.000Z"),
        retrievalTrace("r_s1_1", "s1", "2026-06-12T00:01:00.000Z")
      ],
      retrievalUsage: [
        usage("doc_a", "2026-06-12T00:00:30.000Z"), // in window → doc_a counts as used
        usage("doc_b", "2026-06-12T01:00:00.000Z") // outside window → dropped, so doc_b is "never used"
      ],
      skillUsage: [skillUsage("suite-author", "2026-06-12T00:00:10.000Z")],
      receipts: [
        receipt("failed", "2026-06-12T00:00:20.000Z"), // in window
        receipt("failed", "2026-06-12T05:00:00.000Z") // outside window → excluded
      ]
    });

    const bundle = await buildSessionBundle(src, { workspaceId: "ws_demo", sessionRef: "s1" });

    expect(bundle.retrievalUsage.map((record) => record.sourceId)).toEqual(["doc_a"]);
    expect(bundle.receipts).toHaveLength(1);

    // The previously-unreachable metric now runs on a store-shaped bundle: doc_a used,
    // doc_b selected-but-unused → neverUsedRate = 1/2.
    const metrics = computeL1Metrics(bundle);
    expect(metrics.neverUsedRate).toBe(1 / 2);
    expect(metrics.counts.neverUsedNumerator).toBe(1);
    expect(metrics.counts.neverUsedDenominator).toBe(2);
  });

  it("honors explicit since/until window bounds over the trace span", async () => {
    const src = source({
      traces: [retrievalTrace("r_s1_0", "s1", "2026-06-12T00:00:00.000Z")],
      receipts: [receipt("failed", "2026-06-11T23:00:00.000Z"), receipt("failed", "2026-06-12T00:30:00.000Z")]
    });

    const bundle = await buildSessionBundle(src, {
      workspaceId: "ws_demo",
      sessionRef: "s1",
      since: "2026-06-11T22:00:00.000Z",
      until: "2026-06-12T01:00:00.000Z"
    });

    // Both receipts fall inside the explicit [since, until] window.
    expect(bundle.receipts).toHaveLength(2);
  });

  it("returns an empty bundle when no trace matches the sessionRef and no bounds are given", async () => {
    const src = source({
      // Every trace belongs to s2; the queried session s1 has none.
      traces: [retrievalTrace("r_s2_0", "s2", "2026-06-12T00:00:00.000Z")],
      retrievalUsage: [usage("doc_a", "2026-06-12T00:00:30.000Z")],
      skillUsage: [skillUsage("suite-author", "2026-06-12T00:00:10.000Z")],
      receipts: [receipt("failed", "2026-06-12T00:00:20.000Z")]
    });

    const bundle = await buildSessionBundle(src, { workspaceId: "ws_demo", sessionRef: "s1" });

    // No trace span and no explicit window → nothing to scope, so the bundle is empty
    // rather than absorbing every unrelated usage/skill/receipt record in scope.
    expect(bundle.traces).toEqual([]);
    expect(bundle.retrievalUsage).toEqual([]);
    expect(bundle.skillUsage).toEqual([]);
    expect(bundle.receipts).toEqual([]);
  });

  it("still honors explicit bounds when no trace matches the sessionRef", async () => {
    const src = source({
      traces: [retrievalTrace("r_s2_0", "s2", "2026-06-12T00:00:00.000Z")],
      receipts: [
        receipt("failed", "2026-06-12T00:30:00.000Z"), // inside the explicit window
        receipt("failed", "2026-06-12T05:00:00.000Z") // outside → excluded
      ]
    });

    const bundle = await buildSessionBundle(src, {
      workspaceId: "ws_demo",
      sessionRef: "s1",
      since: "2026-06-12T00:00:00.000Z",
      until: "2026-06-12T01:00:00.000Z"
    });

    // Zero matching traces, but the operator's explicit window is still authoritative.
    expect(bundle.traces).toEqual([]);
    expect(bundle.receipts).toHaveLength(1);
  });
});
