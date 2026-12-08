import type { BenchRankedCandidate, BenchRetrievalRankPayload, BenchTraceRecord } from "@serai/core";
import type { BenchReplayDiff, BenchReplayOutcome } from "./types.js";
import { collapseAdjacentKeys, makeOutcome, sameStringSet, scoreKey, sortedStrings, tieGroups, unreplayableOutcome } from "./utils.js";

function rankKey(candidate: BenchRankedCandidate): string {
  return `${candidate.exactMatch ? "1" : "0"}:${scoreKey(candidate.finalScore)}`;
}

function compareRankedCandidate(left: BenchRankedCandidate, right: BenchRankedCandidate): number {
  if (left.exactMatch !== right.exactMatch) return left.exactMatch ? -1 : 1;
  if (left.finalScore !== right.finalScore) return right.finalScore - left.finalScore;
  return 0;
}

function selectedByGroup(candidates: BenchRankedCandidate[]): Map<string, Set<string>> {
  const byGroup = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const key = rankKey(candidate);
    const group = byGroup.get(key) ?? new Set<string>();
    group.add(candidate.recordId);
    byGroup.set(key, group);
  }
  return byGroup;
}

function replaySelection(payload: BenchRetrievalRankPayload, sorted: BenchRankedCandidate[]): { selected?: BenchRankedCandidate[]; note?: string } {
  if (typeof payload.tokenBudget === "number") {
    const missing = payload.candidates.find((candidate) => typeof candidate.estimatedTokens !== "number");
    if (missing) {
      return { note: `candidate ${missing.recordId} missing estimatedTokens while tokenBudget is set` };
    }

    const selected: BenchRankedCandidate[] = [];
    let tokenTotal = 0;
    for (const candidate of sorted) {
      if (typeof payload.maxItems === "number" && selected.length >= payload.maxItems) break;
      const tokenCount = candidate.estimatedTokens ?? 0;
      if (tokenTotal + tokenCount > payload.tokenBudget && selected.length > 0) continue;
      selected.push(candidate);
      tokenTotal += tokenCount;
    }
    return { selected };
  }

  if (typeof payload.maxItems === "number") {
    return { selected: sorted.slice(0, payload.maxItems) };
  }

  const recordedSelectedCount = payload.candidates.filter((candidate) => candidate.selected).length;
  return { selected: sorted.slice(0, recordedSelectedCount) };
}

function rankGroupDiff(payload: BenchRetrievalRankPayload, sorted: BenchRankedCandidate[]): BenchReplayDiff | undefined {
  const recorded = collapseAdjacentKeys(payload.candidates, rankKey, (candidate) => candidate.recordId).map(sortedStrings);
  const replayed = collapseAdjacentKeys(sorted, rankKey, (candidate) => candidate.recordId).map(sortedStrings);
  if (JSON.stringify(recorded) === JSON.stringify(replayed)) return undefined;
  return { path: "payload.candidates.rankGroups", recorded, replayed };
}

function selectedDiffs(payload: BenchRetrievalRankPayload, replayedSelected: BenchRankedCandidate[]): BenchReplayDiff[] {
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

export function replayRetrievalRank(trace: BenchTraceRecord): BenchReplayOutcome {
  const payload = trace.payload as BenchRetrievalRankPayload;
  const ties = tieGroups(payload.candidates, rankKey, (candidate) => candidate.recordId);

  if (payload.cacheStatus === "hit") {
    return unreplayableOutcome({
      traceId: trace.id,
      decisionKind: trace.decisionKind,
      mode: "re-decide",
      tieGroups: ties,
      notes: ["cache-hit: ranking did not run; trace exists for session-timeline metrics"]
    });
  }

  const sorted = [...payload.candidates].sort(compareRankedCandidate);
  const selection = replaySelection(payload, sorted);
  if (!selection.selected) {
    return unreplayableOutcome({
      traceId: trace.id,
      decisionKind: trace.decisionKind,
      mode: "re-decide",
      tieGroups: ties,
      notes: [selection.note ?? "unreplayable retrieval selection"]
    });
  }

  const diffs = [
    rankGroupDiff(payload, sorted),
    ...selectedDiffs(payload, selection.selected)
  ].filter((diff): diff is BenchReplayDiff => Boolean(diff));

  return makeOutcome({
    traceId: trace.id,
    decisionKind: trace.decisionKind,
    mode: "re-decide",
    diffs,
    tieGroups: ties
  });
}
