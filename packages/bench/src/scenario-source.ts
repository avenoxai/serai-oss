import type { BenchScenario } from "./types.js";

/**
 * The corpus file each loaded scenario came from, kept off the scenario object so its JSON (and
 * every hash taken over it) is unchanged. A known-gap breach names this file as the place to
 * re-pin. A JSON clone does not carry the entry; `copyScenarioSources` re-attaches it.
 */
const sources = new WeakMap<object, string>();

/**
 * Repo-relative from `packages/bench/` when the path is inside the bench package, else as given.
 * "As given" is literal: a path outside the package (a temp corpus dir) names a file on this host,
 * so it keeps the host's own separators instead of being rewritten to `C:/Users/...`.
 */
function displayPath(path: string): string {
  const normalized = path.split("\\").join("/");
  const marker = normalized.lastIndexOf("packages/bench/");
  return marker >= 0 ? normalized.slice(marker) : path;
}

export function recordScenarioSource(scenario: BenchScenario, path: string): void {
  sources.set(scenario, displayPath(path));
}

export function scenarioSourceFile(scenario: BenchScenario): string | undefined {
  return sources.get(scenario);
}

/** Re-attach recorded sources to clones, matched by position. */
export function copyScenarioSources(from: readonly BenchScenario[], to: readonly BenchScenario[]): void {
  from.forEach((scenario, index) => {
    const source = sources.get(scenario);
    const clone = to[index];
    if (source && clone) sources.set(clone, source);
  });
}
