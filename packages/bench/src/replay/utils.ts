import type { BenchReplayDiff, BenchReplayOutcome } from "./types.js";

export function makeOutcome(input: Omit<BenchReplayOutcome, "fidelity" | "diffs"> & { diffs?: BenchReplayDiff[] }): BenchReplayOutcome {
  const diffs = input.diffs ?? [];
  return {
    ...input,
    fidelity: diffs.length === 0 ? "exact" : "divergent",
    diffs
  };
}

export function unreplayableOutcome(input: Omit<BenchReplayOutcome, "fidelity" | "diffs"> & { diffs?: BenchReplayDiff[] }): BenchReplayOutcome {
  return {
    ...input,
    fidelity: "unreplayable",
    diffs: input.diffs ?? []
  };
}

export function sameStringSet(left: Iterable<string>, right: Iterable<string>): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const item of leftSet) {
    if (!rightSet.has(item)) return false;
  }
  return true;
}

export function sortedStrings(items: Iterable<string>): string[] {
  return [...items].sort((left, right) => left.localeCompare(right));
}

export function collapseAdjacentKeys<T>(items: T[], keyFor: (item: T) => string, idsFor: (item: T) => string): string[][] {
  const groups: string[][] = [];
  let lastKey: string | undefined;
  for (const item of items) {
    const key = keyFor(item);
    if (key !== lastKey) {
      groups.push([]);
      lastKey = key;
    }
    groups[groups.length - 1]?.push(idsFor(item));
  }
  return groups;
}

export function tieGroups<T>(items: T[], keyFor: (item: T) => string, idFor: (item: T) => string): string[][] | undefined {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const key = keyFor(item);
    const group = groups.get(key) ?? [];
    group.push(idFor(item));
    groups.set(key, group);
  }
  const ties = [...groups.values()].filter((group) => group.length > 1);
  return ties.length > 0 ? ties : undefined;
}

export function scoreKey(score: number): string {
  return Object.is(score, -0) ? "-0" : String(score);
}
