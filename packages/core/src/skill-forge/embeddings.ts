import { sha256 } from "../receipt.js";
import { isTransientInfrastructureError } from "../store/transient-retry.js";
import { knobNumber } from "../tuning/accessors.js";
import type { SkillEmbeddingMetadata } from "../types.js";
import type { HubTuning } from "../tuning/types.js";
import type { EmbeddingProvider, EmbeddingRequest, EmbeddingResult } from "../embedding.js";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  GEMINI_EMBEDDING_INPUT_VERSION,
  GEMINI_EMBEDDING_PROVIDER_NAME,
  directGeminiModelName
} from "../embedding.js";
import { normalizeText } from "./internal.js";

export function skillForgeDuplicateSimilarityThreshold(tuning?: HubTuning): number {
  return knobNumber("skillForge.duplicateSimilarityThreshold", tuning);
}

export function skillForgeMergeCandidateThreshold(tuning?: HubTuning): number {
  return knobNumber("skillForge.mergeCandidateThreshold", tuning);
}

export function resolveSkillForgeDedupThresholds(tuning?: HubTuning): Readonly<{
  duplicate: number;
  mergeCandidate: number;
}> {
  return Object.freeze({
    duplicate: skillForgeDuplicateSimilarityThreshold(tuning),
    mergeCandidate: skillForgeMergeCandidateThreshold(tuning)
  });
}

/** @deprecated Use resolveSkillForgeDedupThresholds(tuning) so workspace tuning is not discarded. */
export const skillForgeDedupThresholds = resolveSkillForgeDedupThresholds();

/**
 * Minimum repeat evidence required before an observation cluster may support a new skill.
 * Decision messaging and aggregation eligibility must consume this same source.
 */
export const SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR = Object.freeze({
  minObservationCount: 3,
  minSessionCount: 2
});

export const skillForgeEmbeddingDimensions = 1536;
export const skillForgeLexicalEmbeddingProvider = "skill-forge-lexical";
export const skillForgeLexicalEmbeddingModel = "sha256-token-hash";
export const skillForgeLexicalEmbeddingInputVersion = "skill-forge-lexical-token-v1";

// D1 (skills.continuous-learning.v1): real semantic embeddings behind an OpenAI-compatible gateway.
// Gateway-agnostic by construction — any OpenAI-compatible POST {baseUrl}/embeddings plugs in.
// The env contract is read in prepare-embeddings.ts (createRemoteSkillForgeEmbeddingProvider).
export const skillForgeRemoteEmbeddingProviderName = "openai-compatible";
export const skillForgeRemoteEmbeddingsDefaultBaseUrl = "https://openrouter.ai/api/v1";
export const skillForgeRemoteEmbeddingsDefaultModel = "openai/text-embedding-3-small";
// inputVersion encodes the remote embed-input shape (name + description + triggerReason + a
// secret-redacted head of the body). Distinct from the lexical/gemini input versions so
// guardedCosineSimilarity refuses to compare remote vectors against any other embedding space.
export const skillForgeRemoteEmbeddingInputVersion = "skill-forge-remote-nds-body-v1";
const skillForgeRemoteEmbeddingErrorDetailMaxChars = 512;

export interface SkillForgeEmbeddingProvider {
  readonly name?: string;
  readonly model?: string;
  readonly inputVersion?: string;
  readonly dimensions?: number;
  embedText(value: string): number[];
}

function deterministicTokenEmbedding(value: string, dimensions = skillForgeEmbeddingDimensions): number[] {
  const vector = Array.from({ length: dimensions }, () => 0);
  const tokens = normalizeText(value)
    .split(/[^a-z0-9]+/g)
    .filter(Boolean);
  for (const token of tokens) {
    const hash = sha256(token);
    const index = Number.parseInt(hash.slice(0, 8), 16) % dimensions;
    vector[index] = (vector[index] ?? 0) + 1;
  }
  return normalizeVector(vector);
}

function normalizeVector(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!norm) return vector.map(() => 0);
  return vector.map((value) => value / norm);
}

export const defaultSkillForgeEmbeddingProvider: SkillForgeEmbeddingProvider = {
  name: skillForgeLexicalEmbeddingProvider,
  model: skillForgeLexicalEmbeddingModel,
  inputVersion: skillForgeLexicalEmbeddingInputVersion,
  dimensions: skillForgeEmbeddingDimensions,
  embedText: deterministicTokenEmbedding
};

// =====================================================================================
// G23 — canonical STORED model identity, per embedding space.
//
// The ANN guard (migration 20260705000100, lines 42-45) filters skill_candidates by RAW equality
// on (provider, model, inputVersion, dims). So the model string a row is WRITTEN with and the one a
// query is BUILT with must be byte-identical or recall silently drops to zero — no error raised.
//
// The hazard is the gateway echo: RemoteEmbeddingProvider stamps `payload.model ?? requestModel`
// (this file, embedBatchOnce). The request model is the PREFIXED `openai/text-embedding-3-small`,
// yet every live remote row stores the BARE `text-embedding-3-small` — i.e. the bare form exists
// only because OpenRouter happens to echo it back. Any gateway that omits `model`, or echoes the
// prefixed form, bifurcates the space and orphans every existing row.
//
// Canonicalization is therefore PER SPACE, never global. The two live spaces disagree on shape:
//   gemini            → google/gemini-embedding-2   (prefixed)
//   openai-compatible → text-embedding-3-small      (bare)
// A blanket prefix-strip (the shape of the unintegrated 77e7626c1) would rewrite the gemini rows
// to a form no stored row uses and zero out their recall. Each space keeps ITS OWN stored form and
// echo variants converge INTO it; unknown spaces (lexical, deterministic, third-party) pass through
// untouched so nothing is rewritten on a guess.
//
// Provider RESULT objects are deliberately NOT rewritten — a result reports what the gateway said.
// Canonicalization belongs to stored identity only.
// =====================================================================================

/**
 * Map a raw model echo onto the canonical STORED model form for `provider`'s embedding space.
 *
 * Byte-exact (identity) on both live stored pairs, so no existing row changes space:
 *   ("gemini", "google/gemini-embedding-2")            → "google/gemini-embedding-2"
 *   ("openai-compatible", "text-embedding-3-small")    → "text-embedding-3-small"
 *
 * Echo variants converge into that same stored form:
 *   ("gemini", "models/gemini-embedding-2")            → "google/gemini-embedding-2"
 *   ("gemini", "gemini-embedding-2")                   → "google/gemini-embedding-2"
 *   ("openai-compatible", "openai/text-embedding-3-small") → "text-embedding-3-small"
 */
export function canonicalEmbeddingModelForSpace(provider: string | undefined, rawModel: string | undefined): string {
  const model = (rawModel ?? "").trim();
  if (!model) return model;
  switch ((provider ?? "").trim()) {
    case GEMINI_EMBEDDING_PROVIDER_NAME: {
      // Reuse the existing alias resolver (embedding.ts) so the stored form tracks exactly the
      // model the request is actually routed to, then restate it in the stored `google/` shape.
      const direct = directGeminiModelName(model);
      return direct ? `google/${direct}` : model;
    }
    case skillForgeRemoteEmbeddingProviderName: {
      // OpenAI-compatible gateways namespace the model (`openai/…`, `azure/…/…`); the stored form
      // is the bare model id, so drop everything up to and including the last separator.
      const bare = model.slice(model.lastIndexOf("/") + 1);
      return bare || model;
    }
    default:
      // Lexical, deterministic, and any space we do not own: never rewrite on a guess.
      return model;
  }
}

/** Restate embedding metadata with the canonical stored model. Returns the input when unchanged. */
export function canonicalSkillEmbeddingMetadata(metadata: SkillEmbeddingMetadata): SkillEmbeddingMetadata {
  const model = canonicalEmbeddingModelForSpace(metadata.provider, metadata.model);
  return model === metadata.model ? metadata : { ...metadata, model };
}

/**
 * The single constructor for stored skill-embedding identity. Every producer routes through here
 * (including `metadataForEmbedding` in prepare-embeddings.ts) so two producers cannot drift into
 * separate model forms and re-bifurcate the space.
 */
export function skillForgeEmbeddingMetadata(input: {
  provider?: string;
  model?: string;
  inputVersion?: string;
  dims?: number;
} = {}): SkillEmbeddingMetadata {
  const provider = input.provider ?? skillForgeLexicalEmbeddingProvider;
  return {
    provider,
    model: canonicalEmbeddingModelForSpace(provider, input.model ?? skillForgeLexicalEmbeddingModel),
    inputVersion: input.inputVersion ?? skillForgeLexicalEmbeddingInputVersion,
    dims: input.dims ?? skillForgeEmbeddingDimensions
  };
}

// =====================================================================================
// OD4 (DESIGN §14 N31) — THE one embedding space for skill vectors.
//
// Two tables carry skill vectors in two column shapes: `skills_embeddings` (the federated
// mirror, flat `embedding_model`/`embedding_dimensions`) and `skill_candidates.embedding`
// with jsonb `embedding_metadata` — the latter is the space skill-find actually ranks in.
// A 2026-09-12 read-only census found 212/212 mirror rows in `google/gemini-embedding-2`
// @1536 with 0 null models, so gemini is the space that already exists; the pin records it
// instead of inventing a new one.
//
// Built through `skillForgeEmbeddingMetadata` from the gemini constants in embedding.ts
// (never hand-typed literals) so the pin cannot drift from what a gemini provider stamps,
// and so it carries the same canonical stored model form the ANN guard compares on.
//
// The pin is ADVISORY: nothing here throws, nothing here ranks. `resolveSkillForgeEmbeddingSpace`
// (prepare-embeddings.ts) compares the configured space against it and reports a mismatch;
// `scripts/check-embedding-space.mjs` compares the LIVE distributions against it. Tightening
// either guard's null semantics is a separate, gated follow-up — see the divergence note on
// `embeddingMetadataMismatchReason` below.
// =====================================================================================
export const PINNED_SKILL_EMBEDDING_SPACE: SkillEmbeddingMetadata = Object.freeze(
  skillForgeEmbeddingMetadata({
    provider: GEMINI_EMBEDDING_PROVIDER_NAME,
    model: DEFAULT_GEMINI_EMBEDDING_MODEL,
    inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
    dims: DEFAULT_EMBEDDING_DIMENSIONS
  })
);

export function cosineSimilarity(left: number[] | undefined, right: number[] | undefined): number {
  if (!left?.length || !right?.length) return 0;
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    const l = left[index] ?? 0;
    const r = right[index] ?? 0;
    dot += l * r;
    leftNorm += l * l;
    rightNorm += r * r;
  }
  if (!leftNorm || !rightNorm) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

export interface GuardedCosineSimilarityResult {
  comparable: boolean;
  similarity: number;
  reason?: "missing-vector" | "dimension-mismatch" | "metadata-mismatch";
}

// DELIBERATE DIVERGENCE, PINNED (OD4 / DESIGN §14 N31) — do not "fix" one side alone.
//
// This guard is PERMISSIVE when either side's metadata is absent: a metadata-less legacy vector
// is compared against any query space on shape (length) alone, so `guardedCosineSimilarity`
// reports `comparable: true`. The ANN path is STRICT for the same input — `inQueryEmbeddingSpace`
// (retrieval.ts) requires metadata to be PRESENT and equal on all four fields, mirroring the four
// `coalesce(... ->> ...) = arg_...` predicates in migration 20260705000100. So one space has two
// guards with opposite null semantics.
//
// Both behaviours are pinned by `packages/core/test/skill-embedding-space.test.ts`. Tightening
// this side (refusing an absent-metadata comparison) would silently drop dedup/merge comparisons
// for every legacy row, so it is gated: tighten only after `scripts/check-embedding-space.mjs`
// reports 0 rows with `embedding is not null` and no `embedding_metadata`.
function embeddingMetadataMismatchReason(
  left: SkillEmbeddingMetadata | undefined,
  right: SkillEmbeddingMetadata | undefined
): GuardedCosineSimilarityResult["reason"] | undefined {
  if (!left || !right) return undefined;
  if (left.dims !== right.dims) return "dimension-mismatch";
  if (left.provider !== right.provider || left.model !== right.model || left.inputVersion !== right.inputVersion) {
    return "metadata-mismatch";
  }
  return undefined;
}

export function guardedCosineSimilarity(input: {
  left?: number[];
  right?: number[];
  leftMetadata?: SkillEmbeddingMetadata;
  rightMetadata?: SkillEmbeddingMetadata;
}): GuardedCosineSimilarityResult {
  if (!input.left?.length || !input.right?.length) {
    return { comparable: false, similarity: 0, reason: "missing-vector" };
  }
  if (input.left.length !== input.right.length) {
    return { comparable: false, similarity: 0, reason: "dimension-mismatch" };
  }
  const metadataReason = embeddingMetadataMismatchReason(input.leftMetadata, input.rightMetadata);
  if (metadataReason) {
    return { comparable: false, similarity: 0, reason: metadataReason };
  }
  return { comparable: true, similarity: cosineSimilarity(input.left, input.right) };
}

// =====================================================================================
// D1 — Remote embedding provider (OpenAI-compatible /embeddings gateway).
//
// Implements the async `EmbeddingProvider` boundary (the one that can make network calls
// and that `createSkillForgeEmbeddingProvider` selects) — the sync `SkillForgeEmbeddingProvider`
// cannot do HTTP, so it stays the in-process deterministic fallback used at forge-evaluate time.
// Remote vectors materialize through the async backfill / `prepareSkillForgeEmbeddings` path.
// =====================================================================================

type RemoteFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface RemoteEmbeddingProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /**
   * Enforced output dimensionality. Pinned to 1536 to match the `vector(1536)` columns; a
   * response of any other length is rejected (never truncated), so a wrong-model gateway
   * surfaces loudly instead of silently poisoning the vector store.
   */
  dimensions?: number;
  /** Injected fetch for testability — tests exercise the real HTTP boundary via a fake fetch. */
  fetch?: RemoteFetch;
  /** Per-request deadline (ms). When > 0, each HTTP call is bounded by an AbortController. */
  timeoutMs?: number;
  /** Bounded retry budget for transient failures (HTTP 429/5xx, network error, timeout). */
  maxRetries?: number;
  /** Base backoff (ms); attempt N sleeps `initialBackoffMs * 2 ** N`. */
  initialBackoffMs?: number;
  /** Injected sleep so backoff is deterministic in tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class RemoteEmbeddingError extends Error {
  readonly transient: boolean;
  readonly status?: number;
  constructor(message: string, options: { transient: boolean; status?: number }) {
    super(message);
    this.name = "RemoteEmbeddingError";
    this.transient = options.transient;
    this.status = options.status;
  }
}

export class RemoteEmbeddingDimensionMismatchError extends RemoteEmbeddingError {
  readonly expected: number;
  readonly received: number;
  constructor(expected: number, received: number) {
    super(`Remote embedding returned ${received} dimension(s); expected ${expected}. Refusing to truncate.`, {
      transient: false
    });
    this.name = "RemoteEmbeddingDimensionMismatchError";
    this.expected = expected;
    this.received = received;
  }
}

export function isTransientRemoteError(error: unknown): boolean {
  return isTransientInfrastructureError(error);
}

export class RemoteEmbeddingProvider implements EmbeddingProvider {
  readonly name = skillForgeRemoteEmbeddingProviderName;
  readonly defaultModel: string;
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly dimensions: number;
  private readonly fetchImpl: RemoteFetch;
  private readonly timeoutMs?: number;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(options: RemoteEmbeddingProviderOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? skillForgeRemoteEmbeddingsDefaultBaseUrl).replace(/\/+$/, "");
    this.defaultModel = options.model ?? skillForgeRemoteEmbeddingsDefaultModel;
    this.dimensions = options.dimensions ?? skillForgeEmbeddingDimensions;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : undefined;
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.initialBackoffMs = Math.max(0, options.initialBackoffMs ?? 250);
    this.sleepImpl = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async embed(input: EmbeddingRequest): Promise<EmbeddingResult> {
    const [result] = await this.embedBatch([input]);
    if (!result) throw new RemoteEmbeddingError("Remote embedding response was empty.", { transient: false });
    return result;
  }

  async embedBatch(inputs: EmbeddingRequest[]): Promise<EmbeddingResult[]> {
    if (inputs.length === 0) return [];
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.embedBatchOnce(inputs);
      } catch (error) {
        if (!isTransientRemoteError(error) || attempt >= this.maxRetries) throw error;
        await this.sleepImpl(this.initialBackoffMs * 2 ** attempt);
      }
    }
  }

  private async embedBatchOnce(inputs: EmbeddingRequest[]): Promise<EmbeddingResult[]> {
    if (!this.apiKey) {
      throw new RemoteEmbeddingError(
        "Remote embeddings require SERAI_EMBEDDINGS_API_KEY or OPENROUTER_API_KEY.",
        { transient: false }
      );
    }
    const model = inputs[0]?.model ?? this.defaultModel;
    const requestSignal = inputs.find((input) => input.signal)?.signal;
    const url = `${this.baseUrl}/embeddings`;
    const body = {
      model,
      input: inputs.map((input) => input.text),
      encoding_format: "float",
      dimensions: this.dimensions
    };
    const response = await this.fetchWithDeadline(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`
      },
      body: JSON.stringify(body)
    }, requestSignal);

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, skillForgeRemoteEmbeddingErrorDetailMaxChars);
      throw new RemoteEmbeddingError(
        `Remote embedding request failed with ${response.status}${detail ? `: ${detail}` : ""}`,
        { transient: response.status === 429 || response.status >= 500, status: response.status }
      );
    }

    const payload = await response.json() as {
      data?: Array<{ index?: number; embedding?: number[] }>;
      model?: string;
      usage?: { prompt_tokens?: number; total_tokens?: number };
    };
    if (!Array.isArray(payload.data) || payload.data.length !== inputs.length) {
      throw new RemoteEmbeddingError(
        `Remote embedding response returned ${payload.data?.length ?? 0} vector(s) for ${inputs.length} request(s).`,
        { transient: false }
      );
    }

    const tokenCount = payload.usage?.total_tokens ?? payload.usage?.prompt_tokens;
    const ordered = new Array<EmbeddingResult | undefined>(inputs.length);
    payload.data.forEach((item, position) => {
      const index = typeof item.index === "number" && item.index >= 0 && item.index < inputs.length ? item.index : position;
      const vector = item.embedding;
      if (!Array.isArray(vector) || vector.length === 0) {
        throw new RemoteEmbeddingError(`Remote embedding response missing vector for request ${index}.`, { transient: false });
      }
      if (vector.length !== this.dimensions) {
        throw new RemoteEmbeddingDimensionMismatchError(this.dimensions, vector.length);
      }
      ordered[index] = {
        model: payload.model ?? model,
        dimensions: vector.length,
        vector,
        ...(index === 0 && tokenCount !== undefined ? { usage: { tokenCount } } : {})
      };
    });

    const results: EmbeddingResult[] = [];
    for (let index = 0; index < ordered.length; index += 1) {
      const result = ordered[index];
      if (!result) {
        throw new RemoteEmbeddingError(`Remote embedding response missing vector for request ${index}.`, { transient: false });
      }
      results.push(result);
    }
    return results;
  }

  private async fetchWithDeadline(url: string, init: RequestInit, requestSignal: AbortSignal | undefined): Promise<Response> {
    if (this.timeoutMs === undefined && !requestSignal) {
      return this.fetchImpl(url, init);
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort((requestSignal as { reason?: unknown } | undefined)?.reason);
    if (requestSignal) {
      if (requestSignal.aborted) controller.abort((requestSignal as { reason?: unknown }).reason);
      else requestSignal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = this.timeoutMs !== undefined
      ? setTimeout(
          () => controller.abort(new RemoteEmbeddingError(`Remote embedding request exceeded ${this.timeoutMs}ms deadline`, { transient: true })),
          this.timeoutMs
        )
      : undefined;
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      if (timer) clearTimeout(timer);
      if (requestSignal) requestSignal.removeEventListener("abort", onAbort);
    }
  }
}

export function isRemoteSkillForgeEmbeddingProvider(provider: { name?: string } | undefined): boolean {
  return provider?.name === skillForgeRemoteEmbeddingProviderName;
}
