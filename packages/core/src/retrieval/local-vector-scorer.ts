import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_INPUT_VERSION,
  type EmbeddingProvider
} from "../embedding.js";
import { cosineSimilarity } from "../skill-forge/embeddings.js";
import {
  EMBEDDING_CACHE_SCHEMA_VERSION,
  acquireEmbeddingVectorStore,
  describeEmbeddingCacheSyncIssue,
  embeddingCacheHeadersMatch,
  embeddingCacheMaxVectors,
  embeddingCacheReaderMaxBytes,
  hasLegacyEmbeddingCache,
  readEmbeddingCacheManifest,
  readEmbeddingCacheSyncState,
  type EmbeddingCacheHeader,
  type EmbeddingCacheManifest
} from "../store/embedding-cache.js";
// Same predicate `supabase/runtime-config.isTransientHydrationError` delegates to, imported
// from its own module so the retrieval arm does not link `@supabase/supabase-js` for a
// pure error classifier (hook-import-graph ratchet).
import { isTransientInfrastructureError } from "../store/transient-retry.js";
import { createRetrievalEmbeddingProvider } from "./embedding-provider.js";
import { buildRetrievalDocumentEmbeddingRequest, retrievalEmbeddingInputHash } from "./embedding-keys.js";
import type { SemanticVectorScorerFactory } from "./engine.js";

// Local vector cache READ path (ADR adr-local-first-hook-sync-v1 §4.3, phase P3). The on-demand
// hub_get_context_frame ranks with real cosine over the daemon-mirrored document vectors instead
// of the pgvector RPC — no network on the hot read. This builds the host scorer factory the
// engine's retrieveForContextWithVectors calls: load the local cache, embed the QUERY once
// (offline via the deterministic provider, or a single Gemini call), and return a per-record
// scorer that recomputes each record's embeddingInputHash (the cross-store join key — the SAME
// recipe the write path used, so the mirrored vector is found) and cosines it against the query.
//
// Any of: a header mismatch (provider/model/dims/version drift — a query vector cannot share a
// document space it was not embedded into), a stale or empty cache, or a query-embed failure
// returns undefined so the engine degrades to its lexical signal. The frame is ALWAYS served,
// just without the semantic leg. Vectors are never recomputed locally — only mirrored ones are
// scored; an un-mirrored record returns undefined and the engine falls back per-record.
//
// Memory discipline (syncbloat-0923): the health gates read ONLY the small manifest (stat-memoized,
// so an unchanged cache is not even re-parsed). The vector index is built lazily, after every gate
// and the query embed pass, and is shared per process: a long-lived MCP server re-uses one store
// across context builds until the daemon publishes a new generation. Vectors are read one at a
// time with positional reads, so no consumer ever materializes the cache.
//
// This stack lives in core (moved from apps/cli, ctx-audit-v1 P2) so every surface — the CLI
// `hub` command AND the MCP server — ranks the in-core retrieval arm identically. The compat
// re-export at apps/cli/src/embedding-rank.ts keeps existing CLI import sites compiling.

export const DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS = 3_600_000; // 1h — a cache older than this is stale.
const LOCAL_VECTOR_QUERY_EMBED_RETRIES = 1;
const LOCAL_VECTOR_QUERY_EMBED_RETRY_BACKOFF_MS = 100;

// The cache header for a provider: the local rank path recomputes each record's
// embeddingInputHash with these values, so they MUST equal what the write path used (same env,
// same provider — createRetrievalEmbeddingProvider). A change discards + re-pulls the cache.
export function embeddingCacheHeaderForProvider(provider: Pick<EmbeddingProvider, "name" | "defaultModel">): EmbeddingCacheHeader {
  return {
    schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
    provider: provider.name,
    model: provider.defaultModel,
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    inputVersion: GEMINI_EMBEDDING_INPUT_VERSION
  };
}

// The frame's freshness gate for the local cache. A cache the daemon has not refreshed within this
// window is treated as stale ⇒ the semantic leg is skipped (lexical frame) until the next pull.
export function embeddingCacheMaxAgeMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SERAI_EMBEDDING_CACHE_MAX_AGE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS;
}

// SERAI_RETRIEVAL_LOCAL_VECTOR kill-switch: "0" / "false" / "off" forces the lexical-only frame
// (no cache read, no query embed). Anything else — including unset — leaves the local vector leg
// ON, which is the default. The escape hatch exists so a suspected ranking regression can be
// isolated to this path without a redeploy.
export function localVectorRankingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SERAI_RETRIEVAL_LOCAL_VECTOR?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

export interface LocalVectorScorerFactoryInput {
  cacheDir: string;
  provider: EmbeddingProvider;
  now: Date;
  maxAgeMs: number;
  signal?: AbortSignal;
}

export type LocalVectorUnavailableReason =
  | "local vector cache missing"
  | "local vector cache awaiting migration"
  | "local vector cache header mismatch"
  | "local vector cache stale"
  | "local vector cache empty"
  | "local vector cache over ceiling"
  | "local vector cache frozen at ceiling"
  | "local vector cache unreadable"
  | "local vector provider unavailable"
  | "local vector query embedding failed"
  | "local vector query embedding empty";

export type LocalVectorCacheHealth =
  | { enabled: false; status: "disabled"; reason: "local vector ranking disabled" }
  | { enabled: true; status: "unbound"; reason: "local vector cache unbound" }
  | {
      enabled: true;
      status: "ready" | "degraded";
      cacheDir: string;
      reason?: LocalVectorUnavailableReason;
      /** Operator-facing cause and remedy, e.g. the byte ceiling a frozen cache stopped at. */
      detail?: string;
      syncedAt?: string;
      ageMs?: number;
      maxAgeMs: number;
      vectorCount?: number;
      header?: {
        provider: string;
        model: string;
        dimensions: number;
        inputVersion: string;
      };
    };

type LocalVectorCacheInspection = LocalVectorCacheHealth & { manifest?: EmbeddingCacheManifest };

function inspectLocalVectorCacheFile(input: {
  cacheDir?: string;
  provider?: EmbeddingProvider;
  now: Date;
  maxAgeMs: number;
  enabled?: boolean;
}): LocalVectorCacheInspection {
  if (input.enabled === false) return { enabled: false, status: "disabled", reason: "local vector ranking disabled" };
  if (!input.cacheDir) return { enabled: true, status: "unbound", reason: "local vector cache unbound" };
  if (!input.provider) {
    return {
      enabled: true,
      status: "degraded",
      cacheDir: input.cacheDir,
      reason: "local vector provider unavailable",
      maxAgeMs: input.maxAgeMs
    };
  }
  const header = embeddingCacheHeaderForProvider(input.provider);
  // Freshness BEFORE load: only the manifest is read here, never a shard.
  const manifest = readEmbeddingCacheManifest(input.cacheDir);
  if (!manifest) {
    return {
      enabled: true,
      status: "degraded",
      cacheDir: input.cacheDir,
      // A legacy single-file cache is never parsed by a reader; the daemon converts it once.
      reason: hasLegacyEmbeddingCache(input.cacheDir) ? "local vector cache awaiting migration" : "local vector cache missing",
      maxAgeMs: input.maxAgeMs,
      header
    };
  }
  const ageMs = input.now.getTime() - Date.parse(manifest.syncedAt);
  const finiteAgeMs = Number.isFinite(ageMs) ? ageMs : undefined;
  const vectorCount = manifest.vectorCount;
  const base = {
    enabled: true as const,
    cacheDir: input.cacheDir,
    syncedAt: manifest.syncedAt,
    ageMs: finiteAgeMs,
    maxAgeMs: input.maxAgeMs,
    vectorCount,
    header
  };
  if (!embeddingCacheHeadersMatch(manifest, header)) {
    return { ...base, status: "degraded", reason: "local vector cache header mismatch" };
  }
  // The daemon refused to grow the cache past its byte ceiling: it is frozen (every pass refuses
  // until the operator raises the ceiling), so say so instead of letting it read as merely stale.
  const frozen = describeEmbeddingCacheSyncIssue(readEmbeddingCacheSyncState(input.cacheDir));
  if (frozen) {
    return { ...base, status: "degraded", reason: "local vector cache frozen at ceiling", detail: frozen };
  }
  if (finiteAgeMs === undefined || finiteAgeMs > input.maxAgeMs) {
    return { ...base, status: "degraded", reason: "local vector cache stale" };
  }
  if (vectorCount === 0) {
    return { ...base, status: "degraded", reason: "local vector cache empty" };
  }
  if (vectorCount > embeddingCacheMaxVectors(manifest.dimensions, embeddingCacheReaderMaxBytes(manifest))) {
    return { ...base, status: "degraded", reason: "local vector cache over ceiling" };
  }
  return { ...base, status: "ready", manifest };
}

export function inspectLocalVectorCache(input: {
  cacheDir?: string;
  provider?: EmbeddingProvider;
  now: Date;
  maxAgeMs: number;
  enabled?: boolean;
}): LocalVectorCacheHealth {
  const { manifest: _manifest, ...health } = inspectLocalVectorCacheFile(input);
  return health;
}

async function embedLocalVectorQueryWithRetry(
  provider: EmbeddingProvider,
  request: Parameters<EmbeddingProvider["embed"]>[0]
): Promise<Awaited<ReturnType<EmbeddingProvider["embed"]>>> {
  let attempt = 0;
  while (true) {
    request.signal?.throwIfAborted();
    try {
      const result = await provider.embed(request);
      request.signal?.throwIfAborted();
      return result;
    } catch (error) {
      request.signal?.throwIfAborted();
      if (attempt >= LOCAL_VECTOR_QUERY_EMBED_RETRIES || !isTransientInfrastructureError(error)) {
        throw error;
      }
      await delay(LOCAL_VECTOR_QUERY_EMBED_RETRY_BACKOFF_MS * 2 ** attempt, undefined, { signal: request.signal });
      attempt += 1;
    }
  }
}

function usableLocalVector(vector: readonly number[] | Float32Array): boolean {
  let nonzero = false;
  for (const value of vector) {
    if (!Number.isFinite(value)) return false;
    if (value !== 0) nonzero = true;
  }
  return nonzero;
}

// Build the host's SemanticVectorScorerFactory over a local embedding cache + provider. The
// returned factory is async and embeds the query lazily (only when the engine actually invokes
// it, i.e. when there is something to rank), and only after the cheap header/staleness/emptiness
// gates pass — so a cold or stale cache costs no query embed at all, and no index load either.
export function buildLocalVectorScorerFactory(input: LocalVectorScorerFactoryInput): SemanticVectorScorerFactory {
  const header = embeddingCacheHeaderForProvider(input.provider);
  let unavailableReason: LocalVectorUnavailableReason | undefined;
  const factory = (async (query) => {
    unavailableReason = undefined;
    const health = inspectLocalVectorCacheFile({ ...input, enabled: true });
    if (health.status !== "ready" || !health.manifest) {
      unavailableReason = health.status === "degraded" ? health.reason : "local vector cache missing";
      return undefined;
    }
    const manifest = health.manifest;
    let queryVector: number[];
    try {
      const embedded = await embedLocalVectorQueryWithRetry(input.provider, {
        text: query.text,
        task: query.task,
        dimensions: header.dimensions,
        ...((query.signal ?? input.signal) ? { signal: query.signal ?? input.signal } : {})
      });
      queryVector = embedded.vector;
    } catch {
      (query.signal ?? input.signal)?.throwIfAborted();
      unavailableReason = "local vector query embedding failed";
      return undefined; // a query-embed failure (no/elapsed Gemini quota, network) ⇒ lexical frame.
    }
    if (queryVector.length === 0) {
      unavailableReason = "local vector query embedding empty";
      return undefined;
    }
    if (!usableLocalVector(queryVector)) {
      unavailableReason = "local vector query embedding failed";
      return undefined;
    }
    // Index only now (all gates passed, query embedded); an unchanged generation re-uses the
    // process-shared store without touching a shard.
    const store = acquireEmbeddingVectorStore(input.cacheDir, { manifest });
    if (!store || store.size === 0) {
      unavailableReason = "local vector cache unreadable";
      return undefined;
    }
    const scratch = new Float32Array(store.header.dimensions);
    return (record) => {
      const hash = retrievalEmbeddingInputHash(
        buildRetrievalDocumentEmbeddingRequest(record),
        header.provider,
        header.model
      );
      const vector = store.get(hash, scratch);
      // Check the entire stored vector, including any tail outside the query's common prefix.
      // Invalid/zero vectors are missing semantic evidence; an orthogonal valid vector scores 0.
      if (!vector || !usableLocalVector(vector)) return undefined;
      // cosineSimilarity only indexes and reads .length, so a Float32Array is scored by the exact
      // same arithmetic as before; a corrupt (non-finite) vector degrades that record to lexical.
      const score = cosineSimilarity(queryVector, vector as unknown as number[]);
      return Number.isFinite(score) ? score : undefined;
    };
  }) as SemanticVectorScorerFactory;
  factory.unavailableReason = () => unavailableReason;
  return factory;
}

/**
 * Resolve a host SemanticVectorScorerFactory for an on-demand context/frame build, or undefined to
 * leave the in-core retrieval arm lexical. Undefined when: the kill-switch is set
 * (localVectorRankingEnabled === false), the caller forces a cache-bypassing rebuild
 * (forceRefresh), or the surface has no bound cache dir (no project binding). Otherwise it builds a
 * factory over the mirrored local vector cache. This is the surface-neutral generalization of the
 * CLI's former local `resolveLocalVectorScorerFactory` (ctx-audit-v1 P2): every host that assembles
 * a context bundle — CLI and MCP — resolves the semantic arm through this one helper so they rank
 * identically. `createRetrievalEmbeddingProvider` never throws at construction (a keyless Gemini
 * provider just fails the query embed later, which the factory catches → lexical), so no guard here.
 */
export function resolveLocalVectorScorerFactory(options: {
  cacheDir?: string;
  forceRefresh?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): SemanticVectorScorerFactory | undefined {
  const env = options.env ?? process.env;
  if (!localVectorRankingEnabled(env)) return undefined;
  if (options.forceRefresh) return undefined;
  if (!options.cacheDir) return undefined;
  return buildLocalVectorScorerFactory({
    cacheDir: options.cacheDir,
    provider: createRetrievalEmbeddingProvider(env),
    now: options.now ?? new Date(),
    maxAgeMs: embeddingCacheMaxAgeMsFromEnv(env),
    signal: options.signal
  });
}
