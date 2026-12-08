// Session intent: a free-form, ephemeral per-session lens (e.g. "security review", "docs
// only"). Normalized deterministically here — NEVER via an LLM — then used to bias retrieval
// query, retrieval budget, and tool-hint scoring. It is a soft lens: it can only reorder
// already-readable records, never grant access, never become a Goal or a scope.
//
// D1 (review finding): redaction happens ONCE, here, at construction. Every downstream
// consumer (frame block, retrieval receipt metadata, session-state binding) receives a
// pre-sanitized ContextSessionIntent — raw intent text never escapes this module. Tokens are
// derived from the redacted text, so a secret can never leak into tokens/preview either.

import { redactSecretsForEmbedding } from "./encryption.js";
import { sha256 } from "./receipt.js";
import { knobNumber } from "./tuning/index.js";
import type {
  AgentSession,
  AgentSessionIntentState,
  ActorScopeIntentState,
  ContextBundleInput,
  ContextSessionIntent,
  SessionIntentActivationSource,
  UUID
} from "./types.js";

const MAX_TEXT = knobNumber("sessionIntent.maxText");
const MAX_TOKENS = knobNumber("sessionIntent.maxTokens");
const MAX_PREVIEW = knobNumber("sessionIntent.maxPreviewTokens");
const MIN_TOKEN_LENGTH = knobNumber("sessionIntent.minTokenLength");
// Matches the redaction markers emitted by redactSecretsForEmbedding, e.g. "[REDACTED:openai-key]".
const REDACTION_MARKER = /\[REDACTED:[^\]]+\]/g;

function inactiveIntent(extra?: Partial<ContextSessionIntent>): ContextSessionIntent {
  return { active: false, tokens: [], tokensPreview: [], redacted: false, ...extra };
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const NON_ASCII_INTENT = /[^\u0000-\u007f]/;

// Lowercase + NFC. Intent tokens are compared against skill/tool tokens produced by the
// skill-hint tokenizer, which normalizes the same way, so a composed and a decomposed spelling of
// the same word must not land on opposite sides of that comparison. NFC is the identity on ASCII.
function normalizeIntentText(value: string): string {
  const lowered = value.toLowerCase();
  return NON_ASCII_INTENT.test(lowered) ? lowered.normalize("NFC") : lowered;
}

// Deterministic tokenizer over free-form operator prose ("security review", "résumé café").
// A natural-language tokenizer, not an identifier sanitizer — but its output IS persisted, so the
// class is version-sensitive: `buildStoredSessionIntent` writes `tokens` and the `hash` below
// (`intent_${sha256({ text, tokens })}`) into `AgentSessionIntentState`, and `promptIntentDrifted`
// (`harness.ts`) compares that stored hash against a freshly computed one. Changing this class
// therefore re-hashes an already-bound intent. ASCII intents hash identically across the change
// (pinned in `unicode-tokenizers.test.ts`); a non-ASCII intent bound before it shipped re-hashes
// once and reports drift — one advisory line per prompt, self-healing the moment the intent is
// re-bound, on a soft lens that can only reorder already-readable records. Accepted deliberately:
// no migration, no dual hashing.
// The character class keeps `/ _ # . -` so path-like, ADR-like, and UUID-like anchors
// survive intact as single tokens (they are always >= MIN_TOKEN_LENGTH), and `\p{L}\p{N}\p{M}` so
// a non-ASCII word survives as one token rather than as fragments below MIN_TOKEN_LENGTH. On
// ASCII input it is equivalent to the incumbent `[^a-z0-9/_#.-]+`.
function tokenizeIntent(value: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of normalizeIntentText(value).split(/[^\p{L}\p{N}\p{M}/_#.-]+/u)) {
    const token = raw.trim();
    if (token.length < MIN_TOKEN_LENGTH) continue;
    // Must carry at least one real letter/digit, so a token of pure punctuation ("...", "--")
    // or of bare combining marks is dropped exactly as before.
    if (!/[\p{L}\p{N}]/u.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= MAX_TOKENS) break;
  }
  return out;
}

// --- cross-version drift guard (added 2026-09-20) ---------------------------------------------
//
// `tokenizeIntent` went Unicode-aware on 2026-09-19. A session intent bound BEFORE that carries a
// `hash` computed with the ASCII-only tokenizer below, so the SAME text re-hashes to a different
// value today and `promptIntentDrifted` (`harness.ts`) reports a drift that never happened —
// one advisory line on every prompt until the intent is re-bound. This is the ORIGINAL tokenizer
// kept verbatim (`git show 011d72077:packages/core/src/session-intent.ts`), used for nothing but
// that one comparison. Nothing stored is rewritten and no store is touched.
//
// DELETE AFTER stored intents have turned over (they are rebound per session, so a quarter is
// ample — review on 2026-12-19): this function, `legacySessionIntentHash`, and the legacy leg in
// `promptIntentDrifted`.
function legacyTokenizeIntent(value: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value.toLowerCase().split(/[^a-z0-9/_#.-]+/)) {
    const token = raw.trim();
    if (token.length < MIN_TOKEN_LENGTH) continue;
    if (!/[a-z0-9]/.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= MAX_TOKENS) break;
  }
  return out;
}

/**
 * The hash this exact intent `text` would have been STORED with before the tokenizer changed.
 * `text` is the already-redacted, whitespace-collapsed, truncated form that
 * `normalizeSessionIntent` persists, and the derivation mirrors it exactly: tokens come from the
 * visible text (redaction markers stripped) while the hash covers the stored text.
 *
 * On ASCII text the legacy and current tokenizers are the same function, so this returns exactly
 * `normalizeSessionIntent(...).hash` and no ASCII drift verdict can move.
 */
export function legacySessionIntentHash(text: string): string {
  const visible = collapseWhitespace(text.replace(REDACTION_MARKER, " "));
  return `intent_${sha256({ text, tokens: legacyTokenizeIntent(visible) })}`;
}

export interface NormalizeSessionIntentInput {
  value?: string | null;
  source: SessionIntentActivationSource;
}

/**
 * Pure, deterministic normalizer. Same input always yields the same `hash`/`tokens`.
 * `active:false` for missing, empty, whitespace-only, or entirely-redacted intent.
 */
export function normalizeSessionIntent(input: NormalizeSessionIntentInput): ContextSessionIntent {
  const raw = typeof input.value === "string" ? input.value.trim() : "";
  if (!raw) return inactiveIntent();

  // D1: redact before anything is tokenized, hashed, or surfaced.
  const { text: redactedRaw, redacted } = redactSecretsForEmbedding(raw);
  const text = collapseWhitespace(redactedRaw).slice(0, MAX_TEXT);

  // "all-redacted": nothing of substance remains once redaction markers are stripped.
  const visible = collapseWhitespace(text.replace(REDACTION_MARKER, " "));
  if (!visible) {
    return inactiveIntent({ redacted: true, warning: { severity: "warn", reason: "intent_redacted" } });
  }

  const tokens = tokenizeIntent(visible);
  return {
    active: true,
    text,
    hash: `intent_${sha256({ text, tokens })}`,
    tokens,
    tokensPreview: tokens.slice(0, MAX_PREVIEW),
    activeBy: input.source,
    ...(input.source === "actor-scope" ? { inherited: true } : {}),
    redacted,
    ...(redacted ? { warning: { severity: "warn" as const, reason: "intent_redacted" } } : {})
  };
}

/**
 * Resolve the active session intent for a context call. Parameter-first: the explicit
 * `sessionIntent` value wins. Session-state binding (M4) is handled by the store-bound caller
 * (harness), which injects the bound value into `input.sessionIntent` and sets
 * `input.sessionIntentSource` to "session-state" — keeping this resolver pure and keeping the
 * resolved value (raw text) inside the retrieval cache key.
 */
export function resolveSessionIntent(
  input: Pick<ContextBundleInput, "sessionIntent" | "sessionIntentSource">
): ContextSessionIntent {
  return normalizeSessionIntent({ value: input.sessionIntent ?? null, source: input.sessionIntentSource ?? "argument" });
}

/**
 * AD2 read-fallback: the sanitized intent text bound to a session, or undefined when there is
 * no session or no bound intent. Pure read over a sessions snapshot — never throws on a
 * malformed `state.intent` blob (returns undefined).
 */
export function readBoundSessionIntent(
  sessions: AgentSession[],
  sessionId: UUID | undefined,
  scope: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }
): AgentSessionIntentState | undefined {
  if (!sessionId) return undefined;
  const session = sessions.find((item) => item.id === sessionId);
  if (!session) return undefined;
  // Tenant isolation: the read-fallback runs with the CALLER's scope, so a session bound in one
  // workspace/project/actor tuple must never surface its intent into another hook evaluation.
  // Match on scope, not session id alone (session ids are not an authorization boundary).
  if (session.workspaceId !== scope.workspaceId) return undefined;
  if ((session.projectId ?? null) !== (scope.projectId ?? null)) return undefined;
  if (scope.actorId !== undefined && session.actorId !== scope.actorId) return undefined;
  const intent = session.state?.intent as unknown;
  if (!intent || typeof intent !== "object") return undefined;
  const candidate = intent as Partial<AgentSessionIntentState>;
  if (typeof candidate.text !== "string" || typeof candidate.hash !== "string") return undefined;
  return {
    text: candidate.text,
    hash: candidate.hash,
    tokens: Array.isArray(candidate.tokens) ? candidate.tokens.filter((token): token is string => typeof token === "string") : [],
    updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : ""
  };
}

export function readActorScopeIntent(
  states: ActorScopeIntentState[],
  scope: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }
): AgentSessionIntentState | undefined {
  if (!scope.actorId) return undefined;
  const matches = states
    .filter((item) =>
      item.workspaceId === scope.workspaceId &&
      item.actorId === scope.actorId &&
      (item.projectId ?? "") === (scope.projectId ?? "")
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
  const intent = matches[0]?.intent as unknown;
  if (!intent || typeof intent !== "object") return undefined;
  const candidate = intent as Partial<AgentSessionIntentState>;
  if (typeof candidate.text !== "string" || typeof candidate.hash !== "string") return undefined;
  return {
    text: candidate.text,
    hash: candidate.hash,
    tokens: Array.isArray(candidate.tokens) ? candidate.tokens.filter((token): token is string => typeof token === "string") : [],
    updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : ""
  };
}

/**
 * Build the persisted session-intent state from a normalized intent, or null to clear. Returns
 * null when the intent is inactive (empty / all-redacted), so binding an empty intent clears
 * rather than persists. `updatedAt` is supplied by the caller for deterministic time in tests.
 */
export function buildStoredSessionIntent(intent: ContextSessionIntent, updatedAt: string): AgentSessionIntentState | null {
  if (!intent.active || !intent.text || !intent.hash) return null;
  return { text: intent.text, hash: intent.hash, tokens: intent.tokens, updatedAt };
}

/**
 * Convenience for the store-bound write sites: normalize (redact) a raw intent value and build
 * the persisted state, or null to clear. `null`/empty/all-redacted all yield null (clear).
 */
export function storedSessionIntentFromValue(value: string | null, updatedAt: string): AgentSessionIntentState | null {
  return buildStoredSessionIntent(normalizeSessionIntent({ value, source: "argument" }), updatedAt);
}

/**
 * Append the sanitized intent text to a retrieval query. Mirrors `buildGoalAwareQuery`.
 * Redaction markers are stripped from the query text so a `[REDACTED:…]` token never reaches
 * the classifier or the semantic search — the visible intent still augments the query.
 */
export function buildIntentAwareQuery(query: string, intent: ContextSessionIntent): string {
  if (!intent.active || !intent.text) return query;
  const queryText = collapseWhitespace(intent.text.replace(REDACTION_MARKER, " "));
  if (!queryText) return query;
  return [query, queryText].filter(Boolean).join("\n");
}
