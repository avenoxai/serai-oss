import { randomUUID } from "node:crypto";
import { isoInstantToEpochNanos } from "./iso-instant.js";
import { redactDetectedSecretSpans } from "./secret-patterns.js";
import { buildSafeEnvelope, sanitizeWarRoomText } from "./safe-envelope.js";
import type { AppendPersistOptions } from "./contracts/kernel-ledgers.js";
import type { AgentSurface, ResourceScope, RiskLevel, UUID } from "./types/enums.js";
import type { RunEventKind, RunEventStatus, RunStatus } from "./types/hooks.js";
import type { RunEventRecord, RunRecord, SessionBudget } from "./types/runtime-state.js";
import type { SensitivityLevel } from "./types/entities/_base.js";

export type { AgentSurface, ResourceScope, RiskLevel, UUID } from "./types/enums.js";
export type { RunEventKind, RunEventStatus, RunStatus } from "./types/hooks.js";
export type { RunEventRecord, RunRecord, SessionBudget, SessionBudgetSpend } from "./types/runtime-state.js";
export type { SensitivityLevel } from "./types/entities/_base.js";

/**
 * The run mechanism's complete read authority. References to receipts, approvals and
 * other domains stay opaque IDs in run rows; this port cannot inspect those domains.
 * Whole hub stores satisfy it structurally, while a run-only consumer needs no empty
 * collections or second domain implementation. Arrays are read-only to the mechanism;
 * writes continue through RunStoreLike's existing append methods.
 */
export interface RunsSnapshot {
  readonly runs: readonly RunRecord[];
  readonly runEvents: readonly RunEventRecord[];
}

export const runStatuses: RunStatus[] = [
  "running",
  "waiting_approval",
  "blocked",
  "succeeded",
  "failed",
  "cancelled"
];

export const runEventKinds: RunEventKind[] = [
  "RunStarted",
  "ContextCompiled",
  "ToolRequested",
  "ToolInspectionCompleted",
  "RecipeLoaded",
  "RecipeRunStarted",
  "DelegationStarted",
  "DelegationResult",
  "CheckpointWritten",
  "CompactionArtifactWritten",
  "ApprovalRequired",
  "ApprovalDecided",
  "ReceiptWritten",
  "ToolResult",
  "RunFinished",
  "RunFailed",
  "RunCancelled",
  "BatchDelegationStarted",
  "FanoutJoined",
  "TriggerFired",
  "RunLivenessEscalated",
  "DelegationQuestionAsked",
  "DelegationQuestionAnswered",
  "DelegationGuidanceIssued",
  "DelegationGuidanceAcknowledged",
  "DelegationProgressNoted"
];

const terminalRunStatuses: RunStatus[] = ["succeeded", "failed", "cancelled"];

export interface StartRunInput {
  /** Optional caller-stable id for a run whose wider durable lineage must converge across writers. */
  runId?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  title?: string;
  task?: string;
  idempotencyKey?: string;
  safeSummary?: Record<string, unknown>;
  contextSnapshotId?: UUID;
  contractHash?: string;
  stateHash?: string;
  // P4.R3: an optional per-run risk/spend cap enforced at the tool gate.
  sessionBudget?: SessionBudget;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface AppendRunEventInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  eventType: RunEventKind;
  status?: RunEventStatus;
  title?: string;
  safePayload?: Record<string, unknown>;
  payloadRef?: UUID;
  risk?: RiskLevel;
  sensitivity?: SensitivityLevel;
  toolName?: string;
  receiptId?: UUID;
  approvalId?: UUID;
  policyDecisionEventId?: UUID;
  hookEventId?: UUID;
  warRoomEventId?: UUID;
  contextSnapshotId?: UUID;
  contractHash?: string;
  stateHash?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  occurredAt?: string;
}

export interface ListRunsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  sessionId?: UUID;
  surface?: AgentSurface;
  // P5.R5: accept a single status (back-compatible) or a set of statuses (e.g. the active set).
  status?: RunStatus | RunStatus[];
  limit?: number;
}

/**
 * A forward paging cursor over run events: the `(occurredAt, sequence, id)` triple of the last
 * event a caller already holds. All three fields are required because no pair of them is total —
 * bulk-appended events share an `occurredAt` and `sequence` restarts at 1 in every run — so `id`
 * is what makes "strictly after this row" exact and keeps a page boundary from skipping or
 * repeating the rows that straddle it. It is deliberately the same triple the canonical order and
 * the Supabase hydration keyset (`selectRecentRunEventRows`) already use. Build one straight from
 * any returned `RunEventRecord` or `RunTimelineItem`.
 */
export interface RunEventCursor {
  occurredAt: string;
  sequence: number;
  id: UUID;
}

export interface ListRunEventsInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  actorId?: UUID;
  sessionId?: UUID;
  surface?: AgentSurface;
  /**
   * PER-RUN forward cursor on that run's own append counter (`event.sequence > sinceSequence`).
   * Only meaningful alongside `runId`: across runs `sequence` restarts at 1, so on a workspace
   * read it filters on a counter the runs do not share. Use `after` for a cross-run cursor.
   */
  sinceSequence?: number;
  /**
   * CROSS-RUN forward cursor: return only the events strictly after this one in the read's own
   * canonical order — `(occurredAt, sequence, id)` across runs, `(sequence, occurredAt, id)`
   * inside a single run. Because the cursor is compared with the exact predicate the page is
   * sorted by, forward paging has no gaps and no duplicates even when timestamps tie. Pass back
   * the last event of a page to walk forward from it.
   *
   * Supplying `after` (or `sinceSequence`) also selects WHICH page you get: see the paging
   * contract on `buildRunTimeline`. With no cursor at all the read returns the NEWEST `limit`
   * events; with one it returns the first `limit` after it. Both are ordered oldest-first.
   */
  after?: RunEventCursor;
  limit?: number;
}

/** Runtime-only read preparation; snapshot/file stores already carry their local event history. */
export interface RunEventReadStore {
  snapshot(): RunsSnapshot;
  readRunEventScopeMetadata?: (input: ListRunEventsInput) => Promise<Pick<RunTimeline, "counts" | "cursors">>;
  refresh?: (
    input: Partial<ListRunEventsInput> & { eventId?: UUID },
    options: { sections: ["executionEvents"]; requiredSections: ["executionEvents"] }
  ) => Promise<unknown>;
}

/** Hydrate the bounded page in its authorized scope before any in-memory page selection. */
export async function refreshRunEventsForRead(
  store: RunEventReadStore,
  input: ListRunEventsInput & { eventId?: UUID }
): Promise<void> {
  // An explicit selector also distinguishes a fresh head read from a previous filtered
  // projection in runtimes with facet freshness caching. The runtime still applies its hard cap.
  await store.refresh?.({
    ...input,
    after: input.after ? { ...input.after } : undefined,
    limit: input.limit ?? Number.MAX_SAFE_INTEGER
  }, { sections: ["executionEvents"], requiredSections: ["executionEvents"] });
}

/** Keep the page bounded while durable counts/head describe the entire matching scope. */
export async function getRunTimelineForRead(
  store: RunEventReadStore,
  input: ListRunEventsInput
): Promise<RunTimeline> {
  const readInput = { ...input, after: input.after ? { ...input.after } : undefined };
  await refreshRunEventsForRead(store, readInput);
  // Materialize the page before another asynchronous read can replace the live projection.
  const timeline = buildRunTimeline(store.snapshot(), readInput);
  const metadata = await store.readRunEventScopeMetadata?.(readInput);
  if (!metadata) return timeline;
  return {
    ...timeline,
    ...metadata,
    truncated: Object.values(metadata.counts).reduce((sum, count) => sum + count, 0) > timeline.items.length
  };
}

/** Resolve an old event by scoped durable identity, independently of the recent-event window. */
export async function resolveRunEventCursorForRead(
  store: RunEventReadStore,
  scope: ListRunEventsInput,
  eventId: UUID
): Promise<RunEventCursor> {
  const readScope = { ...scope, after: scope.after ? { ...scope.after } : undefined, limit: undefined };
  await refreshRunEventsForRead(store, { ...readScope, eventId, limit: 1 });
  const match = listRunEventsFromDataset(store.snapshot(), readScope)
    .find((event) => event.id === eventId);
  if (!match) {
    throw new Error(`Run event ${eventId} is not visible in this scope, so it cannot be used as an --afterEvent cursor.`);
  }
  return { occurredAt: match.occurredAt, sequence: match.sequence, id: match.id };
}

export interface CompleteRunInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  summary?: string;
  safeSummary?: Record<string, unknown>;
  receiptId?: UUID;
  approvalId?: UUID;
  contextSnapshotId?: UUID;
  contractHash?: string;
  stateHash?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  now?: string;
}

export type FinishRunInput = CompleteRunInput;
export type FailRunInput = CompleteRunInput;
export type CancelRunInput = CompleteRunInput;

export interface RunLifecycleResult {
  run: RunRecord;
  event: RunEventRecord;
  existing?: boolean;
}

/**
 * Cross-domain admission for run transitions, supplied by a store that owns wider state (the
 * hub stores attach declared fan-out evidence). The run mechanism passes only its own run row
 * and request; it never reads the evidence behind a refusal. A run-only port supplies none.
 */
export interface RunLifecycleAdmission {
  /** Refuses a success transition, including its idempotent replay on a still-open run. */
  assertRunCanFinish(run: RunRecord): void;
  /** Refuses caller-authored settlement evidence the wider state cannot support. */
  assertSettlementCanBeRecorded(run: RunRecord, payload: Record<string, unknown>): void;
  /** The terminal summary to persist; a display summary cannot replace durable declarations. */
  terminalSummary(run: RunRecord, requested: Record<string, unknown>): Record<string, unknown>;
}

export interface RunStoreLike {
  snapshot(): RunsSnapshot;
  appendRun(run: RunRecord): RunRecord;
  appendRunEvent(event: RunEventRecord): RunEventRecord;
  /** Optional; read once per transition, from the same instant as snapshot(). */
  runLifecycleAdmission?(): RunLifecycleAdmission;
}

export interface RunTimelineItem {
  id: UUID;
  runId: UUID;
  source: "run_event";
  sequence: number;
  occurredAt: string;
  eventType: RunEventKind;
  status?: RunEventStatus;
  title?: string;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  toolName?: string;
  risk?: RiskLevel;
  receiptId?: UUID;
  approvalId?: UUID;
  policyDecisionEventId?: UUID;
  hookEventId?: UUID;
  warRoomEventId?: UUID;
  contextSnapshotId?: UUID;
  safePayload: Record<string, unknown>;
}

export interface RunTimeline {
  generatedAt: string;
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  items: RunTimelineItem[];
  cursors: {
    latestSequence?: number;
    latestOccurredAt?: string;
  };
  counts: Record<RunEventKind, number>;
  truncated: boolean;
}

export interface RunEventWindowBounds {
  earliestAvailableSequence: number | null;
  maxPresentSequence: number;
  lastSequence: number;
  /** Highest missing sequence strictly inside the hydrated per-run range, or null when contiguous. */
  latestInteriorMissingSequence?: number | null;
}

export interface RunEventDeltaWindowBounds extends RunEventWindowBounds {
  /** Per-run sequence boundary inferred immediately before this tick's earliest delta event. */
  sinceSequence: number;
  truncated: boolean;
  resyncRequired: boolean;
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return terminalRunStatuses.includes(status);
}

export function sanitizeRunPayload(payload: Record<string, unknown> | undefined): Record<string, unknown> {
  return buildSafeEnvelope(payload);
}

function sanitizeRunDisplayText(value: string | undefined): string | undefined {
  return value === undefined ? undefined : sanitizeWarRoomText(value);
}

// T1-4: run/event metadata is durable and operator-viewable (timelines, watch payloads,
// diagnostics bundles), but unlike safePayload it was stored VERBATIM — full delegation
// notes and arbitrary caller metadata could persist raw credentials. Secret-shaped
// substrings (including Serai-owned token formats from secret-patterns.ts) are surgically
// replaced in place, preserving structure and the surrounding text.
function redactMetadataValue(value: unknown): unknown {
  if (typeof value === "string") return redactDetectedSecretSpans(value).text;
  if (Array.isArray(value)) return value.map(redactMetadataValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactMetadataValue(item)])
    );
  }
  return value;
}

export function sanitizeRunMetadata(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!metadata) return metadata;
  return redactMetadataValue(metadata) as Record<string, unknown>;
}

function scopeForProject(projectId?: UUID): ResourceScope {
  return projectId ? "project" : "global";
}

function runScopeMatches(run: Pick<RunRecord, "workspaceId" | "projectId" | "scope">, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (run.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return run.scope === "global";
  return run.scope === "global" || run.projectId === input.projectId;
}

function eventScopeMatches(event: Pick<RunEventRecord, "workspaceId" | "projectId" | "scope">, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (event.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return event.scope === "global";
  return event.scope === "global" || event.projectId === input.projectId;
}

function findRunInScope(dataset: RunsSnapshot, input: { workspaceId: UUID; projectId?: UUID; runId: UUID }): RunRecord | undefined {
  return (dataset.runs ?? []).find((run) => run.id === input.runId && runScopeMatches(run, input));
}

function duplicateRunByIdempotency(dataset: RunsSnapshot, input: StartRunInput): RunRecord | undefined {
  if (!input.idempotencyKey) return undefined;
  return (dataset.runs ?? []).find(
    (run) =>
      run.workspaceId === input.workspaceId &&
      run.projectId === input.projectId &&
      run.actorId === input.actorId &&
      run.sessionId === input.sessionId &&
      run.idempotencyKey === input.idempotencyKey
  );
}

function duplicateEventByIdempotency(dataset: RunsSnapshot, runId: UUID, idempotencyKey?: string): RunEventRecord | undefined {
  if (!idempotencyKey) return undefined;
  return (dataset.runEvents ?? []).find((event) => event.runId === runId && event.idempotencyKey === idempotencyKey);
}

export function buildRunRecord(input: StartRunInput): RunRecord {
  const now = input.now ?? new Date().toISOString();
  return {
    id: input.runId ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: scopeForProject(input.projectId),
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface,
    status: "running",
    title: sanitizeRunDisplayText(input.title),
    task: sanitizeRunDisplayText(input.task),
    idempotencyKey: input.idempotencyKey,
    safeSummary: sanitizeRunPayload(input.safeSummary),
    contextSnapshotId: input.contextSnapshotId,
    contractHash: input.contractHash,
    stateHash: input.stateHash,
    lastSequence: 0,
    startedAt: now,
    updatedAt: now,
    sessionBudget: input.sessionBudget,
    sessionBudgetSpend: input.sessionBudget ? { writesUsed: 0, externalUsed: 0, approvalsAutoConsumed: 0 } : undefined,
    metadata: sanitizeRunMetadata(input.metadata)
  };
}

export function buildRunEventRecord(input: AppendRunEventInput & { sequence: number }): RunEventRecord {
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  return {
    id: randomUUID(),
    runId: input.runId,
    sequence: input.sequence,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: scopeForProject(input.projectId),
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface,
    eventType: input.eventType,
    status: input.status,
    title: sanitizeRunDisplayText(input.title),
    safePayload: sanitizeRunPayload(input.safePayload),
    payloadRef: input.payloadRef,
    risk: input.risk,
    sensitivity: input.sensitivity ?? "internal",
    toolName: input.toolName,
    receiptId: input.receiptId,
    approvalId: input.approvalId,
    policyDecisionEventId: input.policyDecisionEventId,
    hookEventId: input.hookEventId,
    warRoomEventId: input.warRoomEventId,
    contextSnapshotId: input.contextSnapshotId,
    contractHash: input.contractHash,
    stateHash: input.stateHash,
    idempotencyKey: input.idempotencyKey,
    occurredAt,
    metadata: sanitizeRunMetadata(input.metadata)
  };
}

export function nextRunEventSequence(dataset: RunsSnapshot, runId: UUID): number {
  return (dataset.runEvents ?? [])
    .filter((event) => event.runId === runId)
    .reduce((max, event) => Math.max(max, event.sequence), 0) + 1;
}

/**
 * Describes the hydrated event suffix for one run relative to the durable run row.
 *
 * THIS RULE APPLIES ONLY TO THE PER-RUN CONTIGUOUS SEQUENCE DOMAIN. The war-room
 * workspace-global stream is sparse by design and snapshot-reconciles; a numeric jump
 * there is not evidence of loss and must not use these bounds.
 */
export function runEventWindowBounds(dataset: RunsSnapshot, runId: UUID): RunEventWindowBounds {
  const presentSequences = (dataset.runEvents ?? [])
    .filter((event) => event.runId === runId)
    .map((event) => event.sequence);
  const uniqueSortedSequences = [...new Set(presentSequences)].sort((left, right) => left - right);
  let latestInteriorMissingSequence: number | null = null;
  for (let index = 1; index < uniqueSortedSequences.length; index += 1) {
    const previous = uniqueSortedSequences[index - 1]!;
    const current = uniqueSortedSequences[index]!;
    if (current > previous + 1) latestInteriorMissingSequence = current - 1;
  }
  return {
    earliestAvailableSequence: presentSequences.length > 0 ? Math.min(...presentSequences) : null,
    maxPresentSequence: presentSequences.length > 0 ? Math.max(...presentSequences) : 0,
    lastSequence: (dataset.runs ?? []).find((run) => run.id === runId)?.lastSequence ?? 0,
    latestInteriorMissingSequence
  };
}

export function runEventWindowIsTruncated(bounds: RunEventWindowBounds): boolean {
  return bounds.lastSequence > 0 && (
    bounds.earliestAvailableSequence === null ||
    bounds.earliestAvailableSequence > 1 ||
    bounds.maxPresentSequence < bounds.lastSequence ||
    bounds.latestInteriorMissingSequence != null
  );
}

export function runEventWindowRequiresResync(bounds: RunEventWindowBounds, sinceSequence: number): boolean {
  return bounds.lastSequence > sinceSequence && (
    bounds.earliestAvailableSequence === null ||
    bounds.earliestAvailableSequence > sinceSequence + 1 ||
    bounds.maxPresentSequence < bounds.lastSequence ||
    (bounds.latestInteriorMissingSequence != null && bounds.latestInteriorMissingSequence > sinceSequence)
  );
}

/**
 * Projects a time-cursor watch tick into independent per-run sequence windows. The earliest
 * delta event marks the first event this tick can observe for that run, so its predecessor is
 * the conservative caller cursor: an omitted older prefix remains truncated but does not become
 * a false resync, while a missing durable tail is still proven.
 */
export function runEventWindowBoundsForDelta(
  dataset: RunsSnapshot,
  deltaEvents: readonly Pick<RunEventRecord, "runId" | "sequence">[]
): Record<UUID, RunEventDeltaWindowBounds> {
  const earliestDeltaSequenceByRun = new Map<UUID, number>();
  for (const event of deltaEvents) {
    const earliest = earliestDeltaSequenceByRun.get(event.runId);
    if (earliest === undefined || event.sequence < earliest) {
      earliestDeltaSequenceByRun.set(event.runId, event.sequence);
    }
  }

  return Object.fromEntries([...earliestDeltaSequenceByRun].map(([runId, earliestDeltaSequence]) => {
    const bounds = runEventWindowBounds(dataset, runId);
    const sinceSequence = Math.max(0, earliestDeltaSequence - 1);
    return [runId, {
      ...bounds,
      sinceSequence,
      truncated: runEventWindowIsTruncated(bounds),
      resyncRequired: runEventWindowRequiresResync(bounds, sinceSequence)
    }];
  }));
}

function runStatusMatches(run: RunRecord, status?: RunStatus | RunStatus[]): boolean {
  if (status === undefined) return true;
  return Array.isArray(status) ? status.includes(run.status) : run.status === status;
}

export function listRunsFromDataset(dataset: RunsSnapshot, input: ListRunsInput): RunRecord[] {
  const runs = (dataset.runs ?? [])
    .filter((run) => runScopeMatches(run, input))
    .filter((run) => (input.actorId ? run.actorId === input.actorId : true))
    .filter((run) => (input.sessionId ? run.sessionId === input.sessionId : true))
    .filter((run) => (input.surface ? run.surface === input.surface : true))
    .filter((run) => runStatusMatches(run, input.status))
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  return input.limit !== undefined ? runs.slice(0, Math.max(0, input.limit)) : runs;
}

/**
 * Canonical scoped run-event read. Ordering and paging are the SAME contract `buildRunTimeline`
 * publishes (both route through `compareWithinRun`/`compareAcrossRuns` and `pageOrderedRunEvents`,
 * so the store read and the timeline page cannot drift):
 * - `runId` present  -> ordered by that run's own `sequence`.
 * - no `runId`       -> ordered across runs by `occurredAt`, with `sequence` and `id` as tiebreaks.
 *   Ordering a cross-run read by `sequence` first interleaved every run's #1 ahead of any run's #4,
 *   so `limit` then returned the OLDEST slice of every run instead of the newest activity.
 * - no cursor        -> the page is the NEWEST `limit` events in scope, still oldest-first.
 * - `after` / `sinceSequence` cursor -> the page is the first `limit` events after it.
 */
export function listRunEventsFromDataset(dataset: RunsSnapshot, input: ListRunEventsInput): RunEventRecord[] {
  // The cursor is compared with the SAME predicate the page is sorted by, so "strictly after the
  // cursor" means exactly "later in this page's order" — which is what makes forward paging exact
  // across a timestamp tie instead of dropping or repeating the tied rows.
  const compare = input.runId ? compareWithinRun : compareAcrossRuns;
  const after = input.after;
  const events = (dataset.runEvents ?? [])
    .filter((event) => eventScopeMatches(event, input))
    .filter((event) => (input.runId ? event.runId === input.runId : true))
    .filter((event) => (input.actorId ? event.actorId === input.actorId : true))
    .filter((event) => (input.sessionId ? event.sessionId === input.sessionId : true))
    .filter((event) => (input.surface ? event.surface === input.surface : true))
    .filter((event) => (input.sinceSequence === undefined ? true : event.sequence > input.sinceSequence))
    .filter((event) => (after === undefined ? true : compare(event, after) > 0))
    .sort(compare);
  return pageOrderedRunEvents(events, input);
}

function startedEventForRun(dataset: RunsSnapshot, run: RunRecord): RunEventRecord | undefined {
  return (dataset.runEvents ?? []).find((event) => event.runId === run.id && event.eventType === "RunStarted");
}

function runSummaryText(run: RunRecord): string | undefined {
  const summary = run.safeSummary?.summary;
  return typeof summary === "string" ? summary : undefined;
}

function windowedOutLifecycleEvent(run: RunRecord, eventType: RunEventKind): RunEventRecord {
  const started = eventType === "RunStarted";
  return buildRunEventRecord({
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    runId: run.id,
    actorId: run.actorId,
    surface: run.surface,
    sessionId: run.sessionId,
    eventType,
    status: started ? "running" : run.status,
    title: started ? run.title ?? "Run started" : terminalEventTitle(run.status, runSummaryText(run)),
    safePayload: {
      windowedOut: true,
      title: run.title,
      task: run.task,
      summary: run.safeSummary
    },
    contextSnapshotId: run.contextSnapshotId,
    contractHash: run.contractHash,
    stateHash: run.stateHash,
    occurredAt: started ? run.startedAt : run.finishedAt ?? run.cancelledAt ?? run.updatedAt,
    sequence: started ? 1 : Math.max(1, run.lastSequence ?? 1),
    metadata: {
      synthesizedFromRunRow: true,
      reason: "lifecycle-event-windowed-out"
    }
  });
}

export function startRunOnStore(store: RunStoreLike, input: StartRunInput): RunLifecycleResult {
  const dataset = store.snapshot();
  const duplicate = duplicateRunByIdempotency(dataset, input);
  if (duplicate) {
    const event = startedEventForRun(dataset, duplicate) ?? windowedOutLifecycleEvent(duplicate, "RunStarted");
    return { run: duplicate, event, existing: true };
  }

  const run = store.appendRun(buildRunRecord(input));
  const event = store.appendRunEvent(
    buildRunEventRecord({
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      runId: run.id,
      actorId: run.actorId,
      surface: run.surface,
      sessionId: run.sessionId,
      eventType: "RunStarted",
      status: "running",
      title: run.title ?? "Run started",
      safePayload: {
        title: run.title,
        task: run.task,
        summary: run.safeSummary
      },
      contextSnapshotId: run.contextSnapshotId,
      contractHash: run.contractHash,
      stateHash: run.stateHash,
      idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:RunStarted` : undefined,
      occurredAt: run.startedAt,
      sequence: 1
    })
  );
  const updatedRun = store.appendRun({ ...run, lastSequence: event.sequence, updatedAt: event.occurredAt });
  return { run: updatedRun, event };
}

export function recordRunEventOnStore(
  store: RunStoreLike,
  input: AppendRunEventInput,
  options: AppendPersistOptions = {}
): RunEventRecord {
  const dataset = store.snapshot();
  const run = findRunInScope(dataset, input);
  if (!run) throw new Error(`Run ${input.runId} not found in scope.`);
  const admission = store.runLifecycleAdmission?.();
  if (input.eventType === "RunFinished" && !isTerminalRunStatus(run.status)) admission?.assertRunCanFinish(run);
  const duplicate = duplicateEventByIdempotency(dataset, run.id, input.idempotencyKey);
  if (duplicate) {
    if (options.forcePersist) {
      // A failed Supabase flush leaves both optimistic rows in this long-lived
      // store. Re-enqueue the event and its run projection before mirror replay
      // may advance the outbox high-water mark.
      store.appendRunEvent(duplicate);
      store.appendRun(run);
    }
    return duplicate;
  }
  if (isTerminalRunStatus(run.status)) {
    throw new Error(`Run ${run.id} is already ${run.status}; cannot append ${input.eventType}.`);
  }
  if (input.eventType === "FanoutJoined" && input.safePayload?.settled === true) {
    admission?.assertSettlementCanBeRecorded(run, input.safePayload);
  }

  // The hydrated snapshot windows run_events (most recent 2000 workspace-wide), so an
  // older run's events may be absent and nextRunEventSequence would restart at 1,
  // violating run_events_sequence_unique. The run row itself maintains lastSequence on
  // every append — use it as the floor.
  const sequence = Math.max(nextRunEventSequence(dataset, run.id), (run.lastSequence ?? 0) + 1);
  const event = store.appendRunEvent(
    buildRunEventRecord({
      ...input,
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      runId: run.id,
      actorId: input.actorId ?? run.actorId,
      surface: input.surface ?? run.surface,
      sessionId: input.sessionId ?? run.sessionId,
      sequence
    })
  );

  const status = input.eventType === "ApprovalRequired"
    ? "waiting_approval"
    : input.eventType === "RunFinished"
      ? "succeeded"
      : input.eventType === "RunFailed"
        ? "failed"
        : input.eventType === "RunCancelled"
          ? "cancelled"
          : input.eventType === "ToolResult" && input.status === "blocked"
            ? "blocked"
            : run.status;
  store.appendRun({
    ...run,
    status,
    lastSequence: Math.max(run.lastSequence, event.sequence),
    updatedAt: event.occurredAt
  });
  return event;
}

function terminalEventForStatus(status: RunStatus): RunEventKind {
  if (status === "failed") return "RunFailed";
  if (status === "cancelled") return "RunCancelled";
  return "RunFinished";
}

function terminalEventTitle(status: RunStatus, summary?: string): string {
  if (summary) return summary;
  if (status === "failed") return "Run failed";
  if (status === "cancelled") return "Run cancelled";
  return "Run finished";
}

function completeRunOnStore(store: RunStoreLike, input: CompleteRunInput, status: RunStatus): RunLifecycleResult {
  const dataset = store.snapshot();
  const run = findRunInScope(dataset, input);
  if (!run) throw new Error(`Run ${input.runId} not found in scope.`);
  const eventType = terminalEventForStatus(status);
  const existingTerminal = (dataset.runEvents ?? []).find((event) => event.runId === run.id && event.eventType === eventType);
  if (isTerminalRunStatus(run.status)) {
    if (run.status !== status) throw new Error(`Run ${run.id} is already ${run.status}; cannot transition to ${status}.`);
    if (!existingTerminal) return { run, event: windowedOutLifecycleEvent(run, eventType), existing: true };
    return { run, event: existingTerminal, existing: true };
  }

  const now = input.now ?? new Date().toISOString();
  const requestedSummary = input.safeSummary ?? { summary: input.summary };
  const safeSummary = store.runLifecycleAdmission?.().terminalSummary(run, requestedSummary) ?? requestedSummary;
  const event = recordRunEventOnStore(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: run.id,
    actorId: input.actorId ?? run.actorId,
    surface: input.surface ?? run.surface,
    sessionId: input.sessionId ?? run.sessionId,
    eventType,
    status,
    title: terminalEventTitle(status, input.summary),
    safePayload: safeSummary,
    receiptId: input.receiptId,
    approvalId: input.approvalId,
    contextSnapshotId: input.contextSnapshotId,
    contractHash: input.contractHash,
    stateHash: input.stateHash,
    idempotencyKey: input.idempotencyKey,
    metadata: input.metadata,
    occurredAt: now
  });
  const updatedRun = store.appendRun({
    ...run,
    status,
    safeSummary: sanitizeRunPayload(safeSummary),
    contextSnapshotId: input.contextSnapshotId ?? run.contextSnapshotId,
    contractHash: input.contractHash ?? run.contractHash,
    stateHash: input.stateHash ?? run.stateHash,
    lastSequence: Math.max(run.lastSequence, event.sequence),
    updatedAt: now,
    finishedAt: status === "cancelled" ? run.finishedAt : now,
    cancelledAt: status === "cancelled" ? now : run.cancelledAt,
    metadata: sanitizeRunMetadata({ ...(run.metadata ?? {}), ...(input.metadata ?? {}) })
  });
  return { run: updatedRun, event };
}

export function finishRunOnStore(store: RunStoreLike, input: FinishRunInput): RunLifecycleResult {
  return completeRunOnStore(store, input, "succeeded");
}

export function failRunOnStore(store: RunStoreLike, input: FailRunInput): RunLifecycleResult {
  return completeRunOnStore(store, input, "failed");
}

export function cancelRunOnStore(store: RunStoreLike, input: CancelRunInput): RunLifecycleResult {
  return completeRunOnStore(store, input, "cancelled");
}

/**
 * Preserve the precision of durable timestamptz rows: Date.parse collapses distinct microseconds
 * into one millisecond, incorrectly letting per-run sequence reorder them and skip forward cursors.
 * Historical caller-supplied dates retain their Date.parse interpretation; invalid values keep the
 * existing epoch-zero fallback. Both paths share nanosecond units so their ordering stays total.
 */
function runEventTimeValue(event: Pick<RunEventRecord, "occurredAt">): bigint {
  const exact = isoInstantToEpochNanos(event.occurredAt);
  if (exact !== null) return exact;
  const parsed = Date.parse(event.occurredAt);
  return Number.isNaN(parsed) ? 0n : BigInt(parsed) * 1_000_000n;
}

function compareRunEventTimes(left: RunEventOrderKey, right: RunEventOrderKey): number {
  const leftTime = runEventTimeValue(left);
  const rightTime = runEventTimeValue(right);
  return leftTime < rightTime ? -1 : leftTime > rightTime ? 1 : 0;
}

/**
 * The only fields the comparators read. Widening them past `RunEventRecord` is what lets a
 * caller-held `RunEventCursor` be compared against a stored event with the very predicate the page
 * is ordered by, instead of forking a second near-copy of the ordering rule for cursors.
 */
type RunEventOrderKey = Pick<RunEventRecord, "id" | "sequence" | "occurredAt">;

function compareIds(left: RunEventOrderKey, right: RunEventOrderKey): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Order INSIDE one run: `sequence` is that run's own append counter, so it is the authority and
 * time only breaks ties. This is the order the surfaces advertise ("run events are ordered per
 * run, not by wall-clock guesswork") and the one every single-run consumer already reads.
 */
function compareWithinRun(left: RunEventOrderKey, right: RunEventOrderKey): number {
  return left.sequence - right.sequence || compareRunEventTimes(left, right) || compareIds(left, right);
}

/**
 * Order ACROSS runs: `sequence` restarts at 1 per run, so comparing it between runs interleaves
 * every run's #1 ahead of any run's #4 — a workspace read then pages the oldest slice of each run
 * instead of the newest activity. Wall-clock time is the only axis the runs share; sequence and id
 * break ties. This is deliberately the same `(occurred_at, sequence, id)` triple the Supabase
 * hydration window keysets on (`selectRecentRunEventRows`), so the page core selects is the page
 * the store actually loaded.
 */
function compareAcrossRuns(left: RunEventOrderKey, right: RunEventOrderKey): number {
  return compareRunEventTimes(left, right) || left.sequence - right.sequence || compareIds(left, right);
}

/**
 * THE paging rule, shared by `listRunEventsFromDataset` and `buildRunTimeline` so a store read and
 * the timeline page over the same scope can never disagree about which page they mean. `ordered`
 * is already in canonical order; this only decides WHICH window of it the caller asked for:
 * - no cursor -> the caller wants the HEAD of the stream, so the page is the newest `limit` events.
 * - a cursor  -> the caller is walking forward from a point it holds, so the page is the first
 *   `limit` events after it.
 * Either way the window is returned oldest-first, and `limit: 0` honestly returns nothing.
 */
function pageOrderedRunEvents<T>(
  ordered: T[],
  input: Pick<ListRunEventsInput, "limit" | "sinceSequence" | "after">
): T[] {
  const limit = input.limit;
  if (limit === undefined || ordered.length <= limit) return ordered;
  return input.sinceSequence === undefined && input.after === undefined
    ? ordered.slice(ordered.length - limit)
    : ordered.slice(0, limit);
}

/**
 * Canonical run timeline page.
 *
 * PAGING CONTRACT — the page is always presented oldest-first, but which page you get depends on
 * whether you supplied a cursor:
 * - No cursor: the caller is asking for the HEAD of the stream, so the page is the NEWEST `limit`
 *   events in scope (selected by the canonical order above, then still rendered oldest-first).
 *   Taking the first `limit` instead handed an unfiltered workspace read the OLDEST events —
 *   40 runs x 10 events at limit 100 returned sequences 1-3 of every run and never the newest work.
 * - `after` cursor (`RunEventCursor`): the caller is walking FORWARD from an event it already
 *   holds, so the page becomes the first `limit` events strictly after it in the same canonical
 *   order. This is the cross-run cursor: it is the `(occurredAt, sequence, id)` triple the order
 *   itself is built on, so consecutive pages neither skip nor repeat a row, including across a
 *   timestamp tie. Feed back the last item of a page to follow the stream.
 * - `sinceSequence` cursor: the same forward selection, but on a PER-RUN counter. It is only
 *   meaningful alongside `runId`; across runs it filters on a counter the runs do not share.
 *
 * `truncated` reports that more events matched the scope (after any cursor) than this page
 * carries, and `cursors` describes the newest matching event in scope (the last one in canonical
 * order), not the last one paged.
 */
export function buildRunTimeline(dataset: RunsSnapshot, input: ListRunEventsInput & { now?: Date }): RunTimeline {
  const limit = input.limit ?? 100;
  // Unpaged: listRunEventsFromDataset already applies the scope filters, the cursor, and the
  // canonical order, so the page below is a pure window over an already-correct sequence.
  const all = listRunEventsFromDataset(dataset, { ...input, limit: undefined });
  const truncated = all.length > limit;
  const events = pageOrderedRunEvents(all, { ...input, limit });
  const counts = Object.fromEntries(runEventKinds.map((kind) => [kind, 0])) as Record<RunEventKind, number>;
  for (const event of all) counts[event.eventType] += 1;
  const latest: RunEventRecord | undefined = all[all.length - 1];
  return {
    generatedAt: (input.now ?? new Date()).toISOString(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface,
    items: events.map((event) => ({
      id: event.id,
      runId: event.runId,
      source: "run_event",
      sequence: event.sequence,
      occurredAt: event.occurredAt,
      eventType: event.eventType,
      status: event.status,
      title: event.title,
      actorId: event.actorId,
      surface: event.surface,
      sessionId: event.sessionId,
      toolName: event.toolName,
      risk: event.risk,
      receiptId: event.receiptId,
      approvalId: event.approvalId,
      policyDecisionEventId: event.policyDecisionEventId,
      hookEventId: event.hookEventId,
      warRoomEventId: event.warRoomEventId,
      contextSnapshotId: event.contextSnapshotId,
      safePayload: event.safePayload
    })),
    cursors: {
      latestSequence: latest?.sequence,
      latestOccurredAt: latest?.occurredAt
    },
    counts,
    truncated
  };
}
