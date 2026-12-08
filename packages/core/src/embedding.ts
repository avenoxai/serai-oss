import { knobNumber } from "./tuning/index.js";

/**
 * Embedding-space name stamped by `GeminiEmbeddingProvider` (`provider.name`). Exported so the
 * stored-identity layer can key its per-space canonicalization off one source of truth instead of
 * re-typing the literal at every seam.
 */
export const GEMINI_EMBEDDING_PROVIDER_NAME = "gemini";
// class P (protocol invariant) — hub-tuning-v1.md
export const DEFAULT_GEMINI_EMBEDDING_MODEL = "google/gemini-embedding-2";
export const FALLBACK_GEMINI_TEXT_EMBEDDING_MODEL = "google/gemini-embedding-001";
export const DEFAULT_GEMINI_DIRECT_EMBEDDING_MODEL = "gemini-embedding-2";
export const LEGACY_GEMINI_EMBEDDING_2_PREVIEW_MODEL = "google/gemini-embedding-2-preview";
export const LEGACY_GEMINI_DIRECT_EMBEDDING_2_PREVIEW_MODEL = "gemini-embedding-2-preview";
export const FALLBACK_GEMINI_DIRECT_TEXT_EMBEDDING_MODEL = "gemini-embedding-001";
// class P (protocol invariant) — hub-tuning-v1.md
export const DEFAULT_EMBEDDING_DIMENSIONS = 1536;
// class P (protocol invariant) — hub-tuning-v1.md
export const GEMINI_EMBEDDING_INPUT_VERSION = "gemini-embedding-2-task-prefix-v1";
export const GEMINI_BATCH_EMBED_LIMIT = knobNumber("embedding.geminiBatchLimit");
export const DEFAULT_EMBEDDING_BATCH_CONCURRENCY = knobNumber("embedding.defaultBatchConcurrency");
export const DEFAULT_EMBEDDING_RATE_LIMIT_RETRIES = knobNumber("embedding.defaultRateLimitRetries");
export const DEFAULT_EMBEDDING_RATE_LIMIT_BACKOFF_MS = knobNumber("embedding.defaultRateLimitBackoffMs");

export type EmbeddingTaskType =
  | "retrieval_document"
  | "retrieval_query"
  | "code_retrieval_query"
  | "semantic_similarity"
  | "classification"
  | "clustering"
  | "question_answering"
  | "fact_verification";

export interface EmbeddingRequest {
  text: string;
  model?: string;
  dimensions?: number;
  task?: EmbeddingTaskType;
  title?: string;
  metadata?: Record<string, unknown>;
  /**
   * Optional caller-supplied abort signal. When it (or the provider-level
   * `timeoutMs` deadline) fires, the underlying fetch is aborted instead of
   * hanging unbounded — critical on the latency-sensitive boot path.
   */
  signal?: AbortSignal;
}

export interface EmbeddingResult {
  model: string;
  dimensions: number;
  vector: number[];
  usage?: {
    tokenCount?: number;
  };
}

export interface EmbeddingProvider {
  readonly name: string;
  readonly defaultModel: string;
  embed(input: EmbeddingRequest): Promise<EmbeddingResult>;
  embedBatch?(inputs: EmbeddingRequest[]): Promise<EmbeddingResult[]>;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
type SleepLike = (ms: number) => Promise<void>;

export interface BoundedEmbeddingBatchOptions {
  batchSize?: number;
  concurrency?: number;
  maxRetries?: number;
  initialBackoffMs?: number;
  sleep?: SleepLike;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export function embeddingBatchSizeFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return Math.min(GEMINI_BATCH_EMBED_LIMIT, positiveInt(env.SERAI_DOC_EMBED_BATCH_SIZE, GEMINI_BATCH_EMBED_LIMIT));
}

export function embeddingBatchConcurrencyFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.SERAI_DOC_EMBED_CONCURRENCY, DEFAULT_EMBEDDING_BATCH_CONCURRENCY);
}

export function embeddingRateLimitRetriesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.SERAI_DOC_EMBED_RATE_LIMIT_RETRIES);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_EMBEDDING_RATE_LIMIT_RETRIES;
  return Math.floor(parsed);
}

function embeddingRateLimitBackoffMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.SERAI_DOC_EMBED_RATE_LIMIT_BACKOFF_MS);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_EMBEDDING_RATE_LIMIT_BACKOFF_MS;
  return Math.floor(parsed);
}

export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:^|[^0-9])429(?:[^0-9]|$)|rate.?limit|quota|resource_exhausted/i.test(message);
}

type RateLimitRetryOptions = {
  maxRetries: number;
  initialBackoffMs: number;
  sleep: (ms: number) => Promise<void>;
};

/**
 * Runs one embedding call under the repository's rate-limit policy: a classified 429 is retried
 * with exponential backoff, every other error propagates immediately. Extracted from the batch
 * wrapper; the interactive single-query retry (embedding-query-retry.ts) shares isRateLimitError.
 */
async function withRateLimitRetry<T>(call: () => Promise<T>, options: RateLimitRetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (!isRateLimitError(error) || attempt >= options.maxRetries) throw error;
      await options.sleep(options.initialBackoffMs * 2 ** attempt);
    }
  }
}

/**
 * A provider-reported rate limit (HTTP 429). Carries only the status and the server's requested
 * wait — never request headers, the request body or the credential — so it is safe to log.
 */
export class EmbeddingRateLimitError extends Error {
  override readonly name = "EmbeddingRateLimitError";
  readonly status = 429;
  /** The wait the provider asked for (Retry-After header or RetryInfo.retryDelay), in ms. */
  readonly retryAfterMs?: number;
  /** Provider calls made before giving up; set by the query retry (embedding-query-retry.ts). */
  attempts?: number;

  constructor(message: string, retryAfterMs?: number, options?: { cause?: unknown }) {
    super(message, options);
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** Retry-After as delta-seconds or an HTTP-date; undefined when absent or unparseable. */
export function parseRetryAfterMs(value: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.ceil(Number(text) * 1000);
  // Only an HTTP-date ("Wed, 10 Jun 2026 12:00:07 GMT"); Date.parse alone would read "-1" as a year.
  if (!/^[A-Za-z]{3}, \d/.test(text)) return undefined;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, at - nowMs);
}

function rateLimitErrorFromResponse(message: string, response: Response, body: string): Error {
  if (response.status !== 429) return new Error(message);
  const header = parseRetryAfterMs(response.headers?.get?.("retry-after"));
  // google.rpc.RetryInfo in the error details: "retryDelay": "17s".
  const retryInfo = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  const detail = retryInfo ? Math.ceil(Number(retryInfo[1]) * 1000) : undefined;
  const retryAfterMs = header !== undefined && detail !== undefined ? Math.max(header, detail) : header ?? detail;
  return new EmbeddingRateLimitError(message, retryAfterMs);
}

export function isEmbeddingRateLimitError(error: unknown): error is EmbeddingRateLimitError {
  return error instanceof EmbeddingRateLimitError;
}

function chunkRequests<T>(items: T[], size: number): Array<{ offset: number; items: T[] }> {
  const chunks: Array<{ offset: number; items: T[] }> = [];
  for (let offset = 0; offset < items.length; offset += size) {
    chunks.push({ offset, items: items.slice(offset, offset + size) });
  }
  return chunks;
}

async function embedRequestBatch(provider: EmbeddingProvider, inputs: EmbeddingRequest[]): Promise<EmbeddingResult[]> {
  const results = provider.embedBatch
    ? await provider.embedBatch(inputs)
    : await Promise.all(inputs.map((input) => provider.embed(input)));
  if (results.length !== inputs.length) {
    throw new Error(`Embedding provider ${provider.name} returned ${results.length} result(s) for ${inputs.length} request(s).`);
  }
  return results;
}

export async function embedRequestsBounded(
  provider: EmbeddingProvider,
  inputs: EmbeddingRequest[],
  options: BoundedEmbeddingBatchOptions = {}
): Promise<EmbeddingResult[]> {
  if (inputs.length === 0) return [];
  const batchSize = Math.max(1, Math.min(GEMINI_BATCH_EMBED_LIMIT, options.batchSize ?? embeddingBatchSizeFromEnv()));
  const batches = chunkRequests(inputs, batchSize);
  const concurrency = Math.max(1, Math.min(batches.length, options.concurrency ?? embeddingBatchConcurrencyFromEnv()));
  const maxRetries = Math.max(0, options.maxRetries ?? embeddingRateLimitRetriesFromEnv());
  const initialBackoffMs = Math.max(0, options.initialBackoffMs ?? embeddingRateLimitBackoffMsFromEnv());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ordered = new Array<EmbeddingResult>(inputs.length);
  let nextBatch = 0;

  async function runBatch(batch: { offset: number; items: EmbeddingRequest[] }): Promise<void> {
    const results = await withRateLimitRetry(() => embedRequestBatch(provider, batch.items), {
      maxRetries,
      initialBackoffMs,
      sleep
    });
    for (let index = 0; index < results.length; index += 1) {
      ordered[batch.offset + index] = results[index]!;
    }
  }

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextBatch < batches.length) {
      const batch = batches[nextBatch]!;
      nextBatch += 1;
      await runBatch(batch);
    }
  }));
  return ordered;
}

export function directGeminiModelName(model: string): string {
  const normalized = model.trim().replace(/^models\//, "");
  if (normalized === DEFAULT_GEMINI_EMBEDDING_MODEL) return DEFAULT_GEMINI_DIRECT_EMBEDDING_MODEL;
  if (normalized === LEGACY_GEMINI_EMBEDDING_2_PREVIEW_MODEL || normalized === LEGACY_GEMINI_DIRECT_EMBEDDING_2_PREVIEW_MODEL) {
    return DEFAULT_GEMINI_DIRECT_EMBEDDING_MODEL;
  }
  if (normalized === FALLBACK_GEMINI_TEXT_EMBEDDING_MODEL) return FALLBACK_GEMINI_DIRECT_TEXT_EMBEDDING_MODEL;
  return normalized.startsWith("google/") ? normalized.slice("google/".length) : normalized;
}

function geminiTaskType(task: EmbeddingTaskType | undefined): string | undefined {
  switch (task) {
    case "retrieval_document":
      return "RETRIEVAL_DOCUMENT";
    case "retrieval_query":
      return "RETRIEVAL_QUERY";
    case "code_retrieval_query":
      return "CODE_RETRIEVAL_QUERY";
    case "semantic_similarity":
      return "SEMANTIC_SIMILARITY";
    case "classification":
      return "CLASSIFICATION";
    case "clustering":
      return "CLUSTERING";
    case "question_answering":
      return "QUESTION_ANSWERING";
    case "fact_verification":
      return "FACT_VERIFICATION";
    default:
      return undefined;
  }
}

export function prepareGeminiEmbeddingText(input: Pick<EmbeddingRequest, "text" | "task" | "title">): string {
  const text = input.text.trim();
  const title = input.title?.trim();
  switch (input.task) {
    case "retrieval_document":
      return `title: ${title || "none"} | text: ${text}`;
    case "retrieval_query":
      return `task: search result | query: ${text}`;
    case "code_retrieval_query":
      return `task: code retrieval | query: ${text}`;
    case "question_answering":
      return `task: question answering | query: ${text}`;
    case "fact_verification":
      return `task: fact checking | query: ${text}`;
    case "classification":
      return `task: classification | text: ${text}`;
    case "clustering":
      return `task: clustering | text: ${text}`;
    case "semantic_similarity":
      return `task: semantic similarity | text: ${text}`;
    default:
      return text;
  }
}

export interface GeminiEmbeddingProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  dimensions?: number;
  fetch?: FetchLike;
  /**
   * Per-request deadline (ms) for each embed HTTP call. When set (or > 0), every
   * `embed`/`embedBatch` fetch is bounded by an AbortController so a slow/hung
   * upstream cannot stall a boot-path embed indefinitely. Unset/<=0 means no
   * provider-level deadline (the caller may still pass a request `signal`).
   */
  timeoutMs?: number;
  /** Deadline for retrieval query embeds only; document batches keep their own caller budget. */
  queryTimeoutMs?: number;
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly name = GEMINI_EMBEDDING_PROVIDER_NAME;
  readonly defaultModel: string;
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly dimensions: number;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs?: number;
  private readonly queryTimeoutMs?: number;

  constructor(options: GeminiEmbeddingProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_AI_API_KEY;
    this.baseUrl = options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta";
    this.defaultModel = options.model ?? DEFAULT_GEMINI_EMBEDDING_MODEL;
    this.dimensions = options.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : undefined;
    this.queryTimeoutMs = options.queryTimeoutMs !== undefined && options.queryTimeoutMs > 0 ? Math.floor(options.queryTimeoutMs) : undefined;
  }

  /**
   * Run a single embed fetch under a bounded deadline. Combines the optional
   * provider-level `timeoutMs` with any caller-supplied request `signal`: the
   * fetch aborts when EITHER fires, then the timer is always cleared. Returns
   * the Response so callers keep their existing `.ok`/`.json()` handling.
   */
  private async fetchWithDeadline(
    url: string,
    init: RequestInit,
    requestSignal: AbortSignal | undefined,
    timeoutMs = this.timeoutMs
  ): Promise<Response> {
    if (timeoutMs === undefined && !requestSignal) {
      return this.fetchImpl(url, init);
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort((requestSignal as { reason?: unknown } | undefined)?.reason);
    if (requestSignal) {
      if (requestSignal.aborted) controller.abort((requestSignal as { reason?: unknown }).reason);
      else requestSignal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = timeoutMs !== undefined
      ? setTimeout(() => controller.abort(new Error(`Gemini embedding request exceeded ${timeoutMs}ms deadline`)), timeoutMs)
      : undefined;
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      if (timer) clearTimeout(timer);
      if (requestSignal) requestSignal.removeEventListener("abort", onAbort);
    }
  }

  async embed(input: EmbeddingRequest): Promise<EmbeddingResult> {
    const model = input.model ?? this.defaultModel;
    const directModel = directGeminiModelName(model);
    const qualifiedModel = `models/${directModel}`;
    const dimensions = input.dimensions ?? this.dimensions;
    if (!this.apiKey) {
      throw new Error("GeminiEmbeddingProvider requires GEMINI_API_KEY or GOOGLE_AI_API_KEY.");
    }

    const url = `${this.baseUrl.replace(/\/$/, "")}/${qualifiedModel}:embedContent`;
    const body = this.requestBody(input, qualifiedModel, dimensions);
    const response = await this.fetchWithDeadline(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
      body: JSON.stringify(body)
    }, input.signal, input.task === "retrieval_query" || input.task === "code_retrieval_query"
      ? this.queryTimeoutMs ?? this.timeoutMs : this.timeoutMs);

    if (!response.ok) {
      const errorBody = await response.text();
      throw rateLimitErrorFromResponse(`Gemini embedding request failed with ${response.status}: ${errorBody}`, response, errorBody);
    }

    const payload = await response.json() as {
      embedding?: { values?: number[] };
      usageMetadata?: { promptTokenCount?: number; totalTokenCount?: number };
    };
    const vector = payload.embedding?.values;
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error("Gemini embedding response did not include embedding.values.");
    }

    return {
      model,
      dimensions: vector.length,
      vector,
      usage: { tokenCount: payload.usageMetadata?.promptTokenCount ?? payload.usageMetadata?.totalTokenCount }
    };
  }

  async embedBatch(inputs: EmbeddingRequest[]): Promise<EmbeddingResult[]> {
    if (inputs.length === 0) return [];
    const firstModel = inputs[0]?.model ?? this.defaultModel;
    if (inputs.some((input) => (input.model ?? this.defaultModel) !== firstModel)) {
      return Promise.all(inputs.map((input) => this.embed(input)));
    }
    const directModel = directGeminiModelName(firstModel);
    const qualifiedModel = `models/${directModel}`;
    if (!this.apiKey) {
      throw new Error("GeminiEmbeddingProvider requires GEMINI_API_KEY or GOOGLE_AI_API_KEY.");
    }

    const results: EmbeddingResult[] = [];
    for (let offset = 0; offset < inputs.length; offset += GEMINI_BATCH_EMBED_LIMIT) {
      const batch = inputs.slice(offset, offset + GEMINI_BATCH_EMBED_LIMIT);
      const url = `${this.baseUrl.replace(/\/$/, "")}/${qualifiedModel}:batchEmbedContents`;
      const batchSignal = batch.find((input) => input.signal)?.signal;
      const response = await this.fetchWithDeadline(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
        body: JSON.stringify({
          requests: batch.map((input) => this.requestBody(input, qualifiedModel, input.dimensions ?? this.dimensions))
        })
      }, batchSignal, batch.every((input) => input.task === "retrieval_query" || input.task === "code_retrieval_query")
        ? this.queryTimeoutMs ?? this.timeoutMs : this.timeoutMs);

      if (!response.ok) {
        const errorBody = await response.text();
        throw rateLimitErrorFromResponse(`Gemini batch embedding request failed with ${response.status}: ${errorBody}`, response, errorBody);
      }

      const payload = await response.json() as {
        embeddings?: Array<{ values?: number[] }>;
        usageMetadata?: { promptTokenCount?: number; totalTokenCount?: number };
      };
      if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== batch.length) {
        throw new Error("Gemini batch embedding response did not include one embedding per request.");
      }
      const batchTokenCount = payload.usageMetadata?.promptTokenCount ?? payload.usageMetadata?.totalTokenCount;
      results.push(...payload.embeddings.map((embedding, index) => {
        const vector = embedding.values;
        if (!Array.isArray(vector) || vector.length === 0) {
          throw new Error(`Gemini batch embedding response missing values for request ${offset + index}.`);
        }
        return {
          model: batch[index]?.model ?? this.defaultModel,
          dimensions: vector.length,
          vector,
          ...(index === 0 && batchTokenCount !== undefined ? { usage: { tokenCount: batchTokenCount } } : {})
        };
      }));
    }
    return results;
  }

  private requestBody(input: EmbeddingRequest, qualifiedModel: string, dimensions: number): Record<string, unknown> {
    const taskType = geminiTaskType(input.task);
    return {
      model: qualifiedModel,
      content: { parts: [{ text: prepareGeminiEmbeddingText(input) }] },
      embedContentConfig: {
        ...(taskType ? { taskType } : {}),
        ...(input.task === "retrieval_document" && input.title?.trim() ? { title: input.title.trim() } : {}),
        outputDimensionality: dimensions
      }
    };
  }
}

export class DeterministicEmbeddingProvider implements EmbeddingProvider {
  readonly name = "deterministic-test";
  readonly defaultModel = "deterministic-test-embedding";

  constructor(private readonly dimensions = 8) {}

  async embed(input: EmbeddingRequest): Promise<EmbeddingResult> {
    const model = input.model ?? this.defaultModel;
    const vector = Array.from({ length: input.dimensions ?? this.dimensions }, (_, index) => {
      const charCode = input.text.charCodeAt(index % Math.max(1, input.text.length)) || 0;
      return Number((((charCode + index * 31) % 101) / 100).toFixed(4));
    });
    return { model, dimensions: vector.length, vector };
  }

  async embedBatch(inputs: EmbeddingRequest[]): Promise<EmbeddingResult[]> {
    return Promise.all(inputs.map((input) => this.embed(input)));
  }
}
