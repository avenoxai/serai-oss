import { CliInputError } from "../cli-problem.js";
import {
  createReceipt,
  createScratchpadNote,
  intakeObservation,
  isScratchpadEnabled,
  isScratchpadNoteKind,
  isScratchpadNoteSeverity,
  isScratchpadNoteStatus,
  isScratchpadListStatus,
  listScratchpadListItems,
  listScratchpadNotes,
  reconcilePendingScratchpadAudits,
  redactSecretsForEmbedding,
  resolveScratchpadNote as planScratchpadResolution,
  sha256,
  type HubStore,
  type IntakeObservationResult,
  type ScratchpadIntakeEnvelope,
  type ScratchpadIntakeFace,
  type ScratchpadNote,
  type ScratchpadNoteFace,
  type ScratchpadNoteStatus,
  type ScratchpadObservationInput,
  type ScratchpadWriteResult,
  type ToolCallReceipt,
  type UUID
} from "@serai/core";
import { randomUUID } from "node:crypto";
import { resolveCliContent } from "../cli-content.js";
import {
  flushStoreUnlessFinalized,
  markStoreFlushFinalized,
  markThrownStoreFlushFinalized,
  storeFlushAlreadyFinalized
} from "../store-flush-finalization.js";
import { assertSurface, parseMetadata } from "../cli-validators.js";
import { markHydrationDependentResult } from "../dispatch/honest-reads.js";
import { positionalAfterVerb } from "../dispatch/verb-argv.js";
import { detectRuntimeMedia, detectTrustedRuntimeSurface } from "../surface-detect.js";
import type { CommandSurfaceResolution, CommandSurfaceSource } from "../surface-resolution.js";

type ScratchpadStore = Pick<
  HubStore,
  | "capabilities"
  | "snapshot"
  | "createScratchpadNote"
  | "intakeScratchpadNote"
  | "resolveScratchpadNote"
  | "appendScratchpadNote"
  | "appendReceipt"
  | "setSessionIntentState"
  | "ensureReceiptsLoaded"
> & {
  lastHydrationDegrade?: { facets?: readonly string[]; reason?: string };
};

const DEFAULT_LIST_LIMIT = 50;
const MAX_RESOLVE_BATCH_SIZE = 1_000;
const SCRATCHPAD_NOTE_NOT_FOUND_HINT =
  "The ids that did not resolve are in noteIds (--json). hub scratchpad list --status all --json shows the notes in this scope.";
const PROCESS_OBSERVATION_SESSION_IDS = new Map<string, UUID>();

export { flushStoreUnlessFinalized, markThrownStoreFlushFinalized, storeFlushAlreadyFinalized };

function flagWasProvided(argv: readonly string[], name: string): boolean {
  return argv.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

function commaList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value).split(",").map((item) => item.trim()).filter(Boolean);
}

/** Resolve the shell-safe observation body shared by scratchpad, tool-issue, and intake. */
export async function resolveObservationContent(
  flags: Record<string, unknown>,
  command: "scratchpad write" | "report-tool-issue" | "intake",
  stdinReader?: () => Promise<string>
): Promise<string> {
  return resolveCliContent(flags, command, stdinReader, "observation body");
}

function requestedListLimit(argv: readonly string[], value: unknown, available: number, commandContext = "scratchpad list"): number {
  if (!flagWasProvided(argv, "limit")) return Math.min(DEFAULT_LIST_LIMIT, available);
  const requested = Number(value);
  if (!Number.isSafeInteger(requested) || requested < 0) {
    throw new Error(`${commandContext} --limit must be a non-negative integer.`);
  }
  return Math.min(available, requested);
}

function scratchpadResolveHydrationError(
  reason?: string,
  operation: "resolve" | "reopen" = "resolve"
): Error & { code: string; retryable: true } {
  return Object.assign(
    new Error(
      `scratchpad ${operation} cannot safely update from a degraded executionControl snapshot${reason ? `: ${reason}` : ""}. ` +
      "Retry after authoritative hydration recovers; no note was changed."
    ),
    { code: "store_hydration_failed", retryable: true as const }
  );
}

function scratchpadReconcileHydrationError(reason?: string): Error & { code: string; retryable: true } {
  return Object.assign(
    new Error(
      `scratchpad reconcile-audits cannot safely inspect pending markers from a degraded executionControl snapshot${reason ? `: ${reason}` : ""}. ` +
      "Retry after authoritative hydration recovers; no audit was reconciled."
    ),
    { code: "store_hydration_failed", retryable: true as const }
  );
}

function scratchpadMergeHydrationError(reason?: string): Error & { code: string; retryable: true } {
  return Object.assign(
    new Error(
      `scratchpad merge cannot safely update from a degraded executionControl snapshot${reason ? `: ${reason}` : ""}. ` +
      "Retry after authoritative hydration recovers; no note was changed."
    ),
    { code: "store_hydration_failed", retryable: true as const }
  );
}

export interface ScratchpadCommandInput {
  argv: string[];
  flags: Record<string, unknown>;
  runtimeStore: ScratchpadStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  degradedFacets?: readonly string[];
  /** Resolved once by index.ts after authentication; handlers must not re-run precedence. */
  surfaceResolution?: CommandSurfaceResolution;
}

export interface PersistedScratchpadCommandInput extends ScratchpadCommandInput {
  /** Flushes the runtime store's deferred queue; injected by index.ts for Supabase, harmless elsewhere. */
  flushRuntimeStore: () => Promise<void>;
}

export interface ReceiptsListCommandInput {
  argv: string[];
  flags: Record<string, unknown>;
  runtimeStore: Pick<HubStore, "snapshot">;
  workspaceId: UUID;
  projectId?: UUID;
}

// Decided from the flag VALUE, never from argv: the intake faces and in-process callers hand this
// handler a synthesized argv (`["scratchpad", "write"]`, `["intake"]`) next to real flags, so an
// argv probe would drop metadata they did pass. An absent or empty value is no metadata, as for
// every other `--metadata` verb (`parseMetadata`); anything else must be a JSON object.
function metadataFromFlags(input: ScratchpadCommandInput): Record<string, unknown> | undefined {
  return parseMetadata(input.flags.metadata);
}

function provenanceSource(source: CommandSurfaceSource): string {
  if (source === "flag") return "flag-explicit";
  if (source === "env") return "runtime-detected";
  if (source === "enrollment") return "agent-enrollment";
  return "default";
}

function metadataWithSurfaceProvenance(input: ScratchpadCommandInput): Record<string, unknown> {
  const { flags } = input;
  const fallbackObserved = detectTrustedRuntimeSurface();
  const observedMedia = input.surfaceResolution?.observedMedia ?? detectRuntimeMedia();
  const source = input.surfaceResolution?.source
    ?? (flagWasProvided(input.argv, "surface") ? "flag" : fallbackObserved ? "env" : "default");
  return {
    ...(metadataFromFlags(input) ?? {}),
    surfaceProvenance: {
      requested: assertSurface(String(flags.surface)),
      source: provenanceSource(source),
      observedMedium: observedMedia[0] ?? null,
      observedMedia
    }
  };
}

function withObservationSession(input: PersistedScratchpadCommandInput): PersistedScratchpadCommandInput {
  const explicitSession = typeof input.flags.session === "string"
    ? input.flags.session.trim()
    : undefined;
  if (explicitSession) return input;
  if (!input.actorId) {
    throw new Error("scratchpad intake requires a bound agent identity; none resolved for --surface.");
  }
  const scopeKey = [input.workspaceId, input.projectId ?? "global", input.actorId].join(":");
  let sessionId = PROCESS_OBSERVATION_SESSION_IDS.get(scopeKey);
  if (!sessionId) {
    sessionId = randomUUID();
    PROCESS_OBSERVATION_SESSION_IDS.set(scopeKey, sessionId);
  }
  const snapshot = input.runtimeStore.snapshot();
  if (!snapshot.sessions.some((session) => session.id === sessionId)) {
    input.runtimeStore.setSessionIntentState({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId,
      intent: null,
      idempotencyKey: `cli-observation-process-session:${sessionId}`
    });
  }
  return { ...input, flags: { ...input.flags, session: sessionId } };
}

// An unknown --kind/--severity used to fall through to `undefined`: a write persisted the default
// kind/severity and a list ignored the filter. Refuse with the same wording `hub intake` uses.
function optionalNoteKind(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  if (isScratchpadNoteKind(value)) return value;
  throw new CliInputError(
    `Unknown scratchpad kind "${String(value)}". Expected one of: friction, bug, improvement, idea, praise`
  );
}

function optionalNoteSeverity(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  if (isScratchpadNoteSeverity(value)) return value;
  throw new CliInputError(`Unknown scratchpad severity "${String(value)}". Expected one of: low, medium, high`);
}

function writeInput(input: ScratchpadCommandInput) {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = input;
  if (!isScratchpadEnabled()) {
    throw new Error("Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to log notes.");
  }
  if (!actorId) {
    throw new Error("scratchpad write requires a bound agent identity; none resolved for --surface.");
  }
  const body = flags.content ? String(flags.content) : undefined;
  if (!body) throw new Error("scratchpad write requires --content (the note body).");
  const metadata = metadataWithSurfaceProvenance(input);
  return {
    dataset: runtimeStore.snapshot(),
    workspaceId,
    projectId: projectId || undefined,
    actorId,
    surface: assertSurface(String(flags.surface)),
    kind: optionalNoteKind(flags.kind),
    area: flags.area ? String(flags.area) : undefined,
    severity: optionalNoteSeverity(flags.severity),
    status: isScratchpadNoteStatus(flags.status) ? flags.status : undefined,
    title: flags.title
      ? String(flags.title)
      : flags.subject
        ? String(flags.subject)
        : flags.name
          ? String(flags.name)
          : undefined,
    sessionId: flags.session ? String(flags.session) : undefined,
    body,
    idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
    metadata
  };
}

function toolIssueInput(input: ScratchpadCommandInput) {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = input;
  if (!isScratchpadEnabled()) {
    throw new Error("Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to report tool issues.");
  }
  if (!actorId) {
    throw new Error("report-tool-issue requires a bound agent identity; none resolved for --surface.");
  }
  const toolName = flags.tool ? String(flags.tool) : undefined;
  if (!toolName) throw new Error("report-tool-issue requires --tool (any native or MCP-qualified tool identifier).");
  const report = flags.content ? String(flags.content) : undefined;
  if (!report) throw new Error("report-tool-issue requires --content (what failed or behaved unexpectedly).");
  return {
    dataset: runtimeStore.snapshot(),
    workspaceId,
    projectId: projectId || undefined,
    actorId,
    surface: assertSurface(String(flags.surface)),
    toolName,
    report,
    severity: optionalNoteSeverity(flags.severity),
    sessionId: flags.session ? String(flags.session) : undefined,
    idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
    metadata: metadataWithSurfaceProvenance(input)
  };
}

function writeObservationInput(input: ScratchpadCommandInput): ScratchpadObservationInput {
  const built = writeInput(input);
  return {
    body: built.body,
    kind: built.kind,
    area: built.area,
    severity: built.severity,
    status: built.status,
    title: built.title,
    labels: commaList(input.flags.labels),
    sessionId: built.sessionId,
    idempotencyKey: built.idempotencyKey,
    metadata: built.metadata
  };
}

function toolIssueObservationInput(input: ScratchpadCommandInput): ScratchpadObservationInput {
  const built = toolIssueInput(input);
  return {
    body: built.report,
    toolName: built.toolName,
    severity: built.severity,
    labels: commaList(input.flags.labels),
    sessionId: built.sessionId,
    idempotencyKey: built.idempotencyKey,
    metadata: built.metadata
  };
}

type ScratchpadDurability = "pending-sync" | "confirmed";

function durabilityEnvelope(durability: ScratchpadDurability) {
  return {
    durability,
    humanLines: [
      durability === "pending-sync"
        ? "durability=pending-sync — accepted locally; awaiting mirror outbox sync."
        : "durability=confirmed — durable backend acknowledged the write."
    ]
  };
}

function writeResponse(
  result: ScratchpadWriteResult,
  key: "note" | "issue" = "note",
  durability?: ScratchpadDurability
) {
  return {
    [key]: result.record,
    ...(result.record.metadata?.surfaceAdjusted ? { warning: `surface adjusted to ${result.record.surface}; actor is not registered for the requested surface` } : {}),
    receipt: { id: result.receipt.id, toolName: result.receipt.toolName, status: result.receipt.status },
    ...(durability ? durabilityEnvelope(durability) : {})
  };
}

function intakeWriteResponse(
  result: IntakeObservationResult,
  key: "note" | "issue",
  durability: ScratchpadDurability,
  sessionId: string
) {
  const identityLine =
    `note=${result.note.id} receipt=${result.audit.receipt.id} occurrence=${result.occurrenceId}`;
  const durabilityResult = durabilityEnvelope(durability);
  const occurrence = {
    outcome: result.envelope.outcome,
    occurrenceCount: result.envelope.occurrenceCount,
    occurrenceId: result.occurrenceId,
    sessionId
  };
  if (result.audit.status === "pending") {
    const markerFailurePrefix = "pending audit marker persistence failed: ";
    const markerFailed = result.audit.reason.startsWith(markerFailurePrefix);
    const reason = markerFailed
      ? result.audit.reason.slice(markerFailurePrefix.length)
      : result.audit.reason;
    return {
      [key]: result.note,
      ...occurrence,
      receipt: null,
      warning:
        `${key} persisted; receipt append failed: ${reason}; ` +
        (markerFailed
          ? "pending audit marker persistence also failed; reconciliation discovery is not confirmed."
          : "pending audit marker retained for `scratchpad reconcile-audits`.") +
        (result.note.metadata?.surfaceAdjusted ? ` Surface adjusted to ${result.note.surface}.` : ""),
      ...durabilityResult,
      humanLines: [...durabilityResult.humanLines, identityLine]
    };
  }
  return {
    [key]: result.note,
    ...(result.note.metadata?.surfaceAdjusted ? { warning: `surface adjusted to ${result.note.surface}; actor is not registered for the requested surface` } : {}),
    ...occurrence,
    receipt: {
      id: result.audit.receipt.id,
      toolName: result.audit.receipt.toolName,
      status: result.audit.receipt.status
    },
    ...durabilityResult,
    humanLines: [...durabilityResult.humanLines, identityLine]
  };
}

const NEW_LIST_FILTER_FLAGS = [
  "face",
  "labels",
  "severity",
  "minOccurrenceCount",
  "updatedSince",
  "canonicalOnly",
  "countOnly",
  "groupBy"
] as const;

function newListFilterWasProvided(argv: readonly string[], flags: Record<string, unknown>): boolean {
  return NEW_LIST_FILTER_FLAGS.some((name) =>
    flagWasProvided(argv, name) || flags[name] !== undefined
  );
}

function scratchpadFace(value: unknown): ScratchpadNoteFace | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const face = String(value);
  if (face === "scratchpad" || face === "tool-issue" || face === "harness-report") return face;
  throw new Error(`Unknown scratchpad face "${face}". Expected one of: scratchpad, tool-issue, harness-report`);
}

function minimumOccurrenceCount(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("scratchpad list --minOccurrenceCount must be a non-negative integer.");
  }
  return count;
}

type ScratchpadGroupBy = "kind" | "severity" | "area" | "status";

function scratchpadGroupBy(value: unknown): ScratchpadGroupBy | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const groupBy = String(value);
  if (["kind", "severity", "area", "status"].includes(groupBy)) return groupBy as ScratchpadGroupBy;
  throw new Error('scratchpad list --groupBy must be one of: kind, severity, area, status.');
}

function scratchpadFacetGroups(notes: ScratchpadNote[], field: ScratchpadGroupBy): Array<{ value: string; count: number }> {
  const counts = new Map<string, number>();
  for (const note of notes) {
    const value = String(note[field] ?? "(unset)");
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([value, count]) => ({ value, count }));
}

function scratchpadNoteInScope(
  note: ScratchpadNote,
  workspaceId: UUID,
  projectId?: UUID
): boolean {
  if (note.workspaceId !== workspaceId) return false;
  if (note.scope === "global") return true;
  return Boolean(projectId && note.projectId === projectId);
}

type ScratchpadResolutionOperation = "resolve" | "reopen";
type ScratchpadResolutionResult = ReturnType<ScratchpadStore["resolveScratchpadNote"]>;

interface ScratchpadResolutionPlan {
  operation: ScratchpadResolutionOperation;
  noteIds: UUID[];
  status: ScratchpadNoteStatus;
  reason?: string;
  now: string;
}

function prepareScratchpadResolution(
  input: ScratchpadCommandInput,
  operation: ScratchpadResolutionOperation
): ScratchpadResolutionPlan {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  if (!isScratchpadEnabled()) {
    throw new Error(
      `Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to ${operation} notes.`
    );
  }
  if (!actorId) {
    throw new Error(`scratchpad ${operation} requires a bound agent identity; none resolved for --surface.`);
  }
  // Resolve retains its positional/--note compatibility. Reopen uses the explicit --noteId
  // contract so a terminal -> open transition is never mistaken for the close-oriented verb.
  const positionalId = positionalAfterVerb(argv, `scratchpad:${operation}`);
  const noteId = operation === "reopen"
    ? (flags.noteId ? String(flags.noteId) : undefined)
    : positionalId
      ?? (flags.noteId ? String(flags.noteId) : undefined)
      ?? (flags.note ? String(flags.note) : undefined);
  const requestedBatchIds = operation === "resolve" ? commaList(flags.noteIds) : undefined;
  if (requestedBatchIds?.length && noteId) {
    throw new Error("scratchpad resolve accepts either one positional/--noteId note or --noteIds/--ids, not both.");
  }
  const noteIds = requestedBatchIds?.length ? requestedBatchIds : noteId ? [noteId] : [];
  if (noteIds.length === 0) {
    throw new Error(
      operation === "reopen"
        ? "scratchpad reopen requires --noteId <id>."
        : "scratchpad resolve requires a note id or --noteIds/--ids: `hub scratchpad resolve <id> --status resolved --reason \"...\"`."
    );
  }
  if (new Set(noteIds).size !== noteIds.length) {
    throw new Error("scratchpad resolve --noteIds/--ids must contain unique note ids.");
  }
  if (noteIds.length > MAX_RESOLVE_BATCH_SIZE) {
    throw new Error(
      `scratchpad resolve accepts at most ${MAX_RESOLVE_BATCH_SIZE} note ids per batch; received ${noteIds.length}.`
    );
  }
  const reason = flags.reason ? String(flags.reason).trim() : undefined;
  if (operation === "reopen" && !reason) {
    throw new Error('scratchpad reopen requires --reason "...".');
  }
  const degraded = input.degradedFacets ?? runtimeStore.lastHydrationDegrade?.facets ?? [];
  if ((degraded.includes("executionControl") || degraded.includes("scratchpad"))) {
    // Resolution is a whole-row read/modify/write. This store contract currently exposes no
    // exact-id authoritative reader, so a degraded executionControl facet cannot be repaired
    // safely in-process. Treat that unavailable exact-row read as retryable and mutate nothing.
    throw scratchpadResolveHydrationError(runtimeStore.lastHydrationDegrade?.reason, operation);
  }
  // --status defaults to "executed" (a receipt status); only a real scratchpad status overrides
  // the "resolved" default, so a bare `scratchpad resolve <id>` resolves the note.
  if (
    operation === "resolve"
    && flagWasProvided(argv, "status")
    && !isScratchpadNoteStatus(flags.status)
  ) {
    throw new Error(
      `Unknown scratchpad status "${String(flags.status)}". ` +
      "Expected one of: open, triaged, resolved, wontfix. " +
      "Use open with a non-empty reason to reopen any non-open note; " +
      "same-status non-open resolves are no-ops."
    );
  }
  const status = operation === "reopen"
    ? "open"
    : isScratchpadNoteStatus(flags.status) ? flags.status : "resolved";
  const snapshot = runtimeStore.snapshot();
  const inScopeIds = new Set(
    listScratchpadNotes(snapshot, { workspaceId, projectId: projectId || undefined, status: "all" }).map((note) => note.id)
  );
  const missingIds = noteIds.filter((id) => !inScopeIds.has(id));
  if (missingIds.length > 0) {
    // The message is fixed text: the failure envelope runs it through the transient classifier, so
    // a repeated id (a title passed where an id belongs, "timeout-in-fleet-sync") would turn this
    // miss into a retryable outage. The ids travel in `noteIds`, which the classifier does not
    // read. An unknown id and a note outside the caller's scope get the same answer.
    throw Object.assign(
      new Error(
        `Scratchpad note${missingIds.length === 1 ? "" : "s"} not found in workspace/project scope; no note was changed.`
      ),
      { code: "scratchpad_note_not_found", noteIds: missingIds, hint: SCRATCHPAD_NOTE_NOT_FOUND_HINT }
    );
  }
  // Validate every transition and metadata envelope against one immutable snapshot before the
  // store enqueues any note/receipt writes.
  const now = new Date().toISOString();
  for (const id of noteIds) {
    planScratchpadResolution({
      dataset: snapshot,
      workspaceId,
      projectId: projectId || undefined,
      actorId,
      noteId: id,
      status,
      reason,
      now
    });
  }
  return {
    operation,
    noteIds,
    status,
    ...(reason ? { reason } : {}),
    now
  };
}

function applyScratchpadResolution(
  input: ScratchpadCommandInput,
  plan: ScratchpadResolutionPlan,
  noteId: UUID
): ScratchpadResolutionResult {
  return input.runtimeStore.resolveScratchpadNote({
    dataset: input.runtimeStore.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId || undefined,
    actorId: input.actorId!,
    noteId,
    status: plan.status,
    reason: plan.reason,
    now: plan.now
  });
}

function scratchpadBatchSuccess(
  plan: ScratchpadResolutionPlan,
  results: ScratchpadResolutionResult[]
): Record<string, unknown> {
  return {
    notes: results.map((result) => result.record),
    receipts: results.map((result) => ({
      id: result.receipt.id,
      toolName: result.receipt.toolName,
      status: result.receipt.status
    })),
    humanLines: [
      `scratchpad ${plan.status === "open" ? "reopened" : "resolved"} notes=${results.length} status=${plan.status}`
    ]
  };
}

function scratchpadBatchPartial(
  plan: ScratchpadResolutionPlan,
  results: ScratchpadResolutionResult[],
  failedIndex: number,
  failure: unknown,
  durablePrefix: boolean
): Record<string, unknown> {
  const failedId = plan.noteIds[failedIndex]!;
  const rawFailure = failure instanceof Error ? failure.message : String(failure);
  const safeFailure = redactSecretsForEmbedding(rawFailure).text.slice(0, 300);
  const completedIds = results.map((result) => result.record.id);
  return {
    error: {
      code: "scratchpad_batch_partial",
      message:
        `Scratchpad batch stopped at note ${failedId} after ${completedIds.length} of ${plan.noteIds.length} notes completed. ` +
        `Cause: ${safeFailure}`,
      hint:
        "Resume with only the IDs in resumeIds and the same --status/--reason; the failed ID is included because it may be partially applied and same-status resolution is idempotent.",
      requestedCount: plan.noteIds.length,
      completedCount: completedIds.length,
      completedIds,
      ...(durablePrefix ? { durableCompletedIds: completedIds } : {}),
      completedReceiptIds: results.map((result) => result.receipt.id),
      failedId,
      failedIdMayBePartiallyApplied: true,
      resumeIds: plan.noteIds.slice(failedIndex),
      targetStatus: plan.status
    },
    notes: results.map((result) => result.record),
    receipts: results.map((result) => result.receipt)
  };
}

export function handleScratchpadCommand(input: ScratchpadCommandInput): unknown {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId, degradedFacets } = input;
  // secret-style local sub-verb routing (no commandVariantFor entry).
  const subverb = argv[1] && !argv[1].startsWith("--") ? argv[1] : "list";

  if (subverb === "list") {
    const snapshot = runtimeStore.snapshot();
    const useListDto = newListFilterWasProvided(argv, flags);
    if (flags.status !== undefined && (flags.status !== "executed" || flagWasProvided(argv, "status")) && !isScratchpadListStatus(flags.status)) {
      throw new Error("Invalid scratchpad list status. Expected active, all, open, triaged, resolved, or wontfix.");
    }
    const filterInput = {
      workspaceId,
      projectId: projectId || undefined,
      kind: optionalNoteKind(flags.kind),
      status: isScratchpadListStatus(flags.status) ? flags.status : "active" as const,
      area: flags.area ? String(flags.area) : undefined,
      face: scratchpadFace(flags.face),
      labels: commaList(flags.labels),
      severity: optionalNoteSeverity(flags.severity),
      minOccurrenceCount: minimumOccurrenceCount(flags.minOccurrenceCount),
      updatedSince: flags.updatedSince ? String(flags.updatedSince) : undefined,
      canonicalOnly: flags.canonicalOnly === true
    };
    const allMatches = listScratchpadNotes(snapshot, filterInput);
    const totalCount = allMatches.length;
    const countOnly = flags.countOnly === true;
    const limit = requestedListLimit(argv, flags.limit, totalCount);
    const returned = countOnly
      ? []
      : useListDto
        ? listScratchpadListItems(snapshot, { ...filterInput, limit })
        : allMatches.slice(0, limit);
    const groupBy = scratchpadGroupBy(flags.groupBy);
    return markHydrationDependentResult("scratchpad:list", {
      ...(countOnly ? {} : { scratchpad: returned }),
      totalCount,
      returnedCount: returned.length,
      truncated: returned.length < totalCount,
      ...(groupBy ? { groupBy, groups: scratchpadFacetGroups(allMatches, groupBy) } : {})
    }, degradedFacets);
  }

  if (subverb === "write") {
    return writeResponse(runtimeStore.createScratchpadNote(writeInput(input)));
  }

  if (subverb === "resolve" || subverb === "reopen") {
    const plan = prepareScratchpadResolution(input, subverb);
    const results: ScratchpadResolutionResult[] = [];
    for (let index = 0; index < plan.noteIds.length; index += 1) {
      try {
        results.push(applyScratchpadResolution(input, plan, plan.noteIds[index]!));
      } catch (error) {
        if (plan.noteIds.length === 1) throw error;
        return scratchpadBatchPartial(plan, results, index, error, false);
      }
    }
    if (results.length > 1) {
      return scratchpadBatchSuccess(plan, results);
    }
    const result = results[0]!;
    return {
      note: result.record,
      receipt: { id: result.receipt.id, toolName: result.receipt.toolName, status: result.receipt.status },
      humanLines: [
        result.record.status === "open"
          ? `scratchpad reopened note=${result.record.id} status=${result.record.status}`
          : `scratchpad resolved note=${result.record.id} status=${result.record.status}`
      ]
    };
  }

  if (subverb === "merge") {
    if (!isScratchpadEnabled()) {
      throw new Error("Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to merge notes.");
    }
    if (!actorId) {
      throw new Error("scratchpad merge requires a bound agent identity; none resolved for --surface.");
    }
    const duplicateId = positionalAfterVerb(argv, "scratchpad:merge");
    const canonicalId = flags.into ? String(flags.into) : undefined;
    if (!duplicateId || !canonicalId) {
      throw new Error("scratchpad merge requires `scratchpad merge <dupId> --into <canonicalId>`.");
    }
    if (duplicateId === canonicalId) {
      throw new Error("scratchpad merge requires different duplicate and canonical note ids.");
    }
    const degraded = input.degradedFacets ?? runtimeStore.lastHydrationDegrade?.facets ?? [];
    if ((degraded.includes("executionControl") || degraded.includes("scratchpad"))) {
      throw scratchpadMergeHydrationError(runtimeStore.lastHydrationDegrade?.reason);
    }
    const notes = runtimeStore.snapshot().scratchpadNotes ?? [];
    const duplicate = notes.find((note) =>
      note.id === duplicateId && scratchpadNoteInScope(note, workspaceId, projectId)
    );
    // Fixed text: the failure envelope runs the message through the transient classifier, so an id such
    // as `note-503` must not decide the verdict. The id travels in `noteId`, which it does not read.
    if (!duplicate) {
      throw Object.assign(
        new Error("Scratchpad duplicate note not found in workspace/project scope."),
        { code: "scratchpad_note_not_found", noteId: duplicateId, role: "duplicate" }
      );
    }
    const canonical = notes.find((note) =>
      note.id === canonicalId && scratchpadNoteInScope(note, workspaceId, projectId)
    );
    if (!canonical) {
      throw Object.assign(
        new Error("Scratchpad canonical note not found in workspace/project scope."),
        { code: "scratchpad_note_not_found", noteId: canonicalId, role: "canonical" }
      );
    }
    const note = runtimeStore.appendScratchpadNote({
      ...duplicate,
      duplicateOfId: canonical.id,
      updatedAt: new Date().toISOString()
    });
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_scratchpad_merge",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(note),
      input: { duplicateId, canonicalId }
    }));
    return {
      duplicate: note,
      canonical,
      receipt: { id: receipt.id, toolName: receipt.toolName, status: receipt.status },
      humanLines: [
        `scratchpad merged duplicate=${duplicate.id} into canonical=${canonical.id} (duplicate_of_id link; no note deleted)`
      ]
    };
  }

  throw new Error("scratchpad subcommand must be one of: write, list, resolve, reopen, merge, reconcile-audits.");
}

function persistedIntakeContext(input: PersistedScratchpadCommandInput) {
  const durability: ScratchpadDurability =
    input.runtimeStore.capabilities.backendKind === "mirror" ? "pending-sync" : "confirmed";
  const repository = {
    intakeScratchpadNote: (request: Parameters<HubStore["intakeScratchpadNote"]>[0]) =>
      input.runtimeStore.intakeScratchpadNote(request),
    appendScratchpadNote: (record: Parameters<HubStore["appendScratchpadNote"]>[0]) =>
      input.runtimeStore.appendScratchpadNote(record),
    appendReceipt: (receipt: ToolCallReceipt) => input.runtimeStore.appendReceipt(receipt),
    ...(input.runtimeStore.ensureReceiptsLoaded
      ? {
          ensureReceiptsLoaded: (receiptIds: UUID[]) =>
            input.runtimeStore.ensureReceiptsLoaded!(receiptIds)
        }
      : {}),
    flush: input.flushRuntimeStore
  };
  return {
    context: {
      dataset: input.runtimeStore.snapshot(),
      repository,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId!,
      surface: assertSurface(String(input.flags.surface)),
      sessionId: input.flags.session ? String(input.flags.session) : undefined
    },
    durability
  };
}

async function executePersistedIntake(
  input: PersistedScratchpadCommandInput,
  observation: ScratchpadObservationInput,
  face: "scratchpad" | "tool-issue"
): Promise<{ result: IntakeObservationResult; durability: ScratchpadDurability; sessionId: string }> {
  const sessionInput = withObservationSession(input);
  const { context, durability } = persistedIntakeContext(sessionInput);
  const authoritativeMetadata = metadataWithSurfaceProvenance(sessionInput);
  const attributedObservation: ScratchpadObservationInput = {
    ...observation,
    sessionId: observation.sessionId ?? String(sessionInput.flags.session),
    taskId: observation.taskId ?? (sessionInput.flags.taskId ? String(sessionInput.flags.taskId) : undefined),
    runId: observation.runId ?? (sessionInput.flags.runId ? String(sessionInput.flags.runId) : undefined),
    metadata: {
      ...authoritativeMetadata,
      ...(observation.metadata ?? {}),
      surfaceProvenance: authoritativeMetadata.surfaceProvenance
    }
  };
  try {
    const result = await intakeObservation(context, attributedObservation, { face });
    return { result, durability, sessionId: attributedObservation.sessionId! };
  } catch (error) {
    throw markThrownStoreFlushFinalized(error);
  }
}

async function runPersistedIntake(
  input: PersistedScratchpadCommandInput,
  observation: ScratchpadObservationInput,
  key: "note" | "issue",
  face: "scratchpad" | "tool-issue"
): Promise<unknown> {
  const { result, durability, sessionId } = await executePersistedIntake(input, observation, face);
  return markStoreFlushFinalized(intakeWriteResponse(result, key, durability, sessionId));
}

type UnifiedIntakeResponse = ScratchpadIntakeEnvelope & {
  /** Human-only rendering seam. Non-enumerable on clean results, so JSON stays the full envelope. */
  humanLines: string[];
  warning?: string;
};

function intakeHumanLines(result: IntakeObservationResult): string[] {
  const similarTitles = result.envelope.similarOpen.map((note) => note.title);
  const lines = [
    `intake outcome=${result.envelope.outcome} occurrenceCount=${result.envelope.occurrenceCount}`,
    `note=${result.envelope.noteId} canonical=${result.envelope.canonicalNoteId}`,
    `receipt=${result.audit.receipt.id} occurrence=${result.occurrenceId}`,
    similarTitles.length > 0
      ? `similar open: ${similarTitles.join("; ")}`
      : "similar open: none"
  ];
  if (result.audit.status === "pending") {
    lines.push(`warning: note persisted but audit receipt is pending: ${result.audit.reason}`);
  }
  return lines;
}

/**
 * Shared durable intake seam for the top-level CLI face. Alias handlers above use the same
 * executePersistedIntake helper, so scratchpad write, report-tool-issue, and intake cannot drift
 * onto separate persistence paths.
 */
export async function handleUnifiedIntakeObservationWithPersistence(
  input: PersistedScratchpadCommandInput,
  observation: ScratchpadObservationInput,
  face: ScratchpadIntakeFace
): Promise<UnifiedIntakeResponse> {
  const { result } = await executePersistedIntake(input, observation, face);
  const response: ScratchpadIntakeEnvelope & { warning?: string } = {
    ...result.envelope,
    ...(result.audit.status === "pending" || result.note.metadata?.surfaceAdjusted
      ? { warning: [
          result.audit.status === "pending" ? `note persisted; audit receipt pending: ${result.audit.reason}` : undefined,
          result.note.metadata?.surfaceAdjusted ? `surface adjusted to ${result.note.surface}; actor is not registered for the requested surface` : undefined
        ].filter(Boolean).join("; ") }
      : {})
  };
  Object.defineProperty(response, "humanLines", {
    configurable: false,
    enumerable: false,
    value: intakeHumanLines(result),
    writable: false
  });
  return markStoreFlushFinalized(response as UnifiedIntakeResponse);
}

/**
 * Durable write variant used by the real CLI. The note is flushed before its receipt is appended,
 * making the persistence boundary observable: note failure still throws, while a later receipt
 * failure reports the note id truthfully and warns the caller not to retry the logical note.
 */
export async function handleScratchpadCommandWithPersistence(
  input: PersistedScratchpadCommandInput
): Promise<unknown> {
  const subverb = input.argv[1] && !input.argv[1].startsWith("--") ? input.argv[1] : "list";
  if (subverb === "reconcile-audits") {
    if (!input.actorId) {
      throw new Error("scratchpad reconcile-audits requires a bound agent identity; none resolved for --surface.");
    }
    if (input.flags.apply === true && input.flags.dryRun === true) {
      throw new Error("scratchpad reconcile-audits accepts either --dryRun or --apply, not both.");
    }
    const degraded = input.degradedFacets ?? input.runtimeStore.lastHydrationDegrade?.facets ?? [];
    if ((degraded.includes("executionControl") || degraded.includes("scratchpad"))) {
      throw scratchpadReconcileHydrationError(input.runtimeStore.lastHydrationDegrade?.reason);
    }
    const { context } = persistedIntakeContext(input);
    const result = await reconcilePendingScratchpadAudits(
      { dataset: context.dataset, repository: context.repository },
      {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        dryRun: input.flags.apply !== true
      }
    );
    return markStoreFlushFinalized({
      reconciliation: result,
      humanLines: [
        `scratchpad audit reconciliation ${result.dryRun ? "dry-run" : "applied"}: ` +
        `pending=${result.pending} wouldAppend=${result.wouldAppend} appended=${result.appended} ` +
        `alreadyRecorded=${result.alreadyRecorded} cleared=${result.cleared}`
      ]
    });
  }
  const batchIds = subverb === "resolve" ? commaList(input.flags.noteIds) : undefined;
  if (batchIds && batchIds.length > 1) {
    const plan = prepareScratchpadResolution(input, "resolve");
    const results: ScratchpadResolutionResult[] = [];
    for (let index = 0; index < plan.noteIds.length; index += 1) {
      try {
        const result = applyScratchpadResolution(input, plan, plan.noteIds[index]!);
        // A batch is not a database-wide transaction. Finalize each audited note+receipt pair
        // before advancing so a failure has an exact durable prefix and a deterministic resume
        // suffix. The failed id remains in resumeIds because its pair may have persisted only in
        // part; same-status resolution safely repairs the receipt without changing the note.
        await input.flushRuntimeStore();
        results.push(result);
      } catch (error) {
        return markStoreFlushFinalized(
          scratchpadBatchPartial(plan, results, index, error, true)
        );
      }
    }
    return markStoreFlushFinalized(scratchpadBatchSuccess(plan, results));
  }
  if (subverb !== "write") return handleScratchpadCommand(input);
  const content = await resolveObservationContent(input.flags, "scratchpad write");
  const resolvedInput = { ...input, flags: { ...input.flags, content } };
  return runPersistedIntake(resolvedInput, writeObservationInput(resolvedInput), "note", "scratchpad");
}

/** Durable dedicated route for reporting a failed or misbehaving native or MCP tool. */
export async function handleReportToolIssueCommandWithPersistence(
  input: PersistedScratchpadCommandInput
): Promise<unknown> {
  const content = await resolveObservationContent(input.flags, "report-tool-issue");
  const resolvedInput = { ...input, flags: { ...input.flags, content } };
  return runPersistedIntake(resolvedInput, toolIssueObservationInput(resolvedInput), "issue", "tool-issue");
}

/** Newest-first, bounded receipt projection for the index.ts `receipts` dispatch case. */
export function handleReceiptsListCommand(input: ReceiptsListCommandInput): { receipts: ToolCallReceipt[] } {
  const snapshot = input.runtimeStore.snapshot();
  const receipts = snapshot.receipts
    .filter((item) =>
      item.workspaceId === input.workspaceId &&
      (!input.projectId || !item.projectId || item.projectId === input.projectId)
    )
    .sort((left, right) => {
      const byTime = Date.parse(right.completedAt ?? right.startedAt) - Date.parse(left.completedAt ?? left.startedAt);
      if (byTime !== 0) return byTime;
      return (right.sequence ?? 0) - (left.sequence ?? 0);
    });
  return { receipts: receipts.slice(0, requestedListLimit(input.argv, input.flags.limit, receipts.length, "receipts")) };
}
