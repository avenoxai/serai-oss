import { join, resolve } from "node:path";
import {
  EmbeddingCacheCeilingError,
  EmbeddingCacheWriter,
  diffMissingEmbeddingHashes,
  embeddingCacheDir,
  embeddingCacheHeaderForProvider,
  embeddingCacheHeadersMatch,
  embeddingCacheMaxBytesFromEnv,
  hasLegacyEmbeddingCache,
  migrateLegacyEmbeddingCache,
  readEmbeddingCacheManifest,
  readEmbeddingCacheSyncState,
  tryWithPathLockAsync,
  writeEmbeddingCacheSyncState,
  type PathLockLease,
  type EmbeddingCacheEntry,
  type EmbeddingCacheHeader,
  type EmbeddingCacheSyncOutcome,
  type EmbeddingCacheSyncState,
  type LegacyEmbeddingMigrationStatus
} from "@serai/core";

// embeddingCacheHeaderForProvider moved to @serai/core with the local-vector scorer stack
// (ctx-audit-v1 P2); re-exported here so the CLI's existing import sites (sync-daemon, bench,
// embedding-rank, tests) keep resolving it from "./embedding-sync.js".
export { embeddingCacheHeaderForProvider };

// Local vector cache sync (ADR adr-local-first-hook-sync-v1 §4.3, phase P3). The host half of
// the cache: the daemon SELECTs server-computed retrieval vectors from the `embedding_all` view
// and mirrors them to <cacheDir>/embeddings/ keyed by the content-addressed embeddingInputHash.
// Embeddings are OFF the Realtime sync bus (apps/web/lib/sync/sync-map.ts), so this runs on a
// TTL: a two-phase incremental pull (inventory hashes, then fetch ONLY the missing vectors) that
// re-fetches nothing for unchanged content. The pure cache format + diff live in @serai/core;
// the Supabase SELECT lives here (core stays passive, host owns network — §2).

export const DEFAULT_EMBEDDING_SYNC_INTERVAL_MS = 600_000; // 10 min — the embeddings TTL floor.
const DEFAULT_VECTOR_FETCH_BATCH = 200;
// The staleness bound for what the "anything changed?" probe cannot see (deletions, and writes
// stamped no later than a table's newest row; see embedding-inventory.ts). Unchanged-probe passes
// never prune: every local deletion comes from a complete inventory, at least this often.
export const EMBEDDING_FULL_RECONCILIATION_MS = 24 * 60 * 60_000;
// A restart deliberately forces reconciliation. Keep only a successful full pass's
// watermark, and bind it to the exact local generation and scope/embedding space.
const inventoryCheckpoints = new Map<string, {
  scopeKey: string; watermark: string; reconciledAt: number; manifest: string;
}>();
// First retry after a partial or failed pass; doubles per consecutive failure, capped at the TTL.
export const EMBEDDING_SYNC_RETRY_BASE_MS = 60_000;
// A writer lock older than this is reclaimed even if its pid looks alive (pid reuse after a crash).
// The pass refreshes the lockfile on every page, so only a wedged or dead holder ever ages past it.
export const EMBEDDING_SYNC_LOCK_MAX_AGE_MS = 60 * 60_000;

export function embeddingSyncIntervalMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SERAI_EMBEDDING_SYNC_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EMBEDDING_SYNC_INTERVAL_MS;
}

// Keep the existing import surface while the complete-scan transport lives separately.
import type { EmbeddingAllRow, EmbeddingRowFetcher } from "./embedding-inventory.js";
export { makeEmbeddingRowFetcher } from "./embedding-inventory.js";
export type { EmbeddingAllRow, EmbeddingRowFetcher, EmbeddingQueryClient } from "./embedding-inventory.js";

export interface SyncScopeEmbeddingsInput {
  cacheDir: string;
  scope: { workspaceId: string; projectId?: string };
  header: EmbeddingCacheHeader;
  fetchRows: EmbeddingRowFetcher;
  now: Date;
  intervalMs: number;
  vectorBatch?: number;
  /** Byte ceiling on mirrored vector payload (defaults to SERAI_EMBEDDING_CACHE_MAX_BYTES). */
  maxBytes?: number;
  /**
   * SYNC DAEMON ONLY. Allows removing a legacy vectors.json once the sharded manifest covers it.
   * A pre-shard daemon treats a missing vectors.json as an empty cache and re-downloads every vector,
   * so only the process holding the singleton daemon pidfile may remove it; `hub sync-tick` and every
   * other caller convert and leave the file in place.
   */
  legacyOwner?: boolean;
}

export interface EmbeddingSyncOutcome {
  skipped: boolean;
  remote: number; // distinct remote hashes in scope (this header)
  pulled: number; // vectors fetched this cycle
  total: number; // vectors held after the sync
  reason?: string; // skips: "fresh" | "unchanged" | "backoff" | "locked"; a pass that stopped: "lock lost"
  diagnostics?: EmbeddingSyncDiagnostics;
  migrated?: EmbeddingSyncMigration; // present on the pass that converted a legacy vectors.json
}

export interface EmbeddingSyncMigration {
  status: LegacyEmbeddingMigrationStatus;
  vectors: number;
  skipped: number;
  alreadyHeld?: number;
  legacyRemoved?: boolean;
  quarantinedAs?: string;
  reason?: string;
}

export interface EmbeddingSyncDiagnostics {
  gone: number;
  unembeddable: number;
  transportFailures: number; // failed requests, not rows
  probeFailures?: number; // freshness optimization failed; the full inventory is still authoritative
  goneIds: string[];
  unembeddableIds: string[];
  transportIds: string[];
  corruptShards?: number; // shards dropped as missing/truncated; only their vectors re-pull
  corruptShardFiles?: string[];
}

/** Compact shared rendering for the daemon log and sync-tick command output. */
export function embeddingSyncDiagnosticSummary(outcome?: EmbeddingSyncOutcome): string | undefined {
  const diagnostics = outcome?.diagnostics;
  const migrated = outcome?.migrated;
  const lockLost = outcome?.reason === "lock lost";
  if (!diagnostics && !migrated && !lockLost) return undefined;
  const parts: string[] = [];
  if (lockLost) parts.push("lockLost (another writer took the cache lock; this pass stopped publishing)");
  // A covered legacy file that is merely left in place (non-daemon pass) is not news.
  if (migrated && migrated.status !== "absent" && (migrated.status !== "superseded" || migrated.legacyRemoved)) {
    const extra = [
      migrated.alreadyHeld ? ` alreadyHeld=${migrated.alreadyHeld}` : "",
      migrated.quarantinedAs ? ` quarantined=${migrated.quarantinedAs}` : migrated.legacyRemoved ? " legacyRemoved" : ""
    ].join("");
    parts.push(`legacyMigration=${migrated.status} vectors=${migrated.vectors} skipped=${migrated.skipped}${extra}${migrated.reason ? ` (${migrated.reason})` : ""}`);
  }
  if (diagnostics?.gone) parts.push(`gone=${diagnostics.gone} ${JSON.stringify(diagnostics.goneIds)}`);
  if (diagnostics?.unembeddable) parts.push(`unembeddable=${diagnostics.unembeddable} ${JSON.stringify(diagnostics.unembeddableIds)}`);
  if (diagnostics?.transportFailures) parts.push(`transportFailures=${diagnostics.transportFailures} ${JSON.stringify(diagnostics.transportIds)}`);
  if (diagnostics?.probeFailures) parts.push(`probeFailures=${diagnostics.probeFailures} (full inventory fallback)`);
  if (diagnostics?.corruptShards) parts.push(`corruptShards=${diagnostics.corruptShards} ${JSON.stringify(diagnostics.corruptShardFiles ?? [])}`);
  return parts.length ? parts.join("; ") : undefined;
}

// Parse a pgvector value into a float array. Accepts the wire string "[...]" (valid JSON) or an
// already-decoded array; returns undefined for anything malformed so a bad row is skipped, never
// cached as a NaN-laden vector. Empty arrays in either encoding ([] or "[]") also return
// undefined: they are not usable embeddings.
export function parseEmbeddingVector(value: unknown): number[] | undefined {
  const array = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? safeJsonArray(value)
      : undefined;
  if (!array || array.length === 0) return undefined;
  return array.every((n) => typeof n === "number" && Number.isFinite(n)) ? (array as number[]) : undefined;
}

function safeJsonArray(value: string): unknown[] | undefined {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function metadataString(metadata: Record<string, unknown> | null, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function rowMatchesHeader(row: EmbeddingAllRow, header: EmbeddingCacheHeader): boolean {
  const metadata = row.source_metadata;
  if (metadataString(metadata, "embeddingProvider") !== header.provider
    || metadataString(metadata, "embeddingInputVersion") !== header.inputVersion) return false;
  // Older rows omit model/dimensions. Their canonical input hash already includes both;
  // preserve that compatibility, but reject explicit contradictory space metadata.
  return (metadata?.embeddingModel === undefined || metadata.embeddingModel === header.model)
    && (metadata?.embeddingDimensions === undefined || metadata.embeddingDimensions === header.dimensions);
}

/** Delay before the next attempt after a non-complete pass (0 after a complete one). */
export function embeddingSyncRetryDelayMs(state: EmbeddingCacheSyncState, intervalMs: number): number {
  if (state.outcome === "complete") return 0;
  if (state.outcome === "ceiling") return intervalMs;
  const exponent = Math.min(Math.max(state.consecutiveFailures, 1) - 1, 16);
  return Math.min(intervalMs, EMBEDDING_SYNC_RETRY_BASE_MS * 2 ** exponent);
}

function heldVectorCount(cacheDir: string, header: EmbeddingCacheHeader): number {
  const manifest = readEmbeddingCacheManifest(cacheDir);
  return manifest && embeddingCacheHeadersMatch(manifest, header) ? manifest.vectorCount : 0;
}

// The pre-load gate: reads ONLY the small manifest and the attempt cursor. A fresh cache or a
// pass still inside its retry backoff costs no inventory, no shard read and no network.
function embeddingSyncGate(input: SyncScopeEmbeddingsInput, checkFreshness: boolean): EmbeddingSyncOutcome | undefined {
  const manifest = readEmbeddingCacheManifest(input.cacheDir);
  const held = manifest && embeddingCacheHeadersMatch(manifest, input.header) ? manifest.vectorCount : 0;
  if (checkFreshness && manifest && held > 0) {
    const ageMs = input.now.getTime() - Date.parse(manifest.syncedAt);
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < input.intervalMs) {
      return { skipped: true, remote: 0, pulled: 0, total: held, reason: "fresh" };
    }
  }
  const state = latestAttempt(input.cacheDir);
  if (state && state.outcome !== "complete") {
    const sinceMs = input.now.getTime() - Date.parse(state.lastAttemptAt);
    if (sinceMs >= 0 && sinceMs < embeddingSyncRetryDelayMs(state, input.intervalMs)) {
      return { skipped: true, remote: 0, pulled: 0, total: held, reason: "backoff" };
    }
  }
  return undefined;
}

// The attempt cursor also lives in process memory: when the disk is what failed (ENOSPC, EACCES),
// the sidecar write fails too, and a long-lived daemon must still back off instead of re-running
// the inventory every cycle. Keyed by the resolved cache dir; bounded by the registry's scopes.
const inProcessAttempts = new Map<string, EmbeddingCacheSyncState>();

function latestAttempt(cacheDir: string): EmbeddingCacheSyncState | undefined {
  const onDisk = readEmbeddingCacheSyncState(cacheDir);
  const inMemory = inProcessAttempts.get(resolve(cacheDir));
  if (!onDisk) return inMemory;
  if (!inMemory) return onDisk;
  return Date.parse(inMemory.lastAttemptAt) > Date.parse(onDisk.lastAttemptAt) ? inMemory : onDisk;
}

// Advance the attempt cursor, on disk and in memory. Never throws: recording must not mask the
// pass result it is recording.
function recordEmbeddingSyncAttempt(
  input: SyncScopeEmbeddingsInput,
  outcome: EmbeddingCacheSyncOutcome,
  error?: string,
  ceilingBytes?: number
): void {
  const previous = latestAttempt(input.cacheDir);
  const consecutiveFailures = outcome === "complete"
    ? 0
    : (previous && previous.outcome !== "complete" ? previous.consecutiveFailures : 0) + 1;
  const state: EmbeddingCacheSyncState = {
    schemaVersion: 1,
    lastAttemptAt: input.now.toISOString(),
    outcome,
    consecutiveFailures,
    ...(error ? { lastError: error.slice(0, 2000) } : {}),
    ...(ceilingBytes !== undefined ? { ceilingBytes } : {})
  };
  inProcessAttempts.set(resolve(input.cacheDir), state);
  try {
    writeEmbeddingCacheSyncState(input.cacheDir, state);
  } catch {
    // The in-memory cursor still backs this process off.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Mirror this scope's server-computed vectors into the local cache, incrementally, in bounded
// memory (syncbloat-0923). Order matters:
//   1. gate on the manifest + attempt cursor BEFORE loading anything (fresh ⇒ network-free);
//   2. under the per-cache writer lock, migrate a legacy vectors.json once (streamed);
//   3. inventory id→hash without vectors, keep only rows from this header's provider/version;
//   4. index the held shards' hash blocks (never their vectors), diff, prune;
//   5. refuse up front if held + missing would cross the byte ceiling (fail closed, logged,
//      backed off for a full TTL — never a per-cycle loop);
//   6. fetch the missing vectors in pages and publish EACH page durably, so a failure mid-pass
//      keeps every validated vector and the next pass pulls only the remainder;
//   7. publish the final generation; `syncedAt` advances only when no request failed.
export async function syncScopeEmbeddings(input: SyncScopeEmbeddingsInput): Promise<EmbeddingSyncOutcome> {
  const legacy = hasLegacyEmbeddingCache(input.cacheDir);
  const gated = embeddingSyncGate(input, !legacy);
  if (gated) return gated;
  const lockTarget = join(embeddingCacheDir(input.cacheDir), "sync");
  let entered = false;
  let outcome: EmbeddingSyncOutcome | undefined;
  try {
    outcome = await tryWithPathLockAsync(lockTarget, (lease) => {
      entered = true;
      return syncScopeEmbeddingsLocked(input, lease);
    }, { maxAgeMs: EMBEDDING_SYNC_LOCK_MAX_AGE_MS });
  } catch (error) {
    // Failures inside the pass record themselves; an unwritable cache dir (ENOSPC/EACCES on the
    // lockfile) fails before it, and must back off too — in memory if the disk refuses the sidecar.
    if (!entered) recordEmbeddingSyncAttempt(input, "failed", `embedding cache lock (${input.cacheDir}) failed: ${errorText(error)}`);
    throw error;
  }
  return outcome ?? { skipped: true, remote: 0, pulled: 0, total: heldVectorCount(input.cacheDir, input.header), reason: "locked" };
}

async function syncScopeEmbeddingsLocked(input: SyncScopeEmbeddingsInput, lease: PathLockLease): Promise<EmbeddingSyncOutcome> {
  const maxBytes = input.maxBytes ?? embeddingCacheMaxBytesFromEnv();
  let migrated: EmbeddingSyncMigration | undefined;
  if (hasLegacyEmbeddingCache(input.cacheDir)) {
    try {
      const result = await migrateLegacyEmbeddingCache(input.cacheDir, {
        expectedHeader: input.header,
        maxBytes,
        removeSource: input.legacyOwner === true
      });
      migrated = {
        status: result.status,
        vectors: result.vectors,
        skipped: result.skipped,
        ...(result.alreadyHeld ? { alreadyHeld: result.alreadyHeld } : {}),
        ...(result.legacyRemoved ? { legacyRemoved: true } : {}),
        ...(result.quarantinedAs ? { quarantinedAs: result.quarantinedAs } : {}),
        ...(result.reason ? { reason: result.reason } : {})
      };
    } catch (error) {
      recordEmbeddingSyncAttempt(input, "failed", `legacy migration: ${errorText(error)}`);
      throw new Error(`embedding cache legacy migration (${input.cacheDir}) failed: ${errorText(error)}; the legacy file is kept and the conversion resumes after backoff`);
    }
  }
  // Re-gate under the lock: a migrated cache may already be fresh, and a pass that queued behind
  // another writer must not repeat the inventory that writer just completed.
  const gated = embeddingSyncGate(input, true);
  if (gated) return migrated ? { ...gated, migrated } : gated;

  const scopeLabel = `workspace ${JSON.stringify(input.scope.workspaceId)}, project ${JSON.stringify(input.scope.projectId ?? null)}`;
  const cacheKey = resolve(input.cacheDir);
  const scopeKey = JSON.stringify([input.scope.workspaceId, input.scope.projectId ?? null, input.header]);
  const checkpoint = inventoryCheckpoints.get(cacheKey);
  // Invalidate before doing work: a rejected probe/inventory/publish must never leave
  // a previous success eligible to suppress the next repair pass.
  inventoryCheckpoints.delete(cacheKey);
  let watermark: string | undefined;
  let probeFailed = false;
  // Sample before the inventory even without a checkpoint: a post-inventory sample could
  // certify a concurrent write the scan did not observe. This seeds the next cheap pass.
  if (input.fetchRows.probeScope) {
    try {
      watermark = await input.fetchRows.probeScope(input.scope);
    } catch {
      // Missing relationship/schema, unavailable probe or malformed data: do a full scan.
      probeFailed = true;
    }
  }
  const elapsed = checkpoint ? input.now.getTime() - checkpoint.reconciledAt : -1;
  if (watermark !== undefined && checkpoint?.watermark === watermark && checkpoint.scopeKey === scopeKey
    && elapsed >= 0 && elapsed < EMBEDDING_FULL_RECONCILIATION_MS
    && checkpoint.manifest === JSON.stringify(readEmbeddingCacheManifest(input.cacheDir))) {
    try {
      const writer = EmbeddingCacheWriter.open(input.cacheDir, input.header, { maxBytes });
      if (writer.corruptShards.length === 0 && writer.size <= writer.maxVectors) {
        if (!lease.refresh()) {
          recordEmbeddingSyncAttempt(input, "partial", "embedding probe lost the writer lock");
          return { skipped: false, remote: 0, pulled: 0, total: writer.size, reason: "lock lost",
            ...(migrated ? { migrated } : {}) };
        }
        writer.commit({ syncedAt: input.now.toISOString() });
        recordEmbeddingSyncAttempt(input, "complete");
        inventoryCheckpoints.set(cacheKey, { ...checkpoint,
          manifest: JSON.stringify(readEmbeddingCacheManifest(input.cacheDir)) });
        return { skipped: true, remote: writer.size, pulled: 0, total: writer.size, reason: "unchanged",
          ...(migrated ? { migrated } : {}) };
      }
    } catch (error) {
      recordEmbeddingSyncAttempt(input, "failed", `embedding probe cache write failed: ${errorText(error)}`);
      throw error;
    }
  }
  let inventory: EmbeddingAllRow[] | undefined;
  try {
    inventory = await input.fetchRows({ ...input.scope, withVectors: false });
  } catch (error) {
    const message = `embedding inventory (${scopeLabel}) failed: ${errorText(error)}; repair the inventory transport or scope and retry`;
    recordEmbeddingSyncAttempt(input, "failed", message);
    throw new Error(message);
  }
  const identity = (row: { source_kind?: string; id: string }) => JSON.stringify([row.source_kind, row.id]);
  const displayId = (row: { source_kind?: string; id: string }) => `${row.source_kind ?? "unknown"}:${row.id}`;
  // Keep only the identity + hash of each row: the full inventory rows (with their metadata
  // objects) are released before any vector is fetched.
  const expected = new Map<string, { id: string; source_kind?: string; hash: string }>();
  const remoteHashes = new Set<string>();
  {
    const identities = new Set<string>();
    for (const row of inventory) {
      const key = identity(row);
      if (identities.has(key)) {
        const message = `embedding inventory (${scopeLabel}) repeated a row identity ${displayId(row)}; fix the inventory transport or duplicate view rows and retry`;
        recordEmbeddingSyncAttempt(input, "failed", message);
        throw new Error(message);
      }
      identities.add(key);
      const hash = metadataString(row.source_metadata, "embeddingInputHash");
      // Raw model identity is the embedding_all contract; keep legacy metadata compatibility.
      if (!hash || !rowMatchesHeader(row, input.header)) continue;
      expected.set(key, { id: row.id, ...(row.source_kind !== undefined ? { source_kind: row.source_kind } : {}), hash });
      remoteHashes.add(hash);
    }
  }
  inventory = undefined;

  try {
    const outcome = await publishEmbeddingPull(input, { expected, remoteHashes, scopeLabel, maxBytes, migrated, lease, probeFailed });
    const diagnostics = outcome.diagnostics;
    if (watermark !== undefined && !outcome.reason && !diagnostics?.transportFailures
      && !diagnostics?.gone && !diagnostics?.unembeddable) {
      inventoryCheckpoints.set(cacheKey, { scopeKey, watermark, reconciledAt: input.now.getTime(),
        manifest: JSON.stringify(readEmbeddingCacheManifest(input.cacheDir)) });
    }
    return outcome;
  } catch (error) {
    // Any failure after the inventory (ENOSPC/EACCES on a shard or manifest write, a torn shard
    // read) is recorded, so the next cycle backs off instead of re-running inventory + fetch. The
    // ceiling refusal records its own, more specific, outcome before throwing.
    if (!(error instanceof EmbeddingCacheCeilingError)) {
      recordEmbeddingSyncAttempt(input, "failed", `embedding cache write (${scopeLabel}) failed: ${errorText(error)}`);
    }
    throw error;
  }
}

async function publishEmbeddingPull(
  input: SyncScopeEmbeddingsInput,
  context: {
    expected: Map<string, { id: string; source_kind?: string; hash: string }>;
    remoteHashes: Set<string>;
    scopeLabel: string;
    maxBytes: number;
    migrated: EmbeddingSyncMigration | undefined;
    lease: PathLockLease;
    probeFailed: boolean;
  }
): Promise<EmbeddingSyncOutcome> {
  const { expected, remoteHashes, scopeLabel, maxBytes, migrated, lease, probeFailed } = context;
  const identity = (row: { source_kind?: string; id: string }) => JSON.stringify([row.source_kind, row.id]);
  const displayId = (row: { source_kind?: string; id: string }) => `${row.source_kind ?? "unknown"}:${row.id}`;
  const writer = EmbeddingCacheWriter.open(input.cacheDir, input.header, { maxBytes });
  const missingHashes = new Set(diffMissingEmbeddingHashes(writer.heldHashes(), remoteHashes));
  const missing: Array<{ id: string; source_kind?: string; hash: string }> = [];
  const claimed = new Set<string>();
  for (const item of expected.values()) {
    if (missingHashes.has(item.hash) && !claimed.has(item.hash)) {
      claimed.add(item.hash);
      missing.push(item);
    }
  }

  // Only the completed inventory licenses pruning. Vector races and malformed rows must
  // never discard validated progress; every page below is published durably on its own.
  writer.prune(remoteHashes);
  if (writer.size + missingHashes.size > writer.maxVectors) {
    if (lease.refresh()) writer.commit();
    const message = `embedding cache ceiling (${scopeLabel}): ${writer.size} held + ${missingHashes.size} missing vectors exceed the ${writer.maxVectors}-vector ceiling (${maxBytes} bytes of ${input.header.dimensions}-dim float32); not pulling until the next TTL. Raise SERAI_EMBEDDING_CACHE_MAX_BYTES or narrow the mirror scope`;
    recordEmbeddingSyncAttempt(input, "ceiling", message, maxBytes);
    throw new EmbeddingCacheCeilingError(message);
  }

  const remainingHashes = new Set(missingHashes);
  const diagnostics: EmbeddingSyncDiagnostics = {
    gone: 0, unembeddable: 0, transportFailures: 0, goneIds: [], unembeddableIds: [], transportIds: [],
    ...(probeFailed ? { probeFailures: 1 } : {})
  };
  if (writer.corruptShards.length) {
    diagnostics.corruptShards = writer.corruptShards.length;
    diagnostics.corruptShardFiles = writer.corruptShards.slice(0, 5);
  }
  const sample = (ids: string[], row: { source_kind?: string; id: string }) => {
    if (ids.length < 5) ids.push(displayId(row));
  };
  const requestedBatch = input.vectorBatch ?? DEFAULT_VECTOR_FETCH_BATCH;
  const batch = Number.isFinite(requestedBatch) && requestedBatch > 0
    ? Math.max(1, Math.floor(requestedBatch))
    : DEFAULT_VECTOR_FETCH_BATCH;
  let pulled = 0;
  // Lost the writer lock (a >max-age stall, e.g. laptop sleep, let another writer reclaim it):
  // publish nothing more — the other writer owns the cache now — and report it once.
  let lockLost = false;
  for (let offset = 0; offset < missing.length; offset += batch) {
    const chunk = missing.slice(offset, offset + batch).filter(({ hash }) => remainingHashes.has(hash));
    if (chunk.length === 0) continue;
    const requestedIds = new Set(chunk.map(({ id }) => id));
    let rows: EmbeddingAllRow[];
    try {
      rows = await input.fetchRows({ ...input.scope,
        ids: [...requestedIds], withVectors: true });
    } catch {
      diagnostics.transportFailures += 1;
      for (const item of chunk) sample(diagnostics.transportIds, item);
      continue;
    }
    const returned = new Set<string>();
    const page: EmbeddingCacheEntry[] = [];
    const pageHashes = new Set<string>();
    for (const row of rows) {
      const key = identity(row);
      if (!requestedIds.has(row.id)) continue;
      returned.add(key);
      const target = expected.get(key);
      if (!target || !remainingHashes.has(target.hash) || pageHashes.has(target.hash)
        || metadataString(row.source_metadata, "embeddingInputHash") !== target.hash
        || !rowMatchesHeader(row, input.header)) continue;
      const vector = parseEmbeddingVector(row.embedding);
      if (!vector || vector.length !== input.header.dimensions) continue;
      // An id filter can return multiple union arms, including a later batch's identity.
      // Publish every expected valid vector now rather than refetching and risking its loss.
      page.push({ hash: target.hash, vector });
      pageHashes.add(target.hash);
    }
    // Refresh-and-verify the lock before every publish: it keeps a long pass from looking idle
    // (the max age), and a pass whose lock was taken over stops before writing another page.
    if (!lease.refresh()) {
      lockLost = true;
      break;
    }
    // Durable progress per page: a later transport failure or crash never re-pulls these.
    writer.append(page);
    for (const entry of page) remainingHashes.delete(entry.hash);
    pulled += page.length;
    for (const item of chunk) {
      const key = identity(item);
      if (!returned.has(key)) {
        expected.delete(key); // deleted between inventory and vector fetch
        diagnostics.gone += 1;
        sample(diagnostics.goneIds, item);
        continue;
      }
      if (remainingHashes.has(item.hash)) {
        // Also covers rows whose content/embedding space changed during the pull.
        diagnostics.unembeddable += 1;
        sample(diagnostics.unembeddableIds, item);
      }
    }
  }

  const remote = new Set([...expected.values()].map(({ hash }) => hash)).size;
  const reportDiagnostics = diagnostics.gone || diagnostics.unembeddable || diagnostics.transportFailures || diagnostics.corruptShards || diagnostics.probeFailures;
  if (lockLost || !lease.refresh()) {
    recordEmbeddingSyncAttempt(input, "partial", `embedding cache writer lock (${scopeLabel}) was taken over by another writer; stopped after ${pulled} vector(s)`);
    return { skipped: false, remote, pulled, total: writer.size, reason: "lock lost",
      ...(reportDiagnostics ? { diagnostics } : {}),
      ...(migrated ? { migrated } : {}) };
  }
  const complete = diagnostics.transportFailures === 0;
  writer.commit(complete ? { syncedAt: input.now.toISOString() } : {});
  recordEmbeddingSyncAttempt(input, complete ? "complete" : "partial",
    complete ? undefined : `${diagnostics.transportFailures} vector request(s) failed; ${remainingHashes.size} vector(s) still missing`);
  return { skipped: false, remote, pulled, total: writer.size,
    ...(reportDiagnostics ? { diagnostics } : {}),
    ...(migrated ? { migrated } : {}) };
}
