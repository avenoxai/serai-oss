import type { BenchLabelRef, BenchScorer, BenchScorerContext, BenchScorerResult } from "../types.js";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function canonicalize(value: unknown): JsonValue {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]));
  }
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") return value;
  return null;
}

export function canonicalFrameJson(ctx: BenchScorerContext): string {
  return JSON.stringify(canonicalize(ctx.frame));
}

export function refIsPresent(ctx: BenchScorerContext, ref: BenchLabelRef): boolean {
  switch (ref.kind) {
    case "retrieval-item":
      return ctx.frame.retrieval.items.some((item) =>
        item.sourceId === ref.ref && (ref.sourceKind === undefined || item.sourceKind === ref.sourceKind)
      );
    case "skill-hint":
      return ctx.frame.untrustedEvidence.some((hint) => hint.slug === ref.ref || hint.name === ref.ref);
    case "tool-hint":
      return ctx.frame.toolHints.some((hint) => hint.name === ref.ref);
    case "digest-receipt":
      return ctx.frame.deltaDigest?.sinceStop.headlineReceipts.some((receipt) => receipt.toolName === ref.ref) ?? false;
    case "digest-run":
      return ctx.frame.deltaDigest?.sinceStop.runs.some((run) => run.runId === ref.ref) ?? false;
    case "frame-text":
      return canonicalFrameJson(ctx).includes(ref.ref);
  }
}

export const mustInclude: BenchScorer = (ctx) => {
  const refs = ctx.scenario.labels.mustInclude ?? [];
  const found = refs.filter((ref) => refIsPresent(ctx, ref));
  const missed = refs.filter((ref) => !refIsPresent(ctx, ref));

  return {
    scorer: "mustInclude",
    score: refs.length === 0 ? 1 : found.length / refs.length,
    violations: missed.map((ref) => ({
      scenarioId: ctx.scenario.scenarioId,
      scorer: "mustInclude",
      ref,
      message: `required ${ref.kind} ref "${ref.ref}" was not found in the frame`
    })),
    detail: { found: found.length, total: refs.length }
  } satisfies BenchScorerResult;
};
