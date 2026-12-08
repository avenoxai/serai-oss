import type { BenchTraceDecisionKind } from "@serai/core";

export type BenchReplayFidelity = "exact" | "divergent" | "unreplayable";

export interface BenchReplayDiff {
  path: string;
  recorded: unknown;
  replayed: unknown;
}

export interface BenchReplayOutcome {
  traceId: string;
  decisionKind: BenchTraceDecisionKind;
  mode: "re-decide" | "invariant-check";
  fidelity: BenchReplayFidelity;
  diffs: BenchReplayDiff[];
  /** Candidate ids whose scores tied; order inside each group is not comparable in v1. */
  tieGroups?: string[][];
  notes?: string[];
}

export interface BenchReplaySummary {
  total: number;
  byKind: Record<BenchTraceDecisionKind, number>;
  byFidelity: Record<BenchReplayFidelity, number>;
  outcomes: BenchReplayOutcome[];
  divergences: BenchReplayOutcome[];
  unreplayable: BenchReplayOutcome[];
}
