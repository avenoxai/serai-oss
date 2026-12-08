import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 2 (hub-tuning-v1.md §5): embedding batch/backoff knobs (model/dimensions are class P — stay constants).
// Consumers import accessors (knobNumber et al.), never these literals.

export const embeddingKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "embedding.geminiBatchLimit": {
    value: 100,
    class: "S",
    mutable: false,
    bounds: { min: 1, max: 100, scale: "linear" },
    subsystem: "embedding",
    rationale: "Max Gemini provider batch size; raising it may hit provider API limits."
  },
  "embedding.defaultBatchConcurrency": {
    value: 2,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 8, scale: "linear" },
    subsystem: "embedding",
    rationale: "Default concurrent embedding batches; raising it may hit rate limits but speeds indexing."
  },
  "embedding.defaultRateLimitRetries": {
    value: 2,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 6, scale: "linear" },
    subsystem: "embedding",
    rationale: "Default embedding rate-limit retries; raising it improves resilience but delays hard failures."
  },
  "embedding.defaultRateLimitBackoffMs": {
    value: 250,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 5000, scale: "linear" },
    subsystem: "embedding",
    rationale: "Initial embedding rate-limit backoff; raising it is gentler but slower."
  },
  // ctx-audit-v1 P1a: query-side embedding memoization. A query's vector is a pure
  // function of (provider, model, dims, task, prepared text) — the TTL guards config
  // drift the cache header doesn't capture, not data freshness.
  "embedding.queryCacheTtlMs": {
    value: 24 * 60 * 60 * 1000,
    class: "T",
    mutable: true,
    bounds: { min: 60_000, max: 30 * 24 * 60 * 60 * 1000, scale: "log" },
    subsystem: "embedding",
    rationale: "Query-embedding cache entry lifetime; longer TTL saves more Gemini calls, shorter bounds exposure to provider-side embedding drift."
  },
  "embedding.queryCacheMaxEntries": {
    value: 200,
    class: "S",
    mutable: false,
    bounds: { min: 25, max: 2000, scale: "linear" },
    subsystem: "embedding",
    rationale: "Query-embedding cache capacity guard; each entry stores a 1536-dim vector (~30KB JSON), so the cap bounds disk/memory growth."
  },
  // ctx-audit-v1 P1d: whole-record embeds (memories/receipts/skills/tools/chats bypass
  // the document chunker) cap their content field so an oversized record cannot blow
  // past the embedding model's input window and truncate at an undefined server-side
  // point. Small records keep their existing embeddingInputHash — only oversized rows
  // re-embed once when this lands.
  "embedding.recordEmbedMaxTokens": {
    value: 2000,
    class: "T",
    mutable: true,
    bounds: { min: 256, max: 8192, scale: "log" },
    subsystem: "embedding",
    rationale: "Content-token ceiling for unchunked record embeds; lower loses tail context in the vector, higher risks provider-side truncation."
  },
  "embedding.maintenanceIntervalMs": {
    value: 15 * 60_000,
    class: "T",
    mutable: true,
    bounds: { min: 60_000, max: 24 * 60 * 60_000, scale: "log" },
    subsystem: "embedding",
    rationale: "Background retrieval-index maintenance interval; longer windows reduce vector scans but delay repair."
  },
  "embedding.readEnsureIntervalMs": {
    value: 60_000,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 60 * 60_000, scale: "log" },
    subsystem: "embedding",
    rationale: "DEPRECATED accepted no-op. Read-owned embedding repair was removed; retain this key so stored workspace overrides and installed tunings continue to resolve."
  }
});
