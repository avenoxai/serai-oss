import type { OutboxDeadLetterRecord } from "@serai/core";

// `hub cache redrive-dlq` flag vocabulary and help strings, hoisted out of handlers/sync-triage.ts:
// the CLI's static flag table renders them at class definition, so they must be importable without
// linking the sync-triage handler (C-CLI-lazy-handler-modules). handlers/sync-triage.ts re-exports
// every name, and its validation keeps reading these same constants.

/** `errorKind` values a `--errorKind` filter may name (mirrors OutboxDeadLetterRecord). */
export const REDRIVABLE_DLQ_ERROR_KINDS = [
  "capacity",
  "permanent",
  "unknown-method",
  "attempts-exhausted",
  "already-applied"
] as const satisfies readonly OutboxDeadLetterRecord["errorKind"][];
export const REDRIVABLE_DLQ_ERROR_KIND_HELP =
  `cache redrive-dlq: only re-drive dead letters of this kind (${REDRIVABLE_DLQ_ERROR_KINDS.join(" | ")}). 'capacity' covers recoverable outbox cap spills.`;
/** The only kind `--requeueRefused` may target: a letter the SERVER refused and never wrote. */
export const REFUSED_REDRIVE_ERROR_KIND = "permanent";
/**
 * Minimum `--errorContains` needle. A refused letter is replayed only for a refusal the operator
 * can name and knows was fixed server-side; a two- or three-letter substring would sweep in
 * unrelated terminal failures whose replay would simply be refused again.
 */
export const MIN_REDRIVE_ERROR_CONTAINS_LENGTH = 8;
export const REDRIVE_ERROR_CONTAINS_HELP =
  `cache redrive-dlq: only select dead letters whose recorded error text contains this exact, case-sensitive substring (minimum ${MIN_REDRIVE_ERROR_CONTAINS_LENGTH} characters). Required by --requeueRefused.`;
export const ARCHIVE_RETAINED_HELP =
  "cache redrive-dlq: with --apply, also move selected letters that were NOT re-queued into the .redriven-* archive — the named way to clear terminal dead letters that will never be deliverable. Requires --method, --errorKind AND --errorContains (clearing is always for a named error, never a whole method or a whole DLQ) and cannot be combined with --requeueRefused. Refuses if --requeueRefused could still deliver any of the selected letters.";
export const DISCARD_RECOVERABLE_HELP =
  "cache redrive-dlq: allow --archiveRetained to archive letters that --requeueRefused could still deliver. This DESTROYS the only copy of deliverable records — .redriven-* archives are never re-read by any code path. Use only after deciding those records are not worth recovering.";
export const REQUEUE_REFUSED_HELP =
  `cache redrive-dlq: also re-queue '${REFUSED_REDRIVE_ERROR_KIND}' dead letters below the drain high-water mark — the letters a SERVER refused and never wrote. Requires --errorKind ${REFUSED_REDRIVE_ERROR_KIND}, --method, and --errorContains so one named, server-side-fixed refusal is replayed rather than every permanent failure. Pair with --limit to recover in batches.`;
