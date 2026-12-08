import type { ContextBundle } from "@serai/core";

// P2.B4: in-process context-bundle cache keyed by contextSnapshotId.
//
// hub_session_start / hub_get_context_frame compute a full ContextBundle, hand the agent a
// lean frame plus `serai://context/{snapshot}/{section}` resource hints — and then threw the
// bundle away, so every hub_read_context_resource call rebuilt the entire bundle (retrieval,
// collections, policy projection) just to project one already-computed section. The snapshot
// id hashes contract/state summaries; it does NOT cover every section's content or prove
// present read authority. This is historical comparison evidence only. Resource reads MUST
// refresh scope/authority and compile current state even on a hit. TTL bounds retention, not
// freshness. Entry and byte ceilings bound multi-scope process memory.
const BUNDLE_CACHE_TTL_MS = 5 * 60 * 1000;
const BUNDLE_CACHE_MAX_ENTRIES = 8;
export const BUNDLE_CACHE_MAX_BYTES = 2 * 1024 * 1024;

interface CachedBundleEntry {
  bundle: ContextBundle;
  storedAt: number;
  bytes: number;
}

const bundleCache = new Map<string, CachedBundleEntry>();

function pruneBundleCache(now: number): void {
  for (const [key, entry] of bundleCache) {
    if (!Number.isFinite(now) || now < entry.storedAt || now - entry.storedAt > BUNDLE_CACHE_TTL_MS) bundleCache.delete(key);
  }
  let bytes = [...bundleCache.values()].reduce((total, entry) => total + entry.bytes, 0);
  while (bundleCache.size > BUNDLE_CACHE_MAX_ENTRIES || bytes > BUNDLE_CACHE_MAX_BYTES) {
    // Map preserves insertion order and remember() re-inserts on refresh, so the first
    // key is always the least-recently-stored entry.
    const oldest = bundleCache.keys().next().value;
    if (oldest === undefined) break;
    bytes -= bundleCache.get(oldest)!.bytes;
    bundleCache.delete(oldest);
  }
}

export function rememberContextBundle(bundle: ContextBundle, now = Date.now()): void {
  if (!bundle.contextSnapshotId || !Number.isFinite(now)) return;
  // A historical observation must not change when the originating handler later mutates
  // its bundle, or when a later caller mutates a returned copy.
  let copy: ContextBundle;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(bundle), "utf8");
    if (bytes > BUNDLE_CACHE_MAX_BYTES) { bundleCache.delete(bundle.contextSnapshotId); return; }
    copy = structuredClone(bundle);
  } catch { return; }
  // Delete-then-set keeps insertion order equal to recency for the LRU prune above.
  bundleCache.delete(bundle.contextSnapshotId);
  bundleCache.set(bundle.contextSnapshotId, { bundle: copy, storedAt: now, bytes });
  pruneBundleCache(now);
}

export function cachedContextBundle(contextSnapshotId: string, now = Date.now()): ContextBundle | undefined {
  const entry = bundleCache.get(contextSnapshotId);
  if (!entry) return undefined;
  if (!Number.isFinite(now) || now < entry.storedAt || now - entry.storedAt > BUNDLE_CACHE_TTL_MS) {
    bundleCache.delete(contextSnapshotId);
    return undefined;
  }
  return structuredClone(entry.bundle);
}

/** Test seam: the cache is process-global, so suites reset it between cases. */
export function clearContextBundleCache(): void {
  bundleCache.clear();
}
