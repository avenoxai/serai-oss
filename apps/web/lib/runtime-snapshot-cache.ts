// Short-TTL cross-request memo for READ-ONLY runtime-store hydrations.
//
// Every store-backed dashboard request used to build a brand-new SupabaseHubStore and
// cold-hydrate its sections from Postgres — even when the previous request for the same
// scope+sections finished milliseconds earlier (React cache() memoizes per render only).
// Under a fleet of agents plus an operator clicking through the hub, that pattern was a
// large share of the connection-pool pressure the supabase-forensics report documents.
//
// This cache is deliberately narrow, mirroring lib/layout-shell-cache.ts:
//   * opt-in: only loadRuntimeStoreSnapshot() consumers share stores — write paths keep
//     their per-request store so a flush can never race another request's mutation;
//   * keyed by scope + sections signature, so a workspace/project switch or a different
//     hydration footprint is always a fresh entry;
//   * TTL via SERAI_WEB_STORE_SNAPSHOT_TTL_MS (default 10s, 0 disables) — comfortably
//     inside the client's own tolerated staleness (react-query staleTime 15s, router
//     staleTimes.dynamic 30s), so no NEW staleness class is introduced;
//   * the pending promise is stored, so concurrent cold requests share one hydration
//     flight (dogpile control); a rejected load is evicted so the next call retries;
//   * capacity NEVER destroys work (W-36-7): settled entries live in a bounded LRU and
//     in-flight hydrations live in their own bounded registry. Overflow evicts the
//     least-recently-used SETTLED entry — never a flight. When the flight registry itself
//     is full a caller waits for a slot (backpressure) instead of evicting a live
//     hydration or starting a duplicate one. The only path that drops a flight is
//     invalidation, which is a correctness path, not a capacity path;
//   * invalidation on every store flush (see flushRuntimeStore) is SCOPE-TARGETED when the
//     writer's workspace is known — unrelated workspaces keep their entries — and wholesale when
//     it is not. Each invalidation also advances that scope's dependency generation, which is part
//     of the cache key, so a read issued after a write asks for a NEW key and can never be served
//     (nor have its key repopulated by) a snapshot pinned before that write;
//   * STALENESS BOUND, stated honestly: write-then-read is immediate only IN-PROCESS. This cache
//     is process-local, so a write by ANY other writer — the CLI, a daemon, the MCP server, a
//     second web replica — invalidates nothing here, and a web read can lag such a write by up to
//     one full TTL (SERAI_WEB_STORE_SNAPSHOT_TTL_MS, default 10s). That bound, not immediacy, is
//     the cross-process contract; set the TTL to 0 to opt out of it entirely.

type CompletedEntry<T> = { promise: Promise<T>; expiresAt: number };
type InFlightEntry<T> = { promise: Promise<T> };

// Settled snapshots: bounded LRU (Map iteration order is insertion order and every hit
// re-inserts, so the head is always the least recently used entry).
const completedSnapshots = new Map<string, CompletedEntry<unknown>>();
// Live hydrations: bounded separately, because a flight is unfinished WORK — throwing it away
// makes the next caller redo the exact hydration we were already paying for.
const inFlightSnapshots = new Map<string, InFlightEntry<unknown>>();

export const MAX_COMPLETED_SNAPSHOT_ENTRIES = 200;
// Strictly above the settled cap: the flight registry exists to bound concurrency, and shedding
// load before the LRU can even fill would turn ordinary scope churn into backpressure.
export const MAX_IN_FLIGHT_SNAPSHOT_ENTRIES = 256;
const DEFAULT_TTL_MS = 10_000;

export function runtimeSnapshotTtlMs(): number {
  const raw = process.env.SERAI_WEB_STORE_SNAPSHOT_TTL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_TTL_MS;
  return parsed;
}

// Admission into the settled LRU. Expired entries go first (they are free), and only if the map
// is STILL at the cap does a live entry lose its place — one eviction per admission, never a
// wholesale clear.
function admitCompleted(key: string, entry: CompletedEntry<unknown>): void {
  completedSnapshots.delete(key);
  if (completedSnapshots.size >= MAX_COMPLETED_SNAPSHOT_ENTRIES) {
    const now = Date.now();
    for (const [entryKey, candidate] of completedSnapshots) {
      if (candidate.expiresAt <= now) completedSnapshots.delete(entryKey);
    }
    while (completedSnapshots.size >= MAX_COMPLETED_SNAPSHOT_ENTRIES) {
      const oldest = completedSnapshots.keys().next();
      if (oldest.done) break;
      completedSnapshots.delete(oldest.value);
    }
  }
  completedSnapshots.set(key, entry);
}

// Backpressure, not eviction: wait until some flight settles and frees a slot. Every flight
// settles (resolve or reject) and its settle handler updates the registry before this resolves,
// so the caller re-checks against an already-updated registry. Rejections are absorbed here —
// the waiting caller is interested in the SLOT, not in that flight's outcome.
async function waitForInFlightCapacity(): Promise<void> {
  const settling = [...inFlightSnapshots.values()].map((entry) =>
    entry.promise.then(
      () => undefined,
      () => undefined
    )
  );
  if (settling.length === 0) return;
  await Promise.race(settling);
}

export async function getStoreSnapshot<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const ttlMs = runtimeSnapshotTtlMs();
  if (ttlMs <= 0) return loader();
  for (;;) {
    // A flight is always shared, however long it has been running: its freshness window only
    // starts once callers can consume the result.
    const pending = inFlightSnapshots.get(key) as InFlightEntry<T> | undefined;
    if (pending) return pending.promise;
    const cached = completedSnapshots.get(key) as CompletedEntry<T> | undefined;
    if (cached && cached.expiresAt > Date.now()) {
      // LRU touch: a hit moves the entry to the tail so churn evicts the genuinely cold keys.
      completedSnapshots.delete(key);
      completedSnapshots.set(key, cached);
      return cached.promise;
    }
    if (inFlightSnapshots.size < MAX_IN_FLIGHT_SNAPSHOT_ENTRIES) break;
    // Full: wait for a slot, then re-check — another caller may have started this very key while
    // we waited, in which case we join it instead of duplicating the hydration.
    await waitForInFlightCapacity();
  }
  let promise: Promise<T>;
  promise = loader().then(
    (value) => {
      const current = inFlightSnapshots.get(key);
      if (current?.promise === promise) {
        // A slow hydration remains the single shared flight. Its freshness window starts only
        // once callers can actually consume the result, not while the loader is still pending.
        inFlightSnapshots.delete(key);
        admitCompleted(key, { promise, expiresAt: Date.now() + ttlMs });
      }
      return value;
    },
    (error: unknown) => {
      // Delete only our own entry: an invalidation may already have installed a newer flight.
      if (inFlightSnapshots.get(key)?.promise === promise) inFlightSnapshots.delete(key);
      throw error;
    }
  );
  inFlightSnapshots.set(key, { promise });
  return promise;
}

// Which entries a write made stale, and which dependency buckets it advanced. The caller owns both
// halves because the caller — not this module — owns the key layout.
export type RuntimeSnapshotScopeInvalidation = {
  /** Scope buckets whose dependency generation must advance (see runtimeSnapshotGeneration). */
  tokens: readonly string[];
  /** True for every cache key whose snapshot that write could have changed. */
  matches: (key: string) => boolean;
};

// No argument = wholesale, like invalidateLayoutShellCache: correctness beats picking through keys
// when the written scope is unknown (and shutdown/tests want the whole thing gone). With a scope,
// only the matching entries go, so an unrelated workspace keeps a cache the write cannot have
// invalidated. Either way both maps are touched: dropping a flight here is deliberate (its snapshot
// predates the write), and the identity guards above stop it from repopulating its key when it
// later settles. This is a CORRECTNESS path — capacity never clears anything.
export function invalidateRuntimeStoreSnapshots(scope?: RuntimeSnapshotScopeInvalidation): void {
  if (!scope) {
    wholesaleGeneration += 1;
    completedSnapshots.clear();
    inFlightSnapshots.clear();
    return;
  }
  for (const token of scope.tokens) advanceScopeGeneration(token);
  for (const key of [...completedSnapshots.keys()]) {
    if (scope.matches(key)) completedSnapshots.delete(key);
  }
  for (const key of [...inFlightSnapshots.keys()]) {
    if (scope.matches(key)) inFlightSnapshots.delete(key);
  }
}

// Dependency generations. A cache key embeds the generation of its scope bucket (built in
// lib/runtime-store.ts), so an invalidation does more than DELETE the stale entries: it moves the
// whole bucket into a new key space. A read issued after a write therefore cannot be served an
// older pinned snapshot, and a pre-write flight that is still running cannot repopulate the key
// the post-write readers are asking for.
let wholesaleGeneration = 0;
const scopeGenerations = new Map<string, number>();
// Bounded: one entry per scope this process has written to. On overflow the table folds into the
// wholesale counter at max+1, which keeps EVERY bucket's generation strictly increasing (so no key
// is ever reused) without clearing the caches or dropping a flight.
const MAX_SCOPE_GENERATIONS = 1024;

export function runtimeSnapshotGeneration(token: string): number {
  return wholesaleGeneration + (scopeGenerations.get(token) ?? 0);
}

function advanceScopeGeneration(token: string): void {
  scopeGenerations.set(token, (scopeGenerations.get(token) ?? 0) + 1);
  if (scopeGenerations.size <= MAX_SCOPE_GENERATIONS) return;
  let highest = 0;
  for (const value of scopeGenerations.values()) {
    if (value > highest) highest = value;
  }
  wholesaleGeneration += highest + 1;
  scopeGenerations.clear();
}

export function runtimeSnapshotCacheSizeForTests(): number {
  return completedSnapshots.size + inFlightSnapshots.size;
}
