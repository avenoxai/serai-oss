import { redactSecretsForEmbedding } from "../encryption.js";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_INPUT_VERSION,
  prepareGeminiEmbeddingText,
  type EmbeddingRequest
} from "../embedding.js";
import { sha256 } from "../receipt.js";
import { countModelTokens, type TokenCountResult } from "../tokenizer.js";
import { knobNumber } from "../tuning/index.js";
import type { SearchableRecord } from "./records.js";

// Shared content-address recipe for retrieval embedding rows. The Supabase WRITE path
// (supabase-store.ts buildRetrievalEmbeddingCandidates) and the local vector cache rank
// path (store/embedding-cache.ts + retrieveForContextWithVectors, ADR
// adr-local-first-hook-sync-v1 §4.3, P3) both derive the embeddingInputHash from a
// SearchableRecord. They MUST agree: an identical record ⇒ an identical key ⇒ the
// mirrored vector is found on recompute and never re-embedded. This module is the ONLY
// definition of that recipe so the two paths can never drift.

// ctx-audit-v1 P1d: cap the CONTENT field of a whole-record embed. Documents ride the
// chunker, but memories/receipts/skills/tools/chats embed each record in one request —
// a 100KB SKILL.md blows past the embedding model's input window, silently truncating
// server-side at an undefined point. Capping deterministically here (content only;
// title + paths are small, high-signal, and always kept) makes the truncation part of
// the shared recipe: both stores hash the SAME capped text, small records keep their
// existing hash (no mass re-embed), and only oversized rows re-embed once.
export function capRetrievalEmbeddingContent(text: string, sourceKind: SearchableRecord["sourceKind"]): string {
  const maxTokens = knobNumber("embedding.recordEmbedMaxTokens");
  const tokenKind = sourceKind === "repo_code" ? "code" : "mixed";
  if (countModelTokens({ text, sourceKind: tokenKind }).count <= maxTokens) return text;
  // Deterministic binary search for the longest prefix within the cap. The search space
  // is pre-bounded to maxTokens*8 UTF-16 units — a generous chars-per-token ceiling for
  // real text — so each probe tokenizes a bounded slice instead of the full (possibly
  // 100KB) record. Degenerate inputs (long single-char runs that tokenize unusually
  // densely) may lose maximality but never exceed the cap.
  let low = 0;
  let high = Math.min(text.length, maxTokens * 8);
  while (low < high) {
    const mid = Math.ceil((low + high + 1) / 2);
    if (countModelTokens({ text: text.slice(0, mid), sourceKind: tokenKind }).count <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let capped = text.slice(0, low);
  // Never end on a split surrogate pair (slice works in UTF-16 units).
  const lastCode = capped.charCodeAt(capped.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) capped = capped.slice(0, -1);
  return capped;
}

type EmbeddingRedaction = ReturnType<typeof redactSecretsForEmbedding>;
type RecordTokenKind = "code" | "mixed";

function recordTokenKind(sourceKind: SearchableRecord["sourceKind"]): RecordTokenKind {
  return sourceKind === "repo_code" ? "code" : "mixed";
}

/**
 * Pass-scoped memo for the pure text steps of the recipe: secret redaction, the content cap, and
 * token counting. A maintenance pass repeats them on identical strings (every receipt's
 * `receipts/<tool>` scope path, one host identity after another over the same records) and each
 * one is costly: redaction runs ~30 regex scans, the cap tokenizes up to ~15 prefixes of an
 * oversized record. In the live sync daemon this was 9.3 GB (23.7%) of one cycle's allocation
 * (syncbloat-0923).
 *
 * Exact by construction: every value is a pure function of its key. The secret patterns are module
 * constants and the cap reads the registry default knob. The one ambient input, the tokenizer's
 * fast-estimate env switch, is sampled when a count is first computed, so keep a memo to one pass
 * rather than holding it across env changes. It retains the strings it has seen, so drop it when
 * the pass ends.
 */
export class RetrievalEmbeddingTextMemo {
  private readonly redactions = new Map<string, EmbeddingRedaction>();
  private readonly caps: Record<RecordTokenKind, Map<string, string>> = { code: new Map(), mixed: new Map() };
  private readonly tokenCounts: Record<RecordTokenKind, Map<string, TokenCountResult>> = { code: new Map(), mixed: new Map() };
  /** Values actually computed (memo misses), for tests and benchmarks. */
  readonly computed = { redactions: 0, caps: 0, tokenCounts: 0 };

  redact(text: string): EmbeddingRedaction {
    let redaction = this.redactions.get(text);
    if (!redaction) {
      const result = redactSecretsForEmbedding(text);
      redaction = Object.freeze({ ...result, types: Object.freeze(result.types) as string[] });
      this.redactions.set(text, redaction);
      this.computed.redactions += 1;
    }
    return redaction;
  }

  cap(text: string, sourceKind: SearchableRecord["sourceKind"]): string {
    const caps = this.caps[recordTokenKind(sourceKind)];
    let capped = caps.get(text);
    if (capped === undefined) {
      capped = capRetrievalEmbeddingContent(text, sourceKind);
      caps.set(text, capped);
      this.computed.caps += 1;
    }
    return capped;
  }

  /** `countModelTokens` with the record recipe's source kind (code for repo_code, else mixed). */
  countTokens(text: string, sourceKind: SearchableRecord["sourceKind"]): TokenCountResult {
    const kind = recordTokenKind(sourceKind);
    let count = this.tokenCounts[kind].get(text);
    if (!count) {
      count = Object.freeze(countModelTokens({ text, sourceKind: kind }));
      this.tokenCounts[kind].set(text, count);
      this.computed.tokenCounts += 1;
    }
    return count;
  }
}

export interface RetrievalDocumentEmbeddingParts {
  request: EmbeddingRequest;
  /** Redaction of `record.content`: the input of the capped embed text and of the stored content. */
  contentRedaction: EmbeddingRedaction;
  /** `capRetrievalEmbeddingContent(contentRedaction.text, record.sourceKind)`. */
  cappedContent: string;
}

type RecipeTextSteps = Pick<RetrievalEmbeddingTextMemo, "redact" | "cap">;
const UNMEMOIZED_TEXT_STEPS: RecipeTextSteps = {
  redact: redactSecretsForEmbedding,
  cap: capRetrievalEmbeddingContent
};

// The recipe itself, written once for both entry points below.
function retrievalDocumentEmbeddingParts(record: SearchableRecord, steps: RecipeTextSteps): RetrievalDocumentEmbeddingParts {
  const redactedTitle = steps.redact(record.title).text;
  const contentRedaction = steps.redact(record.content);
  const redactedScopePath = steps.redact(record.scopePath).text;
  const redactedSemanticPath = steps.redact(record.semanticPath).text;
  const cappedContent = steps.cap(contentRedaction.text, record.sourceKind);
  return {
    request: {
      text: [redactedTitle, cappedContent, redactedScopePath, redactedSemanticPath].filter(Boolean).join("\n"),
      title: redactedTitle,
      task: "retrieval_document",
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    },
    contentRedaction,
    cappedContent
  };
}

// Build the `retrieval_document` embedding request for a record exactly as the write
// path does (redaction applied, the four signal fields joined). Redaction is idempotent,
// so re-deriving this for a local lookup yields the same text the server embedded.
export function buildRetrievalDocumentEmbeddingRequest(record: SearchableRecord): EmbeddingRequest {
  return retrievalDocumentEmbeddingParts(record, UNMEMOIZED_TEXT_STEPS).request;
}

/**
 * The same recipe, also handing back the content redaction and capped content so the write path
 * stores them instead of redacting and capping the same content a second time. Pass one memo
 * through a whole pass to reuse the text steps across records.
 */
export function buildRetrievalDocumentEmbeddingParts(
  record: SearchableRecord,
  memo?: RetrievalEmbeddingTextMemo
): RetrievalDocumentEmbeddingParts {
  return retrievalDocumentEmbeddingParts(record, memo ?? UNMEMOIZED_TEXT_STEPS);
}

// The content-addressed embeddingInputHash. `providerName`/`providerModel` are the
// embedding provider's name + resolved model (the request omits `model`, so the provider
// default is what was hashed server-side). Keep the field set + order identical to the
// write path; the hash is the cross-store join key.
export function retrievalEmbeddingInputHash(
  request: EmbeddingRequest,
  providerName: string,
  providerModel: string
): string {
  return sha256({
    version: GEMINI_EMBEDDING_INPUT_VERSION,
    provider: providerName,
    model: request.model ?? providerModel,
    dimensions: request.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS,
    task: request.task,
    title: request.title,
    text: prepareGeminiEmbeddingText(request)
  });
}
