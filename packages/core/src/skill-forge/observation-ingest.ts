import type { SkillForgeObservation } from "../types.js";

export const SKILL_FORGE_OBSERVATION_COALESCE_LOOKBACK = 200;

/**
 * Two emissions are the SAME evidence row only when every field that changes what the row MEANS
 * agrees.
 *
 * `actorId` is part of the identity, not incidental: subagent fan-out shares one sessionId across
 * several actors, and `skill-forge-aggregation.ts` builds `cluster.actorIds` from exactly this
 * field — collapsing two actors into the first one's row silently shrinks the cross-actor signal
 * that recommendations are scored on.
 */
function hasSamePersistenceScope(
  left: SkillForgeObservation,
  right: SkillForgeObservation
): boolean {
  return left.workspaceId === right.workspaceId
    && left.scope === right.scope
    && left.projectId === right.projectId
    && left.actorId === right.actorId;
}

/**
 * Whether `existing` is the canonical row that `incoming` merely repeats.
 *
 * `eventName` is load-bearing and NOT implied by `workflowFingerprint`: the fingerprint hashes
 * `{surface, task, toolName, summary}` (skill-forge/evaluate.ts) and never the event. Without this
 * clause a `PostToolUse` and a `Stop` emission sharing an explicit summary collapse into one row,
 * which silently keeps the first one's `eventName`, `signalKinds`, and — via
 * `persistsSkillForgeObservationEmbedding` — its embedding-persist class.
 */
export function isRepeatedSkillForgeObservation(
  existing: SkillForgeObservation,
  incoming: SkillForgeObservation
): boolean {
  // Unknown session provenance is not evidence that two emissions share a session. Only a
  // concrete matching session id may be coalesced; missing ids remain separate evidence rows.
  if (!incoming.sessionId) return false;
  return hasSamePersistenceScope(existing, incoming)
    && existing.sessionId === incoming.sessionId
    && existing.eventName === incoming.eventName
    && existing.workflowFingerprint === incoming.workflowFingerprint
    && existing.correctionHash === incoming.correctionHash;
}

function occurrenceCount(observation: SkillForgeObservation): number {
  const value = observation.metadata?.occurrenceCount;
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : 1;
}

/**
 * Newest of a set of timestamps.
 *
 * Compared by parsed instant rather than lexicographically, because the same logical row reaches
 * this helper in two shapes: freshly minted rows carry `…Z` (`new Date().toISOString()`) while
 * PostgREST-hydrated rows carry `…+00:00` (supabase/refresh.ts), and `'+'` sorts BEFORE `'Z'`.
 * A string sort therefore reports the hydrated timestamp as the older one at identical instants.
 */
function newestTimestamp(...values: (string | undefined)[]): string | undefined {
  let newest: string | undefined;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    const rank = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
    if (newest === undefined || rank > newestMs || (rank === newestMs && value.localeCompare(newest) > 0)) {
      newest = value;
      newestMs = rank;
    }
  }
  return newest;
}

/**
 * Ceiling on the provenance GROWTH a coalesced row takes on from repeats.
 *
 * Without a bound the union is unbounded by construction: a session repeating one fingerprint N
 * times folds into one row whose `sourceReceiptIds` grows to N, and every repeat re-upserts the
 * whole array — O(N²) write volume on the hook hot path, which relocates the row growth W0.8
 * targeted into array growth on the same already-expensive table. The newest ids are kept because
 * the recent calls are the ones an investigation follows; `metadata.occurrenceCount` remains the
 * exact, untruncated count of emissions, so the number of folded emissions is never lost.
 * `signalKinds` is enum-bounded and will never reach the cap; it shares one code path for symmetry.
 */
export const SKILL_FORGE_OBSERVATION_PROVENANCE_CAP = 50;

/**
 * Union `right` into `left`, newest kept, bounded.
 *
 * The ceiling is `max(CAP, left.length)`, NOT `CAP`: a single emission can legitimately carry far
 * more than CAP pointers on its own, so a flat cap would make the first merge DELETE already-durable
 * provenance rather than bound what the merge adds. A Stop/PreCompact observation builds
 * `sourceReceiptIds` as `[...sessionReceiptIds(dataset, input), skillForge.receipt.id]`
 * (`harness.ts:2712,:2773`) and `sessionReceiptIds` is unbounded — every receipt in the session — so
 * a 120-tool-call session mints one row with 121 pointers. Its Stop fingerprint is stable once three
 * distinct tools exist (the summary embeds only the first three tool names, `harness.ts:1766-1777`),
 * so a second Stop in that session DOES merge; under a flat cap that merge silently dropped 71
 * durable pointers, and `occurrenceCount` counts emissions, not receipts, so nothing recorded the
 * loss. Anchoring on `left.length` keeps a large canonical row whole and still bounds every repeat.
 */
function unionNewest(left: readonly string[], right: readonly string[]): { kept: string[]; dropped: number } {
  const ceiling = Math.max(SKILL_FORGE_OBSERVATION_PROVENANCE_CAP, left.length);
  const merged = [...new Set([...left, ...right])];
  if (merged.length <= ceiling) return { kept: merged, dropped: 0 };
  return { kept: merged.slice(merged.length - ceiling), dropped: merged.length - ceiling };
}

/**
 * Fold a repeated emission into its canonical row.
 *
 * Provenance is UNIONED, never dropped. Each emission carries its own tool-call receipt
 * (`harness.ts` passes `[receipt.id]` for the PostToolUse observation), so keeping only the first
 * row's `sourceReceiptIds` would silently break the receipt chain this hub audits from — the
 * swallowed call would have no observation pointing at it. Same reasoning for `signalKinds`.
 * Repeat-driven growth is bounded by SKILL_FORGE_OBSERVATION_PROVENANCE_CAP, and a canonical row
 * that already carried more than that keeps its size (see `unionNewest`). Admitting a new pointer
 * at that anchor still evicts the oldest one, so any eviction is COUNTED into
 * `metadata.sourceReceiptIdsDropped` — `occurrenceCount` counts emissions, not receipts, and cannot
 * stand in for it. Without that counter the loss would be invisible, which is the one thing a
 * receipts-first hub must not do quietly.
 *
 * `embedding` is deliberately absent from the merge: the canonical row's vector is the one already
 * indexed, and a repeat that arrives without one (transient provider failure) must not null it.
 */
export function mergeRepeatedSkillForgeObservation(
  canonical: SkillForgeObservation,
  incoming: SkillForgeObservation
): SkillForgeObservation {
  // A transport retry of the same original delivery contributes zero. The database delivery
  // ledger is authoritative across processes; this fast path keeps local projections exact for
  // the ordinary same-id retry shape as well.
  if (
    canonical.sourceObservationId
    && incoming.sourceObservationId
    && canonical.sourceObservationId === incoming.sourceObservationId
  ) {
    return canonical;
  }
  const signalKinds = unionNewest(canonical.signalKinds, incoming.signalKinds);
  const sourceReceiptIds = unionNewest(canonical.sourceReceiptIds, incoming.sourceReceiptIds);
  const droppedBefore = typeof canonical.metadata?.sourceReceiptIdsDropped === "number"
    && Number.isFinite(canonical.metadata.sourceReceiptIdsDropped)
    ? Math.max(0, Math.floor(canonical.metadata.sourceReceiptIdsDropped))
    : 0;
  const dropped = droppedBefore + sourceReceiptIds.dropped;
  return {
    ...canonical,
    signalKinds: signalKinds.kept as SkillForgeObservation["signalKinds"],
    sourceReceiptIds: sourceReceiptIds.kept,
    metadata: {
      ...canonical.metadata,
      occurrenceCount: occurrenceCount(canonical) + occurrenceCount(incoming),
      ...(dropped > 0 ? { sourceReceiptIdsDropped: dropped } : {}),
      lastSeenAt: newestTimestamp(
        canonical.createdAt,
        typeof canonical.metadata?.lastSeenAt === "string" ? canonical.metadata.lastSeenAt : undefined,
        incoming.createdAt,
        typeof incoming.metadata?.lastSeenAt === "string" ? incoming.metadata.lastSeenAt : undefined
      )
    }
  };
}

/**
 * Coalesce one repeated emission into the recent canonical observation.
 *
 * Supabase's bounded hydration window is newest-first, while in-memory/event-sourced stores append
 * newest rows at the tail. Sampling both ends and then retaining the newest N supports both layouts
 * without walking a production-sized history. The effective duplicate search remains the most recent
 * N rows; at most 2N boundary rows are inspected to establish that window.
 *
 * This fires only where the observation corpus is actually hydrated. The surface-native hook lane
 * hydrates NEITHER observation facet (store/hydration.ts; pinned by
 * apps/cli/test/harness-sections.test.ts), so on that path — the dominant row producer — the array
 * is empty and the dedupe has to happen against the stored corpus instead; see
 * `findStoredRepeatedSkillForgeObservation` in supabase/repositories/skills.ts.
 *
 * REPLAY IS NOT INGEST. `event-sourced.ts` deliberately does not route journal replay through this
 * path: committed rows are immutable, and folding them on load would retroactively shrink durable
 * history and split the JSONL and Supabase backends.
 */
export function coalesceRecentSkillForgeObservation(
  observations: SkillForgeObservation[],
  incoming: SkillForgeObservation,
  lookback = SKILL_FORGE_OBSERVATION_COALESCE_LOOKBACK
): SkillForgeObservation | undefined {
  const boundedLookback = Math.max(0, Math.floor(lookback));
  if (boundedLookback === 0 || observations.length === 0 || !incoming.sessionId) return undefined;

  const candidateIndexes = new Set<number>();
  const headEnd = Math.min(observations.length, boundedLookback);
  for (let index = 0; index < headEnd; index += 1) candidateIndexes.add(index);
  const tailStart = Math.max(0, observations.length - boundedLookback);
  for (let index = tailStart; index < observations.length; index += 1) candidateIndexes.add(index);

  const recent = [...candidateIndexes]
    .map((index) => ({ index, observation: observations[index]! }))
    .filter(({ observation }) => hasSamePersistenceScope(observation, incoming))
    .sort((left, right) =>
      (Date.parse(right.observation.createdAt) || 0) - (Date.parse(left.observation.createdAt) || 0)
      || right.observation.createdAt.localeCompare(left.observation.createdAt)
      || right.observation.id.localeCompare(left.observation.id)
    )
    .slice(0, boundedLookback);

  const duplicate = recent.find(({ observation }) => isRepeatedSkillForgeObservation(observation, incoming));
  if (!duplicate) return undefined;

  const coalesced = mergeRepeatedSkillForgeObservation(duplicate.observation, incoming);
  observations[duplicate.index] = coalesced;
  return coalesced;
}
