import type { HubDataset } from "@serai/core";
import { buildMicroFrame, microDataset, MICRO_TASK_SET, type MicroTask, type MustSurvive } from "./tasks.js";

/**
 * SystemEval TOKEN micro-bench — the fast deterministic proxy for the L2
 * `ΔktokUncached` cost axis. Builds the frame for every task in the frozen
 * `MICRO_TASK_SET` and reports per-task + aggregate o200k token counts plus the
 * must-survive floor. Deterministic (frozen clock + demo dataset): the same code
 * yields byte-identical token numbers, so the aggregate is pinnable in a test.
 *
 * FROZEN harness — out of any optimization lane's edit scope.
 */

export interface MicroTaskTokenResult {
  id: string;
  bodyTokens: number;
  bodyBytes: number;
  /** Core's self-reported count — tamper cross-check only, not the scored value. */
  diagnosticsTokens: number | null;
  deliveredTokens: number;
  deliveredBytes: number;
  retrievalItemCount: number;
  contractPresent: boolean;
  /** every must-survive assertion for this task held */
  survived: boolean;
  violations: string[];
}

export interface TokenMicroBenchResult {
  perTask: MicroTaskTokenResult[];
  /** Aggregate over `bodyTokens` (the canonical injected proxy), in raw tokens. */
  meanTokens: number;
  medianTokens: number;
  p90Tokens: number;
  maxTokens: number;
  totalTokens: number;
  /** Convenience: ktok (÷1000) for direct comparison to the L2 axis scale. */
  meanKtok: number;
  medianKtok: number;
  /** Multiplier-immune byte cross-check (mean body bytes). */
  meanBytes: number;
  /** True iff every must-survive assertion across all tasks held (the floor). */
  allSurvived: boolean;
  taskCount: number;
}

interface FrameShape {
  contract?: { hash?: unknown } | null;
  contractHash?: unknown;
  retrieval?: { items?: unknown[] };
}

function checkMustSurvive(serialized: string, frame: unknown, checks: MustSurvive[] | undefined): string[] {
  if (!checks || checks.length === 0) return [];
  const f = frame as FrameShape;
  const violations: string[] = [];
  for (const check of checks) {
    if (check.kind === "frame-text") {
      if (!serialized.includes(check.contains)) {
        violations.push(`frame-text "${check.contains}" missing (${check.why})`);
      }
    } else if (check.kind === "min-retrieval-items") {
      const n = f.retrieval?.items?.length ?? 0;
      if (n < check.n) {
        violations.push(`retrieval items ${n} < required ${check.n} (${check.why})`);
      }
    } else if (check.kind === "contract-present") {
      // Non-tautological: require the contract spine AND a real compiled hash that
      // matches the frame's top-level contractHash — so a dropped/stubbed/mismatched
      // contract is caught. (Trimming retrieval/included is the optimization itself —
      // guarded by L0 + L2, not here.)
      const hash = f.contract?.hash;
      if (
        f.contract === undefined ||
        f.contract === null ||
        typeof hash !== "string" ||
        hash.trim().length === 0 ||
        hash !== f.contractHash
      ) {
        violations.push(`contract spine dropped or hash mismatch (${check.why})`);
      }
    }
  }
  return violations;
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = (p / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sortedAsc[lo]! * (1 - frac) + sortedAsc[hi]! * frac;
}

function median(sortedAsc: number[]): number {
  return percentile(sortedAsc, 50);
}

/**
 * Run the token micro-bench over the frozen task set. Pass a dataset to reuse
 * one (the default builds a fresh demo dataset per call for full hermeticity).
 */
export function measureTokenMicroBench(
  dataset: HubDataset = microDataset(),
  tasks: readonly MicroTask[] = MICRO_TASK_SET
): TokenMicroBenchResult {
  const perTask: MicroTaskTokenResult[] = tasks.map((task) => {
    const built = buildMicroFrame(dataset, task);
    const violations = checkMustSurvive(built.serialized, built.frame, task.mustSurvive);
    return {
      id: task.id,
      bodyTokens: built.bodyTokens,
      bodyBytes: built.bodyBytes,
      diagnosticsTokens: built.diagnosticsTokens,
      deliveredTokens: built.delivered.estimatedTokens,
      deliveredBytes: built.delivered.outputBytes,
      retrievalItemCount: built.retrievalItemCount,
      contractPresent: built.contractPresent,
      survived: violations.length === 0,
      violations
    };
  });

  const tokens = perTask.map((t) => t.bodyTokens);
  const sorted = [...tokens].sort((a, b) => a - b);
  const total = tokens.reduce((sum, t) => sum + t, 0);
  const mean = tokens.length ? total / tokens.length : 0;
  const med = median(sorted);
  const p90 = percentile(sorted, 90);
  const max = sorted.length ? sorted[sorted.length - 1]! : 0;
  const meanBytes = perTask.length ? perTask.reduce((sum, t) => sum + t.bodyBytes, 0) / perTask.length : 0;

  return {
    perTask,
    meanTokens: mean,
    medianTokens: med,
    p90Tokens: p90,
    maxTokens: max,
    totalTokens: total,
    meanKtok: mean / 1000,
    medianKtok: med / 1000,
    meanBytes,
    allSurvived: perTask.every((t) => t.survived),
    taskCount: tasks.length
  };
}
