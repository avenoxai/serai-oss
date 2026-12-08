import type { BenchCollectionManifest, BenchFrameCompilePayload, BenchTraceRecord } from "@serai/core";
import type { BenchReplayDiff, BenchReplayOutcome } from "./types.js";
import { makeOutcome, unreplayableOutcome } from "./utils.js";

function collectionDiffs(collection: BenchCollectionManifest, index: number): BenchReplayDiff[] {
  const diffs: BenchReplayDiff[] = [];
  if (collection.returned !== collection.returnedIds.length) {
    diffs.push({
      path: `payload.collections[${index}].returned`,
      recorded: collection.returned,
      replayed: collection.returnedIds.length
    });
  }
  if (collection.returned > collection.limit) {
    diffs.push({
      path: `payload.collections[${index}].limit`,
      recorded: { returned: collection.returned, limit: collection.limit },
      replayed: { returnedWithinLimit: false }
    });
  }
  const expectedTruncated = collection.returned < collection.total;
  if (collection.truncated !== expectedTruncated) {
    diffs.push({
      path: `payload.collections[${index}].truncated`,
      recorded: collection.truncated,
      replayed: expectedTruncated
    });
  }
  return diffs;
}

function estimatedTokenDiff(payload: BenchFrameCompilePayload): BenchReplayDiff | undefined {
  const estimated = payload.estimatedTokens;
  if (!estimated?.bySection || typeof estimated.total !== "number") return undefined;
  const sections = Object.values(estimated.bySection);
  const sum = sections.reduce((total, value) => total + value, 0);
  const tolerance = sections.length;
  if (Math.abs(sum - estimated.total) <= tolerance) return undefined;
  return {
    path: "payload.estimatedTokens.total",
    recorded: estimated.total,
    replayed: { bySectionSum: sum, tolerance }
  };
}

function tokenCap(payload: BenchFrameCompilePayload): number | undefined {
  const maxFrameTokens = payload.options.maxFrameTokens;
  if (typeof maxFrameTokens === "number") return maxFrameTokens;
  const maxTokens = payload.options.maxTokens;
  if (typeof maxTokens === "number") return maxTokens;
  return undefined;
}

function overBudgetDiff(payload: BenchFrameCompilePayload): BenchReplayDiff | undefined {
  const cap = tokenCap(payload);
  const total = payload.estimatedTokens?.total;
  if (typeof cap !== "number" || typeof total !== "number" || typeof payload.overBudget !== "boolean") return undefined;
  const expected = total > cap;
  if (payload.overBudget === expected) return undefined;
  return {
    path: "payload.overBudget",
    recorded: payload.overBudget,
    replayed: expected
  };
}

export function replayFrameCompile(trace: BenchTraceRecord): BenchReplayOutcome {
  const payload = trace.payload as BenchFrameCompilePayload;
  const diffs = [
    ...payload.collections.flatMap(collectionDiffs),
    estimatedTokenDiff(payload),
    overBudgetDiff(payload)
  ].filter((diff): diff is BenchReplayDiff => Boolean(diff));

  return makeOutcome({
    traceId: trace.id,
    decisionKind: trace.decisionKind,
    mode: "invariant-check",
    diffs
  });
}

export function replayHookDecision(trace: BenchTraceRecord): BenchReplayOutcome {
  return unreplayableOutcome({
    traceId: trace.id,
    decisionKind: trace.decisionKind,
    mode: "invariant-check",
    notes: ["policy re-evaluation requires full policy snapshot; governance replay lives in receipts/hook events"]
  });
}
