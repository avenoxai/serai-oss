import { describe, expect, it } from "vitest";
import type {
  BenchContextContributionPayload,
  BenchFrameCompilePayload,
  BenchHintCandidate,
  BenchHintsPayload,
  BenchHookDecisionPayload,
  BenchRankedCandidate,
  BenchRetrievalRankPayload,
  BenchTraceDecisionKind,
  BenchTracePayload,
  BenchTraceRecord
} from "@serai/core";
import { replayTrace, replayTraces } from "../src/replay/index.js";

const at = "2026-06-12T00:00:00.000Z";

function trace<TPayload extends BenchTracePayload>(
  decisionKind: BenchTraceDecisionKind,
  payload: TPayload,
  id = `${decisionKind}-trace`
): BenchTraceRecord {
  return {
    id,
    at,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionRef: "session_replay_test",
    decisionKind,
    inputsRef: {},
    payload,
    timingMs: 1,
    tuningVersion: "default",
    codeVersion: "test"
  };
}

function ranked(overrides: Partial<BenchRankedCandidate> & Pick<BenchRankedCandidate, "recordId" | "finalScore" | "selected">): BenchRankedCandidate {
  const { finalScore, ...rest } = overrides;
  return {
    sourceKind: "docs",
    sourceId: overrides.recordId,
    lexicalScore: 0,
    semanticScore: 0,
    exactMatch: false,
    fusedScore: finalScore,
    finalScore,
    ...rest
  };
}

function retrievalPayload(candidates: BenchRankedCandidate[], overrides: Partial<BenchRetrievalRankPayload> = {}): BenchRetrievalRankPayload {
  return {
    kind: "retrieval.rank",
    arm: "in-memory",
    queryHash: "sha256:test-query",
    cacheStatus: "miss",
    maxItems: 2,
    sourceWeights: {},
    pureSemantic: false,
    exactMatch: false,
    appliedResourceLinkCount: 0,
    candidates,
    ...overrides
  };
}

function hint(overrides: Partial<BenchHintCandidate> & Pick<BenchHintCandidate, "id" | "ref" | "totalScore" | "selected">): BenchHintCandidate {
  return {
    ...overrides
  };
}

function hintsPayload(kind: "hints.skills" | "hints.tools", candidates: BenchHintCandidate[], overrides: Partial<BenchHintsPayload> = {}): BenchHintsPayload {
  return {
    kind,
    limit: 2,
    floor: 5,
    candidates,
    ...overrides
  };
}

function framePayload(overrides: Partial<BenchFrameCompilePayload> = {}): BenchFrameCompilePayload {
  return {
    kind: "frame.compile",
    options: { maxFrameTokens: 101 },
    contractHash: "contract_hash",
    stateHash: "state_hash",
    contextSnapshotId: "snapshot_id",
    collections: [
      {
        name: "retrieval",
        returnedIds: ["a", "b"],
        head: "head_hash",
        total: 3,
        returned: 2,
        truncated: true,
        limit: 2
      }
    ],
    estimatedTokens: { total: 100, bySection: { retrieval: 50, skills: 49 } },
    overBudget: false,
    ...overrides
  };
}

describe("replayTrace retrieval.rank", () => {
  it("replays exact rank and maxItems selection", () => {
    const outcome = replayTrace(trace("retrieval.rank", retrievalPayload([
      ranked({ recordId: "exact", sourceId: "exact", exactMatch: true, finalScore: 0.2, selected: true }),
      ranked({ recordId: "semantic", finalScore: 0.9, selected: true }),
      ranked({ recordId: "low", finalScore: 0.1, selected: false })
    ])));

    expect(outcome.fidelity).toBe("exact");
    expect(outcome.diffs).toEqual([]);
  });

  it("reports divergent selected flags", () => {
    const outcome = replayTrace(trace("retrieval.rank", retrievalPayload([
      ranked({ recordId: "exact", sourceId: "exact", exactMatch: true, finalScore: 0.2, selected: true }),
      ranked({ recordId: "semantic", finalScore: 0.9, selected: false }),
      ranked({ recordId: "low", finalScore: 0.1, selected: true })
    ])));

    expect(outcome.fidelity).toBe("divergent");
    expect(outcome.diffs.map((diff) => diff.path)).toContain("payload.candidates.selected[0:0.9]");
  });

  it("ignores ordering inside tied score groups and reports the tie", () => {
    const outcome = replayTrace(trace("retrieval.rank", retrievalPayload([
      ranked({ recordId: "tie_b", finalScore: 0.8, selected: true }),
      ranked({ recordId: "tie_a", finalScore: 0.8, selected: true }),
      ranked({ recordId: "tail", finalScore: 0.1, selected: false })
    ])));

    expect(outcome.fidelity).toBe("exact");
    expect(outcome.tieGroups).toEqual([["tie_b", "tie_a"]]);
  });

  it("treats membership changes inside a tie group as divergent", () => {
    const outcome = replayTrace(trace("retrieval.rank", retrievalPayload([
      ranked({ recordId: "tie_a", finalScore: 0.8, selected: true }),
      ranked({ recordId: "tie_b", finalScore: 0.8, selected: false }),
      ranked({ recordId: "tail", finalScore: 0.1, selected: true })
    ])));

    expect(outcome.fidelity).toBe("divergent");
    expect(outcome.diffs.map((diff) => diff.path)).toContain("payload.candidates.selected[0:0.8]");
  });

  it("walks token budgets and skips later candidates that do not fit", () => {
    const outcome = replayTrace(trace("retrieval.rank", retrievalPayload([
      ranked({ recordId: "fits_first", finalScore: 0.9, selected: true, estimatedTokens: 4 }),
      ranked({ recordId: "too_large", finalScore: 0.8, selected: false, estimatedTokens: 10 }),
      ranked({ recordId: "fits_later", finalScore: 0.7, selected: true, estimatedTokens: 3 })
    ], { tokenBudget: 7, maxItems: 3 })));

    expect(outcome.fidelity).toBe("exact");
  });

  it("marks token-budget traces without estimatedTokens as unreplayable", () => {
    const outcome = replayTrace(trace("retrieval.rank", retrievalPayload([
      ranked({ recordId: "missing_tokens", finalScore: 0.9, selected: true }),
      ranked({ recordId: "fits_later", finalScore: 0.7, selected: false, estimatedTokens: 3 })
    ], { tokenBudget: 7 })));

    expect(outcome.fidelity).toBe("unreplayable");
    expect(outcome.notes?.join(" ")).toMatch(/missing estimatedTokens/i);
  });

  it("marks cache-hit rank traces as unreplayable", () => {
    const outcome = replayTrace(trace("retrieval.rank", retrievalPayload([
      ranked({ recordId: "cached", finalScore: 0.9, selected: true })
    ], { cacheStatus: "hit" })));

    expect(outcome.fidelity).toBe("unreplayable");
    expect(outcome.notes?.join(" ")).toMatch(/cache-hit: ranking did not run/i);
  });
});

describe("replayTrace hints", () => {
  it.each(["hints.skills", "hints.tools"] as const)("replays exact %s floor and limit selection", (kind) => {
    const outcome = replayTrace(trace(kind, hintsPayload(kind, [
      hint({ id: "a", ref: "a", totalScore: 10, selected: true }),
      hint({ id: "b", ref: "b", totalScore: 9, selected: true }),
      hint({ id: "c", ref: "c", totalScore: 4, selected: false })
    ])));

    expect(outcome.fidelity).toBe("exact");
  });

  it("reports divergent hint selected flags", () => {
    const outcome = replayTrace(trace("hints.skills", hintsPayload("hints.skills", [
      hint({ id: "a", ref: "a", totalScore: 10, selected: true }),
      hint({ id: "b", ref: "b", totalScore: 9, selected: false }),
      hint({ id: "c", ref: "c", totalScore: 4, selected: true })
    ])));

    expect(outcome.fidelity).toBe("divergent");
    expect(outcome.diffs.map((diff) => diff.path)).toContain("payload.candidates.selected[9]");
  });

  it("ignores ordering inside tied hint score groups", () => {
    const outcome = replayTrace(trace("hints.skills", hintsPayload("hints.skills", [
      hint({ id: "b", ref: "b", totalScore: 10, selected: true }),
      hint({ id: "a", ref: "a", totalScore: 10, selected: true }),
      hint({ id: "c", ref: "c", totalScore: 1, selected: false })
    ], { floor: 0 })));

    expect(outcome.fidelity).toBe("exact");
    expect(outcome.tieGroups).toEqual([["b", "a"]]);
  });

  it("treats membership changes inside tied hint groups as divergent", () => {
    const outcome = replayTrace(trace("hints.tools", hintsPayload("hints.tools", [
      hint({ id: "a", ref: "a", totalScore: 10, selected: true }),
      hint({ id: "b", ref: "b", totalScore: 10, selected: false }),
      hint({ id: "c", ref: "c", totalScore: 1, selected: true })
    ], { floor: 0 })));

    expect(outcome.fidelity).toBe("divergent");
    expect(outcome.diffs.map((diff) => diff.path)).toContain("payload.candidates.selected[10]");
  });
});

describe("replayTrace frame.compile", () => {
  it("passes internally consistent frame manifests", () => {
    const outcome = replayTrace(trace("frame.compile", framePayload()));

    expect(outcome.mode).toBe("invariant-check");
    expect(outcome.fidelity).toBe("exact");
  });

  it.each([
    {
      name: "returned count",
      payload: framePayload({ collections: [{ ...framePayload().collections[0]!, returned: 1 }] }),
      path: "payload.collections[0].returned"
    },
    {
      name: "returned limit",
      payload: framePayload({ collections: [{ ...framePayload().collections[0]!, returnedIds: ["a", "b", "c"], returned: 3, limit: 2 }] }),
      path: "payload.collections[0].limit"
    },
    {
      name: "truncated flag",
      payload: framePayload({ collections: [{ ...framePayload().collections[0]!, truncated: false }] }),
      path: "payload.collections[0].truncated"
    },
    {
      name: "estimated token sum",
      payload: framePayload({ estimatedTokens: { total: 100, bySection: { retrieval: 50, skills: 30 } } }),
      path: "payload.estimatedTokens.total"
    },
    {
      name: "overBudget flag",
      payload: framePayload({ estimatedTokens: { total: 102, bySection: { retrieval: 51, skills: 51 } }, overBudget: false }),
      path: "payload.overBudget"
    }
  ])("reports violated invariant: $name", ({ payload, path }) => {
    const outcome = replayTrace(trace("frame.compile", payload));

    expect(outcome.fidelity).toBe("divergent");
    expect(outcome.diffs.map((diff) => diff.path)).toContain(path);
  });
});

describe("replayTrace hook.decision", () => {
  it("marks hook replay as unreplayable in v1", () => {
    const payload: BenchHookDecisionPayload = {
      kind: "hook.decision",
      eventName: "PreToolUse",
      inputEnvelopeHash: "hash",
      decision: "allow",
      reason: "test",
      branch: "pretool.policy-allow"
    };
    const outcome = replayTrace(trace("hook.decision", payload));

    expect(outcome.fidelity).toBe("unreplayable");
    expect(outcome.notes?.join(" ")).toMatch(/policy re-evaluation requires full policy snapshot/i);
  });
});

describe("replayTraces", () => {
  it("counts contribution measurements without inventing replayable inputs", () => {
    const payload: BenchContextContributionPayload = {
      kind: "context.contribution",
      emissionId: "emission-test",
      profileId: "filesystem-session-start-cold",
      contextEpoch: "epoch-test",
      contributionId: "contribution-test",
      contributionKind: "skill-hint",
      producer: "test-producer",
      channel: "hook.stdout",
      sourceRefHash: "test-source-ref-hash",
      sourceHash: "test-source-hash",
      disposition: "selected",
      survivingEntryIds: [],
      outputBytes: 12,
      rawTokens: 3,
      budgetDeltaR: 3,
      cacheClass: "volatile",
      repeatContent: false,
      cacheEligibility: "unknown",
      observedCache: "unknown",
      operationTimingMs: 1,
      coverageComplete: true
    };
    const contribution = trace("context.contribution", payload);
    const summary = replayTraces([contribution, trace("frame.compile", framePayload())]);

    expect(summary.total).toBe(2);
    expect(summary.byKind["context.contribution"]).toBe(1);
    expect(summary.byKind["frame.compile"]).toBe(1);
    expect(summary.byFidelity).toEqual({ exact: 1, divergent: 0, unreplayable: 1 });
    expect(summary.unreplayable).toEqual([{
      traceId: contribution.id,
      decisionKind: "context.contribution",
      mode: "invariant-check",
      fidelity: "unreplayable",
      diffs: [],
      notes: ["context.contribution is a delivered-payload measurement, not a re-decidable decision"]
    }]);
    expect(replayTraces([]).byKind["context.contribution"]).toBe(0);
  });

  it("summarizes outcomes by kind and fidelity", () => {
    const exact = trace("frame.compile", framePayload(), "frame_exact");
    const divergent = trace("frame.compile", framePayload({ collections: [{ ...framePayload().collections[0]!, truncated: false }] }), "frame_divergent");
    const unreplayable = trace("retrieval.rank", retrievalPayload([ranked({ recordId: "cached", finalScore: 1, selected: true })], { cacheStatus: "hit" }), "rank_unreplayable");

    const summary = replayTraces([exact, divergent, unreplayable]);

    expect(summary.total).toBe(3);
    expect(summary.byKind["frame.compile"]).toBe(2);
    expect(summary.byKind["retrieval.rank"]).toBe(1);
    expect(summary.byFidelity.exact).toBe(1);
    expect(summary.byFidelity.divergent).toBe(1);
    expect(summary.byFidelity.unreplayable).toBe(1);
    expect(summary.divergences.map((outcome) => outcome.traceId)).toEqual(["frame_divergent"]);
    expect(summary.unreplayable.map((outcome) => outcome.traceId)).toEqual(["rank_unreplayable"]);
  });
});
