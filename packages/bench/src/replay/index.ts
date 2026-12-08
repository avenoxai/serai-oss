import type { BenchTraceDecisionKind, BenchTraceRecord } from "@serai/core";
import { replayFrameCompile, replayHookDecision } from "./frame.js";
import { replayHints } from "./hints.js";
import { replayRetrievalRank } from "./rank.js";
import type { BenchReplayFidelity, BenchReplayOutcome, BenchReplaySummary } from "./types.js";

export type { BenchReplayDiff, BenchReplayFidelity, BenchReplayOutcome, BenchReplaySummary } from "./types.js";

const DECISION_KINDS: BenchTraceDecisionKind[] = [
  "retrieval.rank",
  "frame.compile",
  "hints.skills",
  "hints.tools",
  "hook.decision",
  "context.output",
  "context.contribution"
];

const FIDELITIES: BenchReplayFidelity[] = ["exact", "divergent", "unreplayable"];

function emptyByKind(): Record<BenchTraceDecisionKind, number> {
  return Object.fromEntries(DECISION_KINDS.map((kind) => [kind, 0])) as Record<BenchTraceDecisionKind, number>;
}

function emptyByFidelity(): Record<BenchReplayFidelity, number> {
  return Object.fromEntries(FIDELITIES.map((fidelity) => [fidelity, 0])) as Record<BenchReplayFidelity, number>;
}

export function replayTrace(trace: BenchTraceRecord): BenchReplayOutcome {
  switch (trace.decisionKind) {
    case "retrieval.rank":
      return replayRetrievalRank(trace);
    case "hints.skills":
    case "hints.tools":
      return replayHints(trace);
    case "frame.compile":
      return replayFrameCompile(trace);
    case "hook.decision":
      return replayHookDecision(trace);
    case "context.output":
    case "context.contribution":
      // A delivered-payload measurement, not a re-decidable decision — it has no
      // inputs to re-run. Counted in the histogram, never replayed.
      return {
        traceId: trace.id,
        decisionKind: trace.decisionKind,
        mode: "invariant-check",
        fidelity: "unreplayable",
        diffs: [],
        notes: [`${trace.decisionKind} is a delivered-payload measurement, not a re-decidable decision`]
      };
  }
}

export function replayTraces(traces: BenchTraceRecord[]): BenchReplaySummary {
  const outcomes = traces.map(replayTrace);
  const byKind = emptyByKind();
  const byFidelity = emptyByFidelity();

  for (const outcome of outcomes) {
    byKind[outcome.decisionKind] += 1;
    byFidelity[outcome.fidelity] += 1;
  }

  return {
    total: outcomes.length,
    byKind,
    byFidelity,
    outcomes,
    divergences: outcomes.filter((outcome) => outcome.fidelity === "divergent"),
    unreplayable: outcomes.filter((outcome) => outcome.fidelity === "unreplayable")
  };
}
