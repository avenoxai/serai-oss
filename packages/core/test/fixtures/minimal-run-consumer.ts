import {
  buildRunTimeline,
  type ListRunEventsInput,
  type RunEventReadStore,
  type RunsSnapshot
} from "../../src/run-events.js";

// This is a consumer fixture, not another store implementation: it has exactly two
// read-only collections, no HubDataset, backend, credentials or append semantics.
export const minimalRunConsumer: RunEventReadStore = {
  snapshot: () => ({ runs: Object.freeze([]), runEvents: Object.freeze([]) })
};

export function readMinimalRunConsumer(snapshot: RunsSnapshot, input: ListRunEventsInput, now: Date) {
  return buildRunTimeline(snapshot, { ...input, now });
}

// The typecheck gate must reject cross-domain reads even when the caller's real
// runtime store has them. Keeping these negative assertions in a compiled fixture
// catches an accidental widening of the port to HubDataset.
export function assertRunReadAuthority(snapshot: RunsSnapshot): void {
  // @ts-expect-error Run readers have no receipt collection authority.
  void snapshot.receipts;
  // @ts-expect-error Run readers have no document collection authority.
  void snapshot.documents;
  // @ts-expect-error The mechanism cannot mutate a read-only collection.
  snapshot.runs.push();
}
