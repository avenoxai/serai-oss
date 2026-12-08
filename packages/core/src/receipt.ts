import { randomUUID } from "node:crypto";
import { redactDiagnosticsValue, redactSecretValue } from "./diagnostics-redaction.js";
import { sha256, stableJson } from "./ids.js";
import type { ReceiptUsageReport, ToolCallReceipt } from "./types.js";

export { sha256, stableJson } from "./ids.js";

export const MANUAL_RECEIPT_ORIGIN = "manual";

export const CONNECT_VERIFICATION_TASK = "Serai connect verification";

/** Non-sensitive hook provenance; raw task text and tool input remain hashed only. */
export function hookReceiptProvenance(input: { eventName: string; surface?: string; task?: string }): {
  hook: { eventName: string; surface?: string; connectVerification?: true };
} {
  return {
    hook: {
      eventName: input.eventName,
      ...(input.surface !== undefined ? { surface: input.surface } : {}),
      ...(input.task === CONNECT_VERIFICATION_TASK ? { connectVerification: true as const } : {})
    }
  };
}

/**
 * Optional flush-settlement seam for enqueue-and-flush stores (Supabase). Synchronous stores
 * throw from appendReceipt inline, so a caller's try/catch can compensate directly — but on a
 * deferred store the durable receipt insert can fail during flush(), long after that catch has
 * returned. A store that implements this can issue a guard token before a mutation starts and
 * register a final, best-effort action that fires only when one of that mutation's guarded
 * durable writes failed: it re-runs the caller's custody compensation (which re-enqueues the
 * durable reverts) and appends a chained status="failed" void receipt for `receipt`, so the WORM
 * ledger self-attests the failure instead of silently asserting success. Callers detect the
 * capability with optional chaining; stores without it need no change.
 */
export interface ReceiptVoidOnFailureInput {
  /** The already-appended success receipt whose durable batch this settlement guards. */
  receipt: ToolCallReceipt;
  /** Recorded as metadata.voidReason on the void receipt. */
  voidReason: string;
  /** Optional store-issued guard token limiting settlement to this mutation's queued writes. */
  guard?: unknown;
  /** Re-enqueues the durable custody reverts; same body as the caller's synchronous rollback. */
  compensate?: () => void;
}

export interface ReceiptVoidOnFailureCapable {
  beginReceiptVoidGuard?(): unknown;
  enqueueReceiptVoidOnFailure?(input: ReceiptVoidOnFailureInput): void;
}

/**
 * Normalize a caller- or executor-reported usage blob into the canonical
 * {@link ReceiptUsageReport} that gets stamped into `metadata.usage`. Tolerant by
 * design — accepts the canonical field names AND the common aliases
 * (tokensIn/tokensOut/cachedTokens/usd) the cost reader also understands — but
 * strict on values: only finite, non-negative numbers survive, so a malformed or
 * adversarial report can never inject NaN/Infinity/negative cost into the ledger.
 * Returns `undefined` when nothing usable is present, so callers can pass the result
 * straight through and the orchestrator simply skips a non-report (no `usage` key,
 * no receipt-hash churn). Pure: no clock, no IO.
 */
export function coerceReceiptUsageReport(value: unknown): ReceiptUsageReport | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const num = (...candidates: unknown[]): number | undefined => {
    for (const candidate of candidates) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) return candidate;
    }
    return undefined;
  };
  const report: ReceiptUsageReport = {};
  const inputTokens = num(raw.inputTokens, raw.tokensIn);
  const outputTokens = num(raw.outputTokens, raw.tokensOut);
  const cachedInputTokens = num(raw.cachedInputTokens, raw.cachedTokens);
  const costUsd = num(raw.costUsd, raw.usd);
  if (inputTokens !== undefined) report.inputTokens = inputTokens;
  if (outputTokens !== undefined) report.outputTokens = outputTokens;
  if (cachedInputTokens !== undefined) report.cachedInputTokens = cachedInputTokens;
  if (costUsd !== undefined) report.costUsd = costUsd;
  if (typeof raw.provider === "string" && raw.provider.length > 0) report.provider = raw.provider;
  const hasNumeric =
    report.inputTokens !== undefined ||
    report.outputTokens !== undefined ||
    report.cachedInputTokens !== undefined ||
    report.costUsd !== undefined;
  // A bare provider string with no numbers is not a usable cost report.
  return hasNumeric ? report : undefined;
}

/**
 * Alias-stable scope correlation for chained void receipts. Deferred stores replace semantic
 * workspace/project aliases with durable UUIDs after persistence, so comparing mutable receipt
 * scope fields cannot safely identify a later retry. Carry this digest in receipt metadata
 * instead; it contains no reversible tenant identifier.
 */
export function receiptVoidScopeKey(input: { workspaceId: string; projectId?: string }): string {
  return sha256({ workspaceId: input.workspaceId, projectId: input.projectId ?? null }).slice(0, 24);
}

/** Exactly the canonical rendering: `YYYY-MM-DDTHH:mm:ss.sssZ`, the 24 characters `toISOString` emits. */
const CANONICAL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * The ONLY shape {@link canonicalReceiptTimestamp} will rewrite: full date, full time-of-day, and a
 * mandatory zone. `T` or a single space (PostgreSQL's own text form), any fraction length, and a
 * zone spelled `Z`, `±hh`, `±hhmm` or `±hh:mm`. The colon belongs to the minutes: `±hh:` with nothing
 * after it is not a zone. Calendar RANGES are checked separately.
 */
const CANONICALIZABLE_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/u;

/**
 * Canonical spelling of a durable timestamp that a hash or a byte-for-byte audit comparison
 * reads: UTC, millisecond precision, trailing `Z` — the 24-character `toISOString` rendering.
 *
 * {@link hashReceipt} is sha256 over the whole receipt, so the BYTES of `startedAt`/`completedAt`
 * are part of the hash, and the durable backend does not return the bytes a writer sent: a
 * PostgreSQL `timestamptz` comes back from PostgREST as `2026-09-20T21:33:43.666+00:00`, with
 * microsecond precision, trailing fractional zeros trimmed (`.120Z` → `.12`) and no fraction at
 * all when the millisecond is zero. Same instant, different bytes — so before this rule every
 * post-hydration `hashReceipt(x) === x.receiptHash` was false on the production backend and
 * tool-catalog reconcile refused its own attempt receipt as "invalid recovery metadata".
 *
 * One canonical form, applied once: writers store it, hydration emits it, and the hash is defined
 * over it. Verifiers therefore never guess between spellings — a receipt whose hash was taken over
 * a non-canonical string stays unverifiable (legacy), which is the correct fail-closed outcome.
 *
 * Only a FULL date, a FULL time-of-day and an EXPLICIT zone are canonicalised. Anything else —
 * empty, zone-less, date-only, junk, or a calendar part out of range — is returned UNCHANGED, so
 * hydration never throws and the hash check fails closed instead of inventing an instant. The two
 * refusals that matter, because `Date` would otherwise answer confidently:
 * - a ZONE-LESS timestamp (`2026-09-20T21:33:43`) is read in the MACHINE's local zone, so the same
 *   durable bytes would hash differently on two hosts;
 * - a DATE-ONLY string (`2026-09-20`) would be promoted to a midnight instant nobody named.
 * `Date` also silently NORMALISES out-of-range parts (hour 24 rolls to the next day, February 30
 * rolls into March), which would move a hashed instant, so the calendar fields are round-tripped
 * and a value that moved is refused.
 *
 * Neither existing parser fits this job: `latency/timestamp.ts` THROWS (and rejects the PostgreSQL
 * space form), and `iso-instant.ts` returns `null` with no canonical rendering and no space form.
 *
 * @param value any hydrated column value; non-strings pass through untouched rather than throwing.
 */
export function canonicalReceiptTimestamp(value: string): string;
export function canonicalReceiptTimestamp(value: string | undefined): string | undefined;
export function canonicalReceiptTimestamp(value: string | undefined): string | undefined {
  if (typeof value !== "string") return value;
  // Already exactly canonical: nothing to compute. An out-of-range value in this shape is returned
  // unchanged by both this branch and the full path below, so the fast path changes no outcome.
  if (CANONICAL_INSTANT.test(value)) return value;
  const match = CANONICALIZABLE_INSTANT.exec(value);
  if (!match) return value;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  // TRUNCATE, never round: `.6669` is 666 ms plus 900 µs, and PostgreSQL itself truncates to the
  // microsecond it stores. Rounding here would hash an instant the writer never wrote.
  const millisecond = Number(`${match[7] ?? ""}000`.slice(0, 3));
  const offsetHour = Number(match[9] ?? 0);
  const offsetMinute = Number(match[10] ?? 0);
  if (offsetHour > 23 || offsetMinute > 59) return value;
  const offsetMinutes = match[8] === "-" ? -(offsetHour * 60 + offsetMinute) : offsetHour * 60 + offsetMinute;

  // Build the wall clock field-wise — `Date.UTC` maps years 0-99 into 1900-1999 — then read it back
  // and require the fields to be the ones that were written. Anything `Date` normalised fails here.
  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  wall.setUTCHours(hour, minute, second, millisecond);
  if (
    !Number.isFinite(wall.getTime()) ||
    wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day ||
    wall.getUTCHours() !== hour || wall.getUTCMinutes() !== minute || wall.getUTCSeconds() !== second
  ) return value;

  const instant = new Date(wall.getTime() - offsetMinutes * 60_000);
  if (!Number.isFinite(instant.getTime())) return value;
  const iso = instant.toISOString();
  // An expanded-year rendering (`+010000-…`) is not the canonical 24-character form; refuse it
  // rather than hash a spelling no other site would reproduce.
  return iso.length === 24 ? iso : value;
}

/**
 * Apply {@link canonicalReceiptTimestamp} to both hashed receipt timestamps, returning the same
 * object identity when nothing needed rewriting so callers on the hot path pay nothing.
 */
export function canonicalReceiptTimestamps<T extends { startedAt: string; completedAt?: string }>(receipt: T): T {
  if (!receipt || typeof receipt !== "object") return receipt;
  const startedAt = canonicalReceiptTimestamp(receipt.startedAt);
  const completedAt = canonicalReceiptTimestamp(receipt.completedAt);
  if (startedAt === receipt.startedAt && completedAt === receipt.completedAt) return receipt;
  return {
    ...receipt,
    startedAt,
    ...(completedAt === undefined ? {} : { completedAt })
  };
}

export function hashReceipt(receipt: Omit<ToolCallReceipt, "receiptHash">): string {
  return sha256(canonicalReceiptTimestamps(receipt));
}

export function manualReceiptMetadata(producer: string, metadata: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...metadata,
    origin: MANUAL_RECEIPT_ORIGIN,
    producer,
    trustedExecution: false
  };
}

export function isManualReceipt(receipt: Pick<ToolCallReceipt, "metadata"> | null | undefined): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  return receipt.metadata?.origin === MANUAL_RECEIPT_ORIGIN;
}

export function isTrustedExecutionReceipt(receipt: Pick<ToolCallReceipt, "metadata" | "status"> | null | undefined): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  return receipt.status === "executed" && !isManualReceipt(receipt);
}

/**
 * Advisory-scorer bookkeeping (issue-42, ADR jev-typed-scorer.v1). A scored event writes at most
 * one claim (low risk: a ledger write with no external effect, made durable before the vendor call
 * so an answer is never re-asked) and one final draw receipt carrying the numbers or the recorded
 * fallback. Neither is a governed tool call, so rollups that count governed calls and their cost
 * exclude both. Recognised only when the Jev substrate produced them.
 */
export const ADVISORY_SCORER_CLAIM_TOOL = "hub_jev_claim";
export const ADVISORY_SCORER_DRAW_TOOL = "hub_jev_draw";
export const ADVISORY_SCORER_RECEIPT_PRODUCER = "jev-substrate";
export function isAdvisoryScorerReceipt(receipt: Pick<ToolCallReceipt, "toolName" | "metadata"> | null | undefined): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  return (receipt.toolName === ADVISORY_SCORER_CLAIM_TOOL || receipt.toolName === ADVISORY_SCORER_DRAW_TOOL) &&
    isManualReceipt(receipt) && receipt.metadata?.producer === ADVISORY_SCORER_RECEIPT_PRODUCER;
}

// P1.A4: bounded length for safeSummary digests — mirrors the retrieval citation
// excerpt cap so a digest never dominates a searchable-record body.
const SAFE_SUMMARY_DIGEST_MAX = 240;

function safeSummaryDigest(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const redacted = redactDiagnosticsValue(value);
  const text = typeof redacted === "string" ? redacted : stableJson(redacted);
  if (!text || text === "{}" || text === "[]" || text === '""') return undefined;
  return text.length > SAFE_SUMMARY_DIGEST_MAX ? `${text.slice(0, SAFE_SUMMARY_DIGEST_MAX)}…` : text;
}

// P1.A4: build the receipt's recallable substance. Double-scrubbed by design: args/result
// pass redactDiagnosticsValue here, and the retrieval index re-runs redactSecretsForEmbedding
// before any embedding leaves the hub. Returns undefined when nothing survives, so empty
// summaries never bloat the receipt or its hash chain.
export function buildReceiptSafeSummary(input: {
  decision?: string;
  args?: unknown;
  result?: unknown;
}): ToolCallReceipt["safeSummary"] {
  const argDigest = safeSummaryDigest(input.args);
  const resultDigest = safeSummaryDigest(input.result);
  const summary: NonNullable<ToolCallReceipt["safeSummary"]> = {
    ...(input.decision ? { decision: input.decision } : {}),
    ...(argDigest ? { argDigest } : {}),
    ...(resultDigest ? { resultDigest } : {})
  };
  return Object.keys(summary).length ? summary : undefined;
}

export function createReceipt(input: Omit<ToolCallReceipt, "id" | "inputHash" | "startedAt" | "receiptHash"> & {
  id?: ToolCallReceipt["id"];
  input: unknown;
}): ToolCallReceipt {
  const {
    input: rawInput,
    id: requestedId,
    metadata: rawMetadata,
    safeSummary: rawSafeSummary,
    ...receiptFields
  } = input;
  const id = requestedId ?? randomUUID();
  const inputHash = sha256(rawInput);
  const requestHash = input.requestHash ?? sha256({
    workspaceId: receiptFields.workspaceId,
    projectId: receiptFields.projectId,
    actorId: receiptFields.actorId,
    sessionId: receiptFields.sessionId,
    toolName: receiptFields.toolName,
    riskLevel: receiptFields.riskLevel,
    idempotencyKey: receiptFields.idempotencyKey,
    inputHash,
    nonce: id
  });
  const safeSummary = rawSafeSummary === undefined
    ? undefined
    : redactSecretValue(rawSafeSummary) as ToolCallReceipt["safeSummary"];
  const metadata = rawMetadata === undefined
    ? undefined
    : redactSecretValue(rawMetadata) as Record<string, unknown>;
  // A caller-supplied completedAt may arrive in any spelling (an offset form read back out of
  // Postgres, a fraction-less string). Canonicalise before the hash is taken, or the receipt this
  // mints can never verify after a durable round trip.
  const receipt: ToolCallReceipt = canonicalReceiptTimestamps({
    ...receiptFields,
    ...(safeSummary !== undefined ? { safeSummary } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    id,
    inputHash,
    requestHash,
    startedAt: new Date().toISOString()
  });

  return {
    ...receipt,
    receiptHash: hashReceipt(receipt)
  };
}
