import { BENCH_STABILITY_VOLATILE_PATHS } from "../types.js";
import type { BenchScorer, BenchScorerResult } from "../types.js";
import { canonicalize } from "./must-include.js";

type CanonicalObject = Record<string, unknown>;

function isRecord(value: unknown): value is CanonicalObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deletePath(value: unknown, segments: string[]): void {
  if (segments.length === 0) return;
  const [segment, ...rest] = segments;
  if (segment === undefined) return;
  if (segment === "[]") {
    if (!Array.isArray(value)) return;
    for (const item of value) deletePath(item, rest);
    return;
  }
  if (!isRecord(value)) return;
  if (rest.length === 0) {
    delete value[segment];
    return;
  }
  deletePath(value[segment], rest);
}

function withoutVolatilePaths(frame: unknown): unknown {
  const copy = canonicalize(frame);
  for (const path of BENCH_STABILITY_VOLATILE_PATHS) deletePath(copy, path.split("."));
  return copy;
}

function appendPath(base: string, segment: string): string {
  if (segment.startsWith("[")) return `${base}${segment}`;
  return base ? `${base}.${segment}` : segment;
}

function firstDivergence(left: unknown, right: unknown, path = ""): string | undefined {
  if (Object.is(left, right)) return undefined;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return path;
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      if (index >= left.length || index >= right.length) return appendPath(path, `[${index}]`);
      const nested = firstDivergence(left[index], right[index], appendPath(path, `[${index}]`));
      if (nested !== undefined) return nested;
    }
    return undefined;
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return path;
    const keys = Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort();
    for (const key of keys) {
      if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) return appendPath(path, key);
      const nested = firstDivergence(left[key], right[key], appendPath(path, key));
      if (nested !== undefined) return nested;
    }
    return undefined;
  }
  return path || "$";
}

export const stability: BenchScorer = (ctx) => {
  if (ctx.rebuiltFrame === undefined) {
    return {
      scorer: "stability",
      score: 1,
      violations: [],
      detail: { skipped: true }
    } satisfies BenchScorerResult;
  }

  const original = withoutVolatilePaths(ctx.frame);
  const rebuilt = withoutVolatilePaths(ctx.rebuiltFrame);
  const stable = JSON.stringify(original) === JSON.stringify(rebuilt);
  const divergingPath = stable ? undefined : firstDivergence(original, rebuilt);

  return {
    scorer: "stability",
    score: stable ? 1 : 0,
    violations: stable
      ? []
      : [{
          scenarioId: ctx.scenario.scenarioId,
          scorer: "stability",
          message: `frames diverge at ${divergingPath ?? "$"}`
        }],
    detail: stable ? { stable: true } : { stable: false, path: divergingPath ?? "$" }
  } satisfies BenchScorerResult;
};
