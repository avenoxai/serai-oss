import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  GEMINI_EMBEDDING_INPUT_VERSION,
  prepareGeminiEmbeddingText,
  type EmbeddingProvider,
  type EmbeddingRequest,
  type EmbeddingResult,
  type EmbeddingTaskType
} from "./embedding.js";
import { sha256 } from "./receipt.js";
import { knobNumber } from "./tuning/index.js";

// ctx-audit-v1 P1a: query-embedding memoization.
//
// Every context frame and document search embedded its query fresh — one Gemini
// embedContent HTTP call per interaction, the dominant recurring embedding cost
// (the write path is already content-hash-skipped). A query vector is a pure
// function of (provider, model, dimensions, task, prepared text), so it is safe
// to memoize aggressively: the TTL guards provider-side config drift, not data
// freshness.
//
// Two layers, both fail-open:
// - in-process LRU — covers the long-lived MCP server and repeat queries inside
//   one process;
// - optional disk store — covers the CLI's process-per-invocation reality, where
//   an in-process cache alone never hits (retrieval/engine.ts documents the same
//   limitation for its result cache).
// Cache-file header mismatches (provider/model/dims/input version) discard the
// file, mirroring store/embedding-cache.ts. Disk errors never fail an embed.

const QUERY_CACHE_FILE = "query-embeddings.json";
const QUERY_CACHE_FILE_VERSION = 1;

const CACHEABLE_QUERY_TASKS: ReadonlySet<EmbeddingTaskType> = new Set(["retrieval_query", "code_retrieval_query"]);

interface QueryEmbeddingCacheEntry {
  model: string;
  dimensions: number;
  vector: number[];
  tokenCount?: number;
  storedAt: number;
}

interface QueryEmbeddingCacheFile {
  fileVersion: number;
  provider: string;
  model: string;
  inputVersion: string;
  entries: Record<string, QueryEmbeddingCacheEntry>;
}

export interface QueryEmbeddingCacheOptions {
  /** Entry lifetime; defaults to knob embedding.queryCacheTtlMs. */
  ttlMs?: number;
  /** LRU capacity; defaults to knob embedding.queryCacheMaxEntries. */
  maxEntries?: number;
  /** Persist entries under <dir>/query-embeddings.json; omit for in-process only. */
  dir?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface QueryEmbeddingCacheStats {
  hits: number;
  misses: number;
  diskHits: number;
}

interface InFlightEmbedding {
  promise: Promise<EmbeddingResult>;
  controller: AbortController;
  abortableCallers: number;
  hasSignalFreeCaller: boolean;
}

export function queryEmbeddingCacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.SERAI_QUERY_EMBED_CACHE?.trim().toLowerCase();
  return flag === "0" || flag === "off" || flag === "false";
}

export function defaultQueryEmbeddingCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SERAI_QUERY_EMBED_CACHE_DIR?.trim();
  if (configured) return configured;
  return join(homedir(), ".serai", "cache");
}

export function queryEmbeddingCacheKey(provider: EmbeddingProvider, input: EmbeddingRequest): string {
  return sha256({
    inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
    provider: provider.name,
    model: input.model ?? provider.defaultModel,
    dimensions: input.dimensions ?? 0,
    task: input.task ?? "none",
    prepared: prepareGeminiEmbeddingText(input)
  });
}

export class QueryEmbeddingCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly dir?: string;
  private readonly now: () => number;
  private readonly memory = new Map<string, QueryEmbeddingCacheEntry>();
  private readonly inFlight = new Map<string, InFlightEmbedding>();
  private diskLoadedFor?: string;
  readonly stats: QueryEmbeddingCacheStats = { hits: 0, misses: 0, diskHits: 0 };

  constructor(options: QueryEmbeddingCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? knobNumber("embedding.queryCacheTtlMs");
    this.maxEntries = options.maxEntries ?? knobNumber("embedding.queryCacheMaxEntries");
    this.dir = options.dir;
    this.now = options.now ?? Date.now;
  }

  /** Memoize `embed(input)` for cacheable query tasks; pass everything else through. */
  async embedThrough(provider: EmbeddingProvider, input: EmbeddingRequest): Promise<EmbeddingResult> {
    if (!input.task || !CACHEABLE_QUERY_TASKS.has(input.task)) {
      return provider.embed(input);
    }
    input.signal?.throwIfAborted();
    const key = queryEmbeddingCacheKey(provider, input);
    const cached = this.get(provider, key, input.dimensions);
    if (cached) {
      this.stats.hits += 1;
      return cached;
    }
    const pending = this.inFlight.get(key);
    if (pending) return this.awaitForCaller(key, pending, input.signal);
    this.stats.misses += 1;
    const controller = new AbortController();
    const sharedInput = { ...input, signal: controller.signal };
    let entry!: InFlightEmbedding;
    const promise = Promise.resolve(provider.embed(sharedInput)).then(
      (result) => {
        if (!controller.signal.aborted) this.set(provider, key, result);
        return result;
      }
    ).finally(() => {
      if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
    });
    entry = { promise, controller, abortableCallers: 0, hasSignalFreeCaller: false };
    this.inFlight.set(key, entry);
    return this.awaitForCaller(key, entry, input.signal);
  }

  private awaitForCaller(key: string, entry: InFlightEmbedding, signal?: AbortSignal): Promise<EmbeddingResult> {
    if (!signal) {
      entry.hasSignalFreeCaller = true;
      return entry.promise;
    }
    if (signal.aborted) {
      if (!entry.hasSignalFreeCaller && entry.abortableCallers === 0) this.abortInFlight(key, entry, signal.reason);
      return Promise.reject(signal.reason);
    }

    entry.abortableCallers += 1;
    return new Promise((resolve, reject) => {
      let waiting = true;
      const finish = () => {
        if (!waiting) return;
        waiting = false;
        signal.removeEventListener("abort", onAbort);
        entry.abortableCallers -= 1;
      };
      const onAbort = () => {
        finish();
        reject(signal.reason);
        if (!entry.hasSignalFreeCaller && entry.abortableCallers === 0) this.abortInFlight(key, entry, signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (result) => {
          finish();
          resolve(result);
        },
        (error: unknown) => {
          finish();
          reject(error);
        }
      );
    });
  }

  private abortInFlight(key: string, entry: InFlightEmbedding, reason: unknown): void {
    entry.controller.abort(reason);
    if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
  }

  private get(provider: EmbeddingProvider, key: string, requestedDimensions?: number): EmbeddingResult | undefined {
    this.ensureDiskLoaded(provider);
    const entry = this.memory.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.storedAt > this.ttlMs) {
      this.memory.delete(key);
      return undefined;
    }
    // The key is a hash that already covers the requested dimensions, so an entry of another
    // width under it was not produced for this request (an edited or damaged cache file). Load
    // validation cannot see that: the entry is self-consistent. Drop it and recompute.
    if (requestedDimensions !== undefined && entry.dimensions !== requestedDimensions) {
      this.memory.delete(key);
      return undefined;
    }
    // LRU touch: re-insert so Map iteration order tracks recency.
    this.memory.delete(key);
    this.memory.set(key, entry);
    return {
      model: entry.model,
      dimensions: entry.dimensions,
      vector: entry.vector,
      ...(entry.tokenCount !== undefined ? { usage: { tokenCount: entry.tokenCount } } : {})
    };
  }

  private set(provider: EmbeddingProvider, key: string, result: EmbeddingResult): void {
    const entry: QueryEmbeddingCacheEntry = {
      model: result.model,
      dimensions: result.dimensions,
      vector: result.vector,
      ...(result.usage?.tokenCount !== undefined ? { tokenCount: result.usage.tokenCount } : {}),
      storedAt: this.now()
    };
    this.memory.delete(key);
    this.memory.set(key, entry);
    while (this.memory.size > this.maxEntries) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
    this.writeDisk(provider);
  }

  private headerFor(provider: EmbeddingProvider): Omit<QueryEmbeddingCacheFile, "entries"> {
    return {
      fileVersion: QUERY_CACHE_FILE_VERSION,
      provider: provider.name,
      model: provider.defaultModel,
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION
    };
  }

  private ensureDiskLoaded(provider: EmbeddingProvider): void {
    if (!this.dir || this.diskLoadedFor === provider.name) return;
    this.diskLoadedFor = provider.name;
    try {
      const path = join(this.dir, QUERY_CACHE_FILE);
      if (!existsSync(path)) return;
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<QueryEmbeddingCacheFile>;
      if (
        parsed.fileVersion !== QUERY_CACHE_FILE_VERSION ||
        parsed.provider !== provider.name ||
        parsed.model !== provider.defaultModel ||
        parsed.inputVersion !== GEMINI_EMBEDDING_INPUT_VERSION ||
        !parsed.entries || typeof parsed.entries !== "object"
      ) {
        return;
      }
      const cutoff = this.now() - this.ttlMs;
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (
          !entry ||
          typeof entry.model !== "string" ||
          entry.model.length === 0 ||
          !Number.isInteger(entry.dimensions) ||
          entry.dimensions <= 0 ||
          !Array.isArray(entry.vector) ||
          entry.vector.length !== entry.dimensions ||
          entry.vector.some((value) => typeof value !== "number" || !Number.isFinite(value)) ||
          (entry.tokenCount !== undefined &&
            (!Number.isInteger(entry.tokenCount) || entry.tokenCount < 0)) ||
          typeof entry.storedAt !== "number" ||
          !Number.isFinite(entry.storedAt)
        ) continue;
        if (entry.storedAt < cutoff) continue;
        if (this.memory.size >= this.maxEntries) break;
        const loaded: QueryEmbeddingCacheEntry = {
          model: entry.model,
          dimensions: entry.dimensions,
          vector: entry.vector,
          ...(typeof entry.tokenCount === "number" ? { tokenCount: entry.tokenCount } : {}),
          storedAt: entry.storedAt
        };
        if (!this.memory.has(key)) this.memory.set(key, loaded);
        this.stats.diskHits += 1;
      }
    } catch {
      // Corrupt or unreadable cache file — treat as empty; the next set() rewrites it.
    }
  }

  private writeDisk(provider: EmbeddingProvider): void {
    if (!this.dir) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const file: QueryEmbeddingCacheFile = {
        ...this.headerFor(provider),
        entries: Object.fromEntries(this.memory)
      };
      const path = join(this.dir, QUERY_CACHE_FILE);
      // Unique per write and created exclusively: a leftover from an earlier writer that had the
      // same process id is never reopened, and two caches in one process never share a name.
      const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
      try {
        writeFileSync(tmp, JSON.stringify(file), { encoding: "utf8", flag: "wx" });
        renameSync(tmp, path);
      } finally {
        // A no-op after a successful rename; otherwise it removes only this write's own file.
        rmSync(tmp, { force: true });
      }
    } catch {
      // Read-only disk, permission failure, concurrent writer — never fail the embed.
    }
  }
}

/**
 * Wrap a provider so cacheable query-task embeds are memoized. Document-task
 * embeds pass straight through (the write path is content-hash-skipped upstream),
 * and `embedBatch` stays delegated so bounded batch indexing is unaffected.
 */
export function withQueryEmbeddingCache(provider: EmbeddingProvider, cache: QueryEmbeddingCache): EmbeddingProvider {
  const wrapped: EmbeddingProvider = {
    name: provider.name,
    defaultModel: provider.defaultModel,
    embed: (input) => cache.embedThrough(provider, input)
  };
  if (provider.embedBatch) {
    wrapped.embedBatch = provider.embedBatch.bind(provider);
  }
  return wrapped;
}
