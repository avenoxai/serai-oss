import type { L0CorpusPairResult } from "./pair.js";

export type CycleComparatorVerdict = "pass" | "fail" | "insufficient-data";

export interface CycleComparatorArtifact {
  cycleId: string;
  manifestHash: string;
  incumbent: number;
  candidate: number;
  delta: number | null;
  insufficientData: boolean;
  verdict: CycleComparatorVerdict;
}

export const CYCLE_COMPARATOR_EXIT_CODES = {
  pass: 0,
  fail: 3,
  "insufficient-data": 4
} as const satisfies Record<CycleComparatorVerdict, number>;

function requireIdentity(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) throw new Error(`${label} must be a non-empty string.`);
  return normalized;
}

function finiteComposite(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function createCycleComparator(input: {
  cycleId: string;
  manifestHash: string;
  incumbent: number | null | undefined;
  candidate: number | null | undefined;
  insufficientData?: boolean;
  epsilon?: number;
}): CycleComparatorArtifact {
  const cycleId = requireIdentity(input.cycleId, "cycleId");
  const manifestHash = requireIdentity(input.manifestHash, "manifestHash");
  const epsilon = input.epsilon ?? 0;
  if (!Number.isFinite(epsilon) || epsilon < 0) {
    throw new Error("Comparator epsilon must be a finite non-negative number.");
  }

  const incumbent = finiteComposite(input.incumbent);
  const candidate = finiteComposite(input.candidate);
  const insufficientData = input.insufficientData === true || incumbent === undefined || candidate === undefined;
  const delta = insufficientData ? null : candidate - incumbent;
  const verdict: CycleComparatorVerdict = insufficientData
    ? "insufficient-data"
    : candidate >= incumbent - epsilon
      ? "pass"
      : "fail";

  return {
    cycleId,
    manifestHash,
    incumbent: incumbent ?? 0,
    candidate: candidate ?? 0,
    delta,
    insufficientData,
    verdict
  };
}

export function createL0CycleComparator(input: {
  cycleId: string;
  manifestHash: string;
  pair: L0CorpusPairResult;
}): CycleComparatorArtifact {
  const insufficientData = input.pair.incumbent.scoredScenarioCount === 0 ||
    input.pair.candidate.scoredScenarioCount === 0;
  return createCycleComparator({
    cycleId: input.cycleId,
    manifestHash: input.manifestHash,
    incumbent: input.pair.incumbent.composite,
    candidate: input.pair.candidate.composite,
    insufficientData,
    epsilon: 0
  });
}

export function cycleComparatorExitCode(verdict: CycleComparatorVerdict): 0 | 3 | 4 {
  return CYCLE_COMPARATOR_EXIT_CODES[verdict];
}
