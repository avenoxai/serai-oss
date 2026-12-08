import type { BenchHintCandidate, BenchHintsPayload, BenchTraceRecord } from "@serai/core";
import type { BenchReplayDiff, BenchReplayOutcome } from "./types.js";
import { collapseAdjacentKeys, makeOutcome, sameStringSet, scoreKey, sortedStrings, tieGroups } from "./utils.js";

function hintKey(candidate: BenchHintCandidate): string {
  return scoreKey(candidate.totalScore);
}

function compareHintCandidate(left: BenchHintCandidate, right: BenchHintCandidate): number {
  if (left.totalScore !== right.totalScore) return right.totalScore - left.totalScore;
  return 0;
}

function selectedByGroup(candidates: BenchHintCandidate[]): Map<string, Set<string>> {
  const byGroup = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const key = hintKey(candidate);
    const group = byGroup.get(key) ?? new Set<string>();
    group.add(candidate.id);
    byGroup.set(key, group);
  }
  return byGroup;
}

function rankGroupDiff(payload: BenchHintsPayload, sorted: BenchHintCandidate[]): BenchReplayDiff | undefined {
  const recorded = collapseAdjacentKeys(payload.candidates, hintKey, (candidate) => candidate.id).map(sortedStrings);
  const replayed = collapseAdjacentKeys(sorted, hintKey, (candidate) => candidate.id).map(sortedStrings);
  if (JSON.stringify(recorded) === JSON.stringify(replayed)) return undefined;
  return { path: "payload.candidates.rankGroups", recorded, replayed };
}

function selectedDiffs(payload: BenchHintsPayload, replayedSelected: BenchHintCandidate[]): BenchReplayDiff[] {
  const diffs: BenchReplayDiff[] = [];
  const recordedGroups = selectedByGroup(payload.candidates.filter((candidate) => candidate.selected));
  const replayedGroups = selectedByGroup(replayedSelected);
  const keys = new Set([...recordedGroups.keys(), ...replayedGroups.keys()]);

  for (const key of keys) {
    const recorded = recordedGroups.get(key) ?? new Set<string>();
    const replayed = replayedGroups.get(key) ?? new Set<string>();
    if (!sameStringSet(recorded, replayed)) {
      diffs.push({
        path: `payload.candidates.selected[${key}]`,
        recorded: sortedStrings(recorded),
        replayed: sortedStrings(replayed)
      });
    }
  }

  return diffs;
}

export function replayHints(trace: BenchTraceRecord): BenchReplayOutcome {
  const payload = trace.payload as BenchHintsPayload;
  const sorted = [...payload.candidates].sort(compareHintCandidate);
  const floor = typeof payload.floor === "number" ? payload.floor : Number.NEGATIVE_INFINITY;
  const replayedSelected = sorted.filter((candidate) => candidate.totalScore >= floor).slice(0, payload.limit);
  const diffs = [
    rankGroupDiff(payload, sorted),
    ...selectedDiffs(payload, replayedSelected)
  ].filter((diff): diff is BenchReplayDiff => Boolean(diff));

  return makeOutcome({
    traceId: trace.id,
    decisionKind: trace.decisionKind,
    mode: "re-decide",
    diffs,
    tieGroups: tieGroups(payload.candidates, hintKey, (candidate) => candidate.id)
  });
}
