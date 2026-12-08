import { isSupabasePreDispatchError } from "./transient-retry.js";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { buildContextBundle } from "../context.js";
import { projectScopedDatasetView } from "../context/scope.js";
import { isIsoInstant, isoInstantToEpochMs } from "../iso-instant.js";
import { sha256 } from "../receipt.js";
import {
  emptySessionCloseoutEvidence,
  repairAskedSlugsFromHookEvents,
  resolveSessionCloseoutEvidence,
  type SessionCloseoutEvidence,
  type SessionCloseoutEvidenceScope,
  type SessionCloseoutSignals
} from "../skill-closeout-enforcement.js";
import { DEFAULT_TUNING } from "../tuning/defaults.js";
import { assertSkillForgeObservationAdmission, persistsSkillForgeObservationEmbedding } from "../skill-forge/observation-admission.js";
import {
  sessionCloseoutOverlayFromRows,
  sessionCloseoutOverlayRowFromOutboxRecord,
  sessionCloseoutOverlayRowsFromDataset,
  type SessionCloseoutOverlay,
  type SessionCloseoutOverlayRow,
  type SessionCloseoutOverlayScope
} from "../session-closeout-overlay.js";
import type {
  ContextBundle,
  ContextBundleInput,
  HookEventRecord,
  HubDataset,
  SkillForgeObservation,
  SkillOutcomeEvent
} from "../types.js";
import type { HubStore } from "./contract.js";
import { malformedHubDatasetCollection } from "./empty-dataset.js";
import { InMemoryHubStore } from "./in-memory.js";
import type { MemoryAddQueueResult, MemoryAddReplayOutcome, QueuedMemoryAdd } from "./memory-outbox.js";
import { tryWithPathLockAsync, withPathLock } from "./file-lock.js";
import {
  CLOSEOUT_EVIDENCE_FILE,
  closeoutEvidenceEntriesFromSnapshot,
  closeoutEvidenceEntryCoveredBySnapshot,
  closeoutEvidenceEntryFromOutboxRecord,
  guardCloseoutSessionRows,
  laterIso,
  mergeMirrorCloseoutEvidenceEntries,
  persistDrainedCloseoutSessionRows,
  persistDrainedRepairAsks,
  positiveCloseoutEvidence,
  protectCloseoutSessionRowsFromStalePublisher,
  readDurableCloseoutEvidence,
  readMirrorCloseoutEvidenceReplicas,
  readMirrorCloseoutSessionRows,
  readMirrorRepairAskEvidence,
  reconcileCloseoutSessionRowsAfterPublication,
  repairAskEntryFromOutboxRecord,
  REPAIR_ASK_COVERAGE_RESET_HOLD_MS,
  writeDurableAtomicMirrorFile,
  writeMirrorCloseoutEvidenceReplicas,
  type CloseoutSessionRowsDrainCursor,
  type MirrorCloseoutEvidenceEntry,
  type MirrorRepairAskEntry
} from "./mirror-closeout-evidence.js";
import {
  isPermanentOutboxError,
  isRecord,
  outboxErrorMessage,
  outboxFileSize,
  outboxNeedsLeadingNewline,
  PermanentOutboxError
} from "./mirror-outbox-primitives.js";
import type { StoreBackendCapabilities } from "../contracts/backend-capabilities.js";

// A-STORE-4: the failure-search outbox and the shared outbox primitives live in sibling modules;
// these keep every public name importable from this module.
export { PermanentOutboxError } from "./mirror-outbox-primitives.js";
export {
  FAILURE_SEARCH_OUTBOX_QUARANTINE_MAX_BYTES,
  appendFailureSearchOutboxRecord,
  drainFailureSearchOutbox,
  readFailureSearchOutboxDeadLetters,
  readFailureSearchOutboxRecords,
  summarizeFailureSearchOutboxDeadLetters,
  summarizeFailureSearchOutboxQuarantine
} from "./mirror-failure-search-outbox.js";
export type {
  DrainFailureSearchOutboxResult,
  FailureSearchOutboxDeadLetterRecord,
  FailureSearchOutboxDeadLetterSummary,
  FailureSearchOutboxInput,
  FailureSearchOutboxQuarantineSummary,
  FailureSearchOutboxRecord
} from "./mirror-failure-search-outbox.js";

// Local-first hook execution (ADR adr-local-first-hook-sync-v1). A hook is a cold,
// short-lived process; instead of hydrating the hub over the network on its hot
// path, it boots WARM from `snapshot.json` (a project-scoped mirror of the hub
// dataset) and records audit writes by APPENDING to `outbox.jsonl` — never a
// flush-at-exit round-trip. A background sync tick (the CLI `sync-tick` command)
// drains the outbox to Supabase and re-pulls the snapshot. All three artifacts
// live under one gitignored `<repo>/.serai/cache/` dir; this module owns their
// on-disk format and the MirrorSnapshotStore that reads/writes them.

export const MIRROR_SCHEMA_VERSION = 1;
// v2 (gptpro-0916 W-36-11..13): the snapshot stopped being a verbatim copy of the scoped
// HubDataset and became an explicit CONTENT projection — see projectMirrorSnapshotDataset.
// The bump is what forces every v1 snapshot on disk to be rejected at the header gate and
// reseeded, so no process can serve a pre-projection shape under a post-projection contract.
// v3: retain workspace-wide tuning even when its proposal has another projectId.
// Reject v2 snapshots because those rows may already have been filtered out.
export const MIRROR_PROJECTION_VERSION = 3;

const SNAPSHOT_FILE = "snapshot.json";
const OUTBOX_FILE = "outbox.jsonl";
const OUTBOX_SEGMENTS_DIR = "outbox.segments";
const OUTBOX_SEQ_FILE = "outbox.seq.json";
const OUTBOX_DLQ_FILE = "outbox.dlq.jsonl";
const OUTBOX_DLQ_META_FILE = "outbox.dlq.meta.json";
const OUTBOX_RETRY_FILE = "outbox.retry.json";
const SYNC_STATE_FILE = "sync.state.json";
const SYNC_LOCK_FILE = "sync";
const OUTBOX_RECORD_VERSION = 2;
// v2 reserves `nextSeq` before appending the record body. A v1 sidecar was
// written after the body and can therefore be syntactically valid but stale
// after a crash; rejecting it forces one cold high-water recovery scan.
const OUTBOX_SEQ_VERSION = 2;
const OUTBOX_SEGMENT_MAX_BYTES = 256 * 1024;
const DEFAULT_OUTBOX_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_DLQ_MAX_BYTES = 32 * 1024 * 1024;
const DLQ_HIGH_WATER_FRACTION = 0.8;
const OUTBOX_RETRY_STATE_VERSION = 1;
const MAX_OUTBOX_RETRY_ENTRIES = 32;
/**
 * Retry budget for one outbox record before it is quarantined and the queue moves on.
 *
 * Without a ceiling, a single record whose error we cannot prove permanent blocks the head of
 * the queue forever — every later record stops syncing behind it. The sibling failure-search
 * queue has always had this escape (`MAX_FAILURE_SEARCH_OUTBOX_ATTEMPTS`); the durable outbox
 * did not, and on 2026-07-25 one replayed cross-tenant session-intent write wedged ~8,900
 * records behind it. Quarantine is not a verdict that the record is bad — see the
 * "attempts-exhausted" contract on OutboxDeadLetterRecord.
 */
const MAX_OUTBOX_REPLAY_ATTEMPTS = 5;
const DEFAULT_OUTBOX_FLUSH_TIMEOUT_MS = 90_000;
const DEFAULT_OUTBOX_FLUSH_SETTLEMENT_TIMEOUT_MS = 5_000;
// Hard ceiling on how long a single in-flight flush may hold the settlement slot.
// The per-batch deadline already aborts a hung flush, but a store call that IGNORES
// the abort keeps its promise pending forever — the slot never clears and every
// later drain defers with "previous flush still running". That was the 4-day Jul 14
// wedge. Past this ceiling the stuck flush is abandoned (its slot released) so the
// next cycle takes over. Must sit comfortably above the per-batch deadline.
const DEFAULT_OUTBOX_FLUSH_WEDGE_MS = 120_000;

// Bound on the dedup-key set persisted in sync.state.json. The high-water `seq`
// makes normal draining replay-free; these keys only guard the crash-after-push-
// before-state-write window, so a few hundred recent keys is ample.
const MAX_PUSHED_KEYS = 512;
// This is deliberately a SOFT threshold, never an eviction cap. If the remote
// refresh is down for more than this many distinct closeouts, every unreflected
// positive remains durable; the threshold only asks the writer to retry pruning
// entries that the current snapshot already proves.
const CLOSEOUT_EVIDENCE_SOFT_COMPACTION_THRESHOLD = 512;

export interface MirrorScope {
  workspaceId: string;
  projectId?: string;
}

/**
 * A facet whose rows in this snapshot were NOT refreshed with the rest: the sync daemon carried them
 * forward from the previous published snapshot because the facet's read failed transiently
 * (REFRESH-TIMEOUT-0925). `since` is when those rows were last actually read from the hub; it is
 * inherited across consecutive carries, so it never moves forward while the facet stays degraded.
 */
export interface MirrorStaleFacet {
  facet: string;
  since: string;
}

export interface MirrorSnapshotHeader {
  schemaVersion: number;
  projectionVersion: number;
  tuningVersion: string;
  syncedAt: string;
  scope: MirrorScope;
  contractHash: string;
  /** Present only when some facet was carried forward; every other facet is as fresh as `syncedAt`. */
  staleFacets?: MirrorStaleFacet[];
}

export interface MirrorSnapshotFile extends MirrorSnapshotHeader {
  dataset: HubDataset;
}

export interface MirrorSnapshotWriteOptions {
  projectionVersion?: number;
  tuningVersion?: string;
  contractHash?: string;
}

export interface MirrorSnapshotPublishOptions extends MirrorSnapshotWriteOptions {
  /**
   * LOAD-REGRESSION-0925 review F2: the outbox high-water mark this publisher drained through
   * BEFORE the refresh its dataset comes from — only a drain-then-refresh publisher (the sync
   * daemon, `hub sync`) may set it. Session-row sidecar entries carried at or below it are pruned.
   */
  coversOutboxThroughSeq?: number;
  /** Facets carried forward from the previous snapshot instead of refreshed; written to the header. */
  staleFacets?: readonly MirrorStaleFacet[];
  /**
   * C-OPT-publish-parse-reuse: a `loadMirrorSnapshot` result the caller already holds for this
   * directory (the sync daemon's carry-forward parse). Under the publication lock it stands in for
   * the outgoing snapshot only while it is provably the generation on disk: the parse carries this
   * process's generation proof and the file's stat identity and header still match it. Anything
   * else (a peer published since, a caller-built or cloned object, a racing load with no proof)
   * falls back to parsing `snapshot.json` exactly as before. Read-only: the publish never mutates it.
   */
  currentParse?: MirrorSnapshotFile;
}

export interface MirrorSnapshotReadOptions extends MirrorSnapshotWriteOptions {
  expectedScope?: MirrorScope;
  /** Keep one-release compatibility with pre-header snapshots while still scope-checking them. */
  allowLegacyHeader?: boolean;
}

export interface MirrorSnapshotStoreOptions extends MirrorSnapshotReadOptions {
  clone?: boolean;
  /**
   * The result of a `loadMirrorSnapshot(mirrorDir, <equivalent options>)` the caller
   * ALREADY performed, handed over so the constructor does not read the same file again:
   *
   *   - a `MirrorSnapshotFile` — RE-VALIDATED against the same gates this store's own
   *     load applies (`expectedScope`, contract hash, projection/tuning version, dataset
   *     shape), then adopted with TAKE-OWNERSHIP semantics: the store uses
   *     `preloaded.dataset` under `clone: false` and mutates it in place, so the caller
   *     must not read or reuse that object afterwards. Re-validation is a header
   *     comparison over an already-parsed object — no read, no parse — so trust here is
   *     structural rather than a caller convention. A hand-off that fails those gates is
   *     discarded and the store loads for itself, so a caller mismatch costs one read
   *     instead of adopting foreign data or silently losing a valid mirror. Under
   *     `allowLegacyHeader: false` the hand-off is always discarded: a pre-header file
   *     loaded permissively carries a synthesized complete header, so its legacy-ness
   *     cannot be recovered by comparison and only a re-read gives the strict verdict.
   *   - `null` — the caller's load yielded nothing (absent, scope-mismatched, or
   *     unreadable snapshot). The store boots cold from `seed` without re-reading.
   *   - `undefined` (the default) — no hand-off; the store loads the file itself.
   *
   * This exists because the hook path validates the mirror kernel and then constructs a
   * store from the same file, which parsed `snapshot.json` twice on every governed tool
   * call — tens of MB per parse on a dogfood machine.
   *
   * It is deliberately an explicit hand-off and NOT a memo cache inside
   * `loadMirrorSnapshot`: `readSessionCloseoutSignals` below must observe peer processes'
   * writes, and in-place mutation never bumps mtime, so an mtime-keyed cache would serve it
   * this store's own mutated dataset. That path skips its re-read only under a store-local
   * proof it owns (`adoptedSnapshotStillOnDisk`) — the file is still the exact generation this
   * store adopted AND none of the rows the closeout predicate reads have moved since — and a
   * hand-off that is a generation behind the file fails that proof rather than suppressing it.
   */
  preloaded?: MirrorSnapshotFile | null;
}

// The hook-emitted writes routed to the outbox. Every one is idempotent on replay:
// receipts/hook-events/run-events carry idempotency keys or id-based upserts,
// skill-forge rows are content-addressed, usage/intent are upserts, and presence
// replaces one bounded workspace+actor+surface row. createCompactionArtifact is
// deliberately ABSENT — it internally calls recordRunEvent (a wrapped method),
// which would double-capture, and it never fires on the surface-native (--harness)
// hook hot path.
export const OUTBOX_CAPTURE_METHODS = [
  "appendReceipt",
  // Genuine closeout skill reflection creates a complete delegated-work unit on the warm mirror.
  // Capture every lineage primitive so the short-lived hook cannot report `delegated` while the
  // remote store receives only its receipts/run-event. Each writer upserts by stable record id.
  "appendRun",
  "appendRunEvent",
  "appendWorkflowTask",
  "appendDelegationRecord",
  "upsertAgentHeartbeat",
  "appendHookEvent",
  "appendPolicyDecisionEvent",
  "appendSkillForgeObservation",
  "appendSkillUsage",
  "appendCoachSuppression",
  "appendScratchpadNote",
  "appendRetrievalReceipt",
  // SKR-6: the closeout adopts a rated SHIPPED bundle skill as a hub row before it
  // evaluates. `skill_outcome_events.skill_id` and `skill_attribution_events.skill_id`
  // both carry `references skill_candidates(id) on delete cascade`, so journaling the
  // children without their parent makes the drain fail FK 23503 — and 23503 is not a
  // permanent error, so it burns the full replay budget before quarantine. Capture is
  // ordered: adoption runs before `evaluateHookEvent`, and `appendOutboxRecord` assigns
  // a monotonic `seq` under a path lock that the drain replays in order, so the parent
  // op always lands first. Idempotent on replay — `appendSkillCandidate` upserts by id
  // on both backends and the Supabase persist absorbs a durable row by canonical key.
  "appendSkillCandidate",
  // Evidence model v2 attribution/outcome events REQUIRE capture: mirror-path
  // closeouts emit them from short-lived hook processes, so without journaling
  // they vanish. Idempotent on replay (id/sourceHash dedupe + ignoreDuplicates).
  "appendSkillAttributionEvent",
  "appendForgeActionEvent",
  "appendSkillOutcomeEvent",
  "recordRunEvent",
  "setSessionIntentState",
  // Actor-scoped sticky intent is written while compiling warm-mirror context.
  // It must be captured here as well as in the legacy replay superset below;
  // otherwise the nested receipt becomes the only journaled side effect and the
  // intent itself disappears with the short-lived hook process.
  "setActorScopeIntentState",
  "emitWarRoomEvent"
] as const;

export interface MirrorOutboxCaptureSnapshot {
  outboxSeqs: number[];
  capacitySpilledSeqs: number[];
  /** At least one captured record is no longer in the live outbox prefix. */
  nonPrefix: boolean;
  appendFailed: boolean;
}

interface ActiveMirrorOutboxCapture {
  outboxSeqs: number[];
  outboxRecords: Array<{ dir: string; seq: number }>;
  appendFailed: boolean;
}

const activeMirrorOutboxCaptures = new Map<symbol, ActiveMirrorOutboxCapture>();
const mirrorOutboxCaptureContext = new AsyncLocalStorage<readonly ActiveMirrorOutboxCapture[]>();

/** Start a process-local observation window for writes captured by any mirror store. */
export function beginMirrorOutboxCapture(): symbol {
  const token = Symbol("serai.mirror-outbox-capture");
  activeMirrorOutboxCaptures.set(token, {
    outboxSeqs: [],
    outboxRecords: [],
    appendFailed: false
  });
  return token;
}

/** Run one command inside its capture window without observing unrelated concurrent writes. */
export function runWithMirrorOutboxCapture<T>(token: unknown, operation: () => Promise<T>): Promise<T> {
  if (typeof token !== "symbol") return operation();
  const capture = activeMirrorOutboxCaptures.get(token);
  if (!capture) return operation();
  const parentCaptures = mirrorOutboxCaptureContext.getStore() ?? [];
  const captures = parentCaptures.includes(capture) ? parentCaptures : [...parentCaptures, capture];
  return mirrorOutboxCaptureContext.run(captures, operation);
}

/** Consume one observation window. An empty snapshot means no mirror write ran. */
export function consumeMirrorOutboxCapture(token: unknown): MirrorOutboxCaptureSnapshot | undefined {
  if (typeof token !== "symbol") return undefined;
  const capture = activeMirrorOutboxCaptures.get(token);
  if (!capture) return undefined;
  activeMirrorOutboxCaptures.delete(token);
  const liveSeqs: number[] = [];
  const capacitySpilledSeqs = new Set<number>();
  let nonPrefix = false;
  const recordsByDir = new Map<string, number[]>();
  for (const record of capture.outboxRecords) {
    const seqs = recordsByDir.get(record.dir) ?? [];
    seqs.push(record.seq);
    recordsByDir.set(record.dir, seqs);
  }
  // The writer that rotates a segment may be another hook process, so process-local
  // notifications are not evidence. Reconcile every captured identity against durable state
  // while holding the same lock used by append/spill. An absent record is conservatively a
  // non-prefix result even when no surviving capacity letter explains where it went.
  for (const [dir, capturedSeqs] of recordsByDir) {
    withPathLock(join(dir, OUTBOX_FILE), () => {
      const live = new Set(readOutboxRecords(dir).map((record) => record.seq));
      const capacity = new Set<number>();
      forEachOutboxDeadLetter(dir, (letter) => {
        if (letter.errorKind === "capacity") capacity.add(letter.seq);
      });
      for (const seq of capturedSeqs) {
        if (live.has(seq)) liveSeqs.push(seq);
        else nonPrefix = true;
        if (capacity.has(seq)) capacitySpilledSeqs.add(seq);
      }
    });
  }
  return {
    outboxSeqs: liveSeqs,
    capacitySpilledSeqs: [...capacitySpilledSeqs].sort((left, right) => left - right),
    nonPrefix,
    appendFailed: capture.appendFailed
  };
}

function noteMirrorOutboxCaptured(dir: string, seq: number): void {
  for (const capture of mirrorOutboxCaptureContext.getStore() ?? []) {
    capture.outboxSeqs.push(seq);
    capture.outboxRecords.push({ dir, seq });
  }
}

function noteMirrorOutboxCaptureFailed(): void {
  for (const capture of mirrorOutboxCaptureContext.getStore() ?? []) capture.appendFailed = true;
}

// Skill-forge clusters are derived data, recomputed from observations by any
// Supabase-backed context and by the gardener. Journaling hook-context recomputes
// was 77% of a 229k-record backlog in the 2026-07-11 incident, so capture excludes
// clusters while this replay superset retains legacy outbox compatibility.
export const OUTBOX_WRITE_METHODS = [
  "appendReceipt",
  "appendRun",
  "appendRunEvent",
  "appendWorkflowTask",
  "appendDelegationRecord",
  "upsertAgentHeartbeat",
  "appendHookEvent",
  "appendPolicyDecisionEvent",
  "appendSkillForgeObservation",
  "appendSkillForgeCluster",
  "appendSkillUsage",
  "appendCoachSuppression",
  "appendScratchpadNote",
  // Scratchpad intake is a composite note + occurrence write. It is captured by
  // MirrorSnapshotStore.intakeScratchpadNote (not the generic wrappers) so replay
  // preserves both halves atomically instead of journaling only the nested note.
  "intakeScratchpadNote",
  "appendRetrievalReceipt",
  // Attribution + outcome events (evidence model v2): mirror-path closeouts emit the
  // load/application/upgraded-outcome ledger rows that feed autonomous promotion —
  // without outbox capture they mutated only the short-lived hook process and
  // vanished. Both are idempotent on replay (in-memory id/sourceHash dedupe +
  // ignoreDuplicates upserts on the Supabase persists).
  // `appendSkillCandidate` is the FK parent of the two rows below (SKR-6) — replay
  // resolves handlers through this superset, so omitting it here would dead-letter the
  // journaled adoption with "No replay handler" and leave the children orphaned.
  "appendSkillCandidate",
  "appendSkillAttributionEvent",
  "appendForgeActionEvent",
  "appendSkillOutcomeEvent",
  "recordRunEvent",
  "setSessionIntentState",
  "setActorScopeIntentState",
  "emitWarRoomEvent",
  // Replay through the governed tool route so the durable store owns the atomic saga and memory id.
  "invokeMemoryAdd"
] as const;

export type OutboxWriteMethod = (typeof OUTBOX_WRITE_METHODS)[number];
export type { MemoryAddQueueResult, QueuedMemoryAdd } from "./memory-outbox.js";
export const OUTBOX_TRIAGE_TOMBSTONE_METHOD = "__seraiTriageTombstone" as const;
export type OutboxReplayMethod = OutboxWriteMethod | typeof OUTBOX_TRIAGE_TOMBSTONE_METHOD;

const OUTBOX_WRITE_METHOD_LOOKUP: Record<string, true> = Object.fromEntries(OUTBOX_WRITE_METHODS.map((method) => [method, true]));

export interface OutboxRecord {
  schemaVersion?: number;
  /** Monotonic per-outbox sequence; the drain advances a high-water mark over it. */
  seq: number;
  /** Stable operation identity. v2 records use this as the replay/dedup key. */
  operationId?: string;
  /** Replay guard key. v1 records used content hashes; v2 records use operationId. */
  key: string;
  method: OutboxReplayMethod;
  args: unknown[];
  createdAt: string;
}

interface OutboxSeqState {
  schemaVersion: number;
  nextSeq: number;
  /** Highest sequence whose complete record body was appended successfully. */
  committedSeq: number;
  activeSegment?: string;
}

export interface OutboxDeadLetterRecord {
  schemaVersion: number;
  failedAt: string;
  seq: number;
  operationId?: string;
  key: string;
  method: string;
  // "capacity": the record was evicted ONLY because the durable outbox hit its
  // total byte cap — it never failed a real push, so it is fully recoverable and
  // is redrivable by default (`hub cache:redrive-dlq`). It must be EXCLUDED from
  // any "permanent failure" accounting. "permanent"/"unknown-method" are genuine
  // terminal failures (validation/schema/no replay handler).
  // "attempts-exhausted": the retry budget ran out on an error we could not prove
  // permanent. Quarantined to keep the head of the queue moving, NOT because the
  // record is known-bad — worth a manual `--errorKind attempts-exhausted` re-drive
  // once the underlying cause is fixed.
  // "already-applied": reserved for an explicitly verified replay outcome whose exact
  // durable payload was proven equivalent. A raw unique violation is NOT enough evidence:
  // it may name a secondary unique index while the intended row is absent, so unverified
  // 23505s are quarantined as permanent failures and remain on the operator alarm path.
  errorKind: "permanent" | "unknown-method" | "capacity" | "attempts-exhausted" | "already-applied";
  error: string;
  spilled?: "outbox-cap";
  record: OutboxRecord;
}

export interface OutboxDlqLossReceipt {
  schemaVersion: 1;
  droppedGenerations: number;
  droppedCount: number;
  droppedSeqRange?: { first: number; last: number };
  at: string;
  /** Operator acknowledgement preserves the loss evidence but settles its warning verdict. */
  acknowledgedAt?: string;
}

export interface OutboxDlqStats {
  count: number;
  bytes: number;
  generations: number;
  /** DLQ population split by errorKind ("permanent"/"unknown-method"/"capacity"). */
  byErrorKind: Record<string, number>;
  loss?: OutboxDlqLossReceipt;
}

export type OutboxRetryClassification = "replay-retryable" | "flush";

export interface OutboxRetryEntry {
  seq: number;
  operationId?: string;
  key: string;
  method: string;
  classification: OutboxRetryClassification;
  attempts: number;
  lastError: string;
  lastAttemptAt: string;
}

export interface OutboxRetryState {
  schemaVersion: number;
  entries: OutboxRetryEntry[];
}

export type OutboxDrainClassification =
  | "empty"
  | "success"
  | "falling-behind"
  | "completed-with-errors"
  | "replay-deferred"
  | "flush-deferred"
  | "budget-deferred";

export type OutboxDrainSkipReason = "unsupported-subagent-live-kind";
export type OutboxDrainSkipCounts = Partial<Record<OutboxDrainSkipReason, number>>;
export type OutboxPendingEstimateKind = "exact" | "saturated";

export interface OutboxDrainDiagnostics {
  attemptedAt: string;
  completedAt?: string;
  classification: OutboxDrainClassification;
  ackedSeq: number;
  pushed: number;
  skipped: number;
  /** Partial projections omitted deliberately, counted by their machine-readable reason. */
  skippedByReason?: OutboxDrainSkipCounts;
  pendingBefore: number;
  /** Whether pendingBefore is comparable to another count or hit the bounded-scan limit. */
  pendingBeforeEstimateKind?: OutboxPendingEstimateKind;
  pendingAfter?: number;
  /** Whether pendingAfter is comparable to another count or hit the bounded-scan limit. */
  pendingAfterEstimateKind?: OutboxPendingEstimateKind;
  dlqBefore: number;
  dlqAfter?: number;
  dlqGrowth?: number;
  /** Persisted adaptive ceiling for the next flush batch. */
  flushBatchSize?: number;
  /** Consecutive clean drains used to discard a stale persisted low-water hint. */
  consecutiveSuccesses?: number;
  /**
   * Outbox bodies this drain's compaction could not replace (for example a rename refused while
   * another process holds the file open). Those bodies keep their already-pushed records, which
   * every reader skips by `lastPushedSeq`; the next drain compacts them again. Absent when zero.
   */
  uncompactedBodies?: number;
  firstBlocked?: {
    seq: number;
    method: string;
    error: string;
    classification: OutboxRetryClassification;
    attempts?: number;
  };
  errors: Array<{ seq: number; method: string; error: string }>;
}

export class RetryableOutboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableOutboxError";
  }
}

export class OutboxFlushDeadlineError extends RetryableOutboxError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Outbox flush batch exceeded its ${timeoutMs}ms deadline`);
    this.name = "OutboxFlushDeadlineError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The abort reason for a flush that held the settlement slot past the hard wedge
 * ceiling. It is abandoned (not awaited) so the next drain can take over; retryable
 * because outbox replay is idempotent by seq + operationId/key, so re-pushing the
 * same records is safe even if the abandoned flush is secretly still running.
 */
export class OutboxFlushWedgeError extends RetryableOutboxError {
  readonly heldMs: number;
  readonly ceilingMs: number;

  constructor(heldMs: number, ceilingMs: number) {
    super(`Outbox flush wedged: held the settlement slot ${heldMs}ms (ceiling ${ceilingMs}ms); abandoned so the next drain can take over`);
    this.name = "OutboxFlushWedgeError";
    this.heldMs = heldMs;
    this.ceilingMs = ceilingMs;
  }
}

export interface MirrorSyncState {
  schemaVersion: number;
  /** Highest outbox seq confirmed pushed to Supabase. */
  lastPushedSeq: number;
  /** Recent dedup keys (bounded) guarding a crash between push and state write. */
  pushedKeys: string[];
  /** Last successful sync tick (drain + optional pull). */
  lastSyncedAt?: string;
  /** Liveness signal a hook reads to decide whether to spawn another tick. */
  heartbeatAt?: string;
  /** Last daemon cycle start observed for this mirror scope. */
  lastCycleStartedAt?: string;
  /** Last daemon cycle completion observed for this mirror scope. */
  lastCycleCompletedAt?: string;
  /** Last daemon cycle that refreshed and persisted this mirror scope. */
  lastSuccessAt?: string;
  /** Last daemon cycle error for this mirror scope, if any. */
  lastError?: string;
  /** Consecutive daemon cycles that failed to refresh/persist this mirror scope. */
  consecutiveErrors?: number;
  /** Last local outbox drain attempt, including deferred replay/flush diagnostics. */
  outboxDrain?: OutboxDrainDiagnostics;
  /** Last time the drain attempted this scope, even if no high-water advanced. */
  lastDrainAttemptAt?: string;
  /** Last time the drain made durable progress: ACKed seq advanced or records were pushed/skipped. */
  lastDrainProgressAt?: string;
}

export interface DrainOutboxResult {
  pushed: number;
  skipped: number;
  /** Partial projections omitted deliberately, counted by their machine-readable reason. */
  skippedByReason?: OutboxDrainSkipCounts;
  lastSeq: number;
  /** A push flush failed; the batch was left queued for the next tick. */
  deferred: boolean;
  errors: { seq: number; method: string; error: string }[];
}

// --- snapshot.json ---------------------------------------------------------

export function mirrorSnapshotContractHash(options: MirrorSnapshotWriteOptions = {}): string {
  const projectionVersion = options.projectionVersion ?? MIRROR_PROJECTION_VERSION;
  const tuningVersion = options.tuningVersion ?? DEFAULT_TUNING.tuningVersion;
  return sha256({
    kind: "serai.mirror.snapshot",
    schemaVersion: MIRROR_SCHEMA_VERSION,
    projectionVersion,
    tuningVersion
  });
}

function resolveMirrorSnapshotHeaderOptions(options: MirrorSnapshotWriteOptions = {}): Required<MirrorSnapshotWriteOptions> {
  const projectionVersion = options.projectionVersion ?? MIRROR_PROJECTION_VERSION;
  const tuningVersion = options.tuningVersion ?? DEFAULT_TUNING.tuningVersion;
  const contractHash = options.contractHash ?? mirrorSnapshotContractHash({ projectionVersion, tuningVersion });
  return { projectionVersion, tuningVersion, contractHash };
}

function scopesMatch(actual: MirrorScope | undefined, expected: MirrorScope): boolean {
  return actual?.workspaceId === expected.workspaceId && (actual.projectId ?? undefined) === (expected.projectId ?? undefined);
}

function normalizeMirrorSnapshotHeader(
  parsed: Partial<MirrorSnapshotFile>,
  options: MirrorSnapshotReadOptions
): MirrorSnapshotHeader | undefined {
  if (parsed.schemaVersion !== MIRROR_SCHEMA_VERSION) return undefined;
  if (!parsed.scope || typeof parsed.scope.workspaceId !== "string") return undefined;
  if (options.expectedScope && !scopesMatch(parsed.scope, options.expectedScope)) return undefined;

  const hasCompleteHeader =
    typeof parsed.projectionVersion === "number"
    && typeof parsed.tuningVersion === "string"
    && parsed.tuningVersion.length > 0
    && typeof parsed.contractHash === "string"
    && parsed.contractHash.length > 0;

  if (!hasCompleteHeader) {
    if (options.allowLegacyHeader === false) return undefined;
    return {
      schemaVersion: MIRROR_SCHEMA_VERSION,
      // Pre-header content has no projection contract; never label it as the current one.
      ...resolveMirrorSnapshotHeaderOptions({ projectionVersion: 0 }),
      syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : new Date(0).toISOString(),
      scope: parsed.scope
    };
  }

  const projectionVersion = parsed.projectionVersion!;
  const tuningVersion = parsed.tuningVersion!;
  if (projectionVersion !== (options.projectionVersion ?? MIRROR_PROJECTION_VERSION)) return undefined;
  if (options.tuningVersion && tuningVersion !== options.tuningVersion) return undefined;

  const expectedContractHash = options.contractHash ?? mirrorSnapshotContractHash({ projectionVersion, tuningVersion });
  if (parsed.contractHash !== expectedContractHash) return undefined;

  // A marker that is present but unreadable leaves no way to tell which rows were carried, or since
  // when: a cold cache, like any other header this reader cannot vouch for.
  const marker = readMirrorStaleFacetsMarker(parsed.staleFacets);
  if (!marker) return undefined;
  const staleFacets = marker.facets;
  return {
    schemaVersion: MIRROR_SCHEMA_VERSION,
    projectionVersion,
    tuningVersion,
    syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : new Date(0).toISOString(),
    scope: parsed.scope,
    contractHash: parsed.contractHash,
    ...(staleFacets ? { staleFacets } : {})
  };
}

/**
 * The header's carried-forward marker. An absent marker (and an empty list, which no publisher
 * writes) means every facet is as fresh as `syncedAt`: `{}`. A marker that is present but malformed
 * answers `undefined`, which is NOT the same thing: the snapshot carried some facet forward and no
 * longer says which or since when, so reading it as unmarked would age carried rows by the
 * publication time. Both readers (the full load and the header probe) reject such a snapshot.
 */
function readMirrorStaleFacetsMarker(value: unknown): { facets?: MirrorStaleFacet[] } | undefined {
  if (value === undefined) return {};
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return {};
  const facets: MirrorStaleFacet[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const { facet, since } = entry;
    if (typeof facet !== "string" || facet.length === 0) return undefined;
    // A strict, zoned, calendar-possible instant: a lenient parse would also take a phrase, a
    // zone-less time read in host-local time, or an impossible date as the age of carried rows.
    if (typeof since !== "string" || !isIsoInstant(since)) return undefined;
    facets.push({ facet, since });
  }
  return { facets };
}

/**
 * The JSON text of the header's `staleFacets` value as the fixed probe sees it: `undefined` when the
 * header has no such key, `null` when the key is there but its value is not a complete array within
 * the header. Strings are skipped whole, so a bracket inside a facet name does not end the array.
 */
function probeMirrorStaleFacetsJson(header: string): string | null | undefined {
  const key = /"staleFacets"\s*:\s*/.exec(header);
  if (!key) return undefined;
  const start = key.index + key[0].length;
  if (header[start] !== "[") return null;
  let depth = 0;
  let inString = false;
  for (let index = start; index < header.length; index += 1) {
    const char = header[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return header.slice(start, index + 1);
    }
  }
  return null;
}

export function loadMirrorSnapshot(dir: string, options: MirrorSnapshotReadOptions = {}): MirrorSnapshotFile | undefined {
  const path = join(dir, SNAPSHOT_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const before = readMirrorSnapshotGeneration(dir);
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MirrorSnapshotFile> | null;
    // A schemaVersion/shape mismatch means a format change or a half-written file:
    // treat it as a cold cache (reseed) rather than serving a stale/torn shape.
    if (!parsed) return undefined;
    if (!parsed.dataset || typeof parsed.dataset !== "object") return undefined;
    const header = normalizeMirrorSnapshotHeader(parsed, options);
    if (!header) return undefined;
    const loaded = { ...header, dataset: parsed.dataset as HubDataset };
    const after = readMirrorSnapshotGeneration(dir);
    // Publishers replace the file atomically. Matching descriptor identities on both sides
    // bind this parse to that generation even if a later publication repeats syncedAt.
    // A racing publication or a legacy header simply leaves the parse without reuse proof.
    if (sameMirrorSnapshotGeneration(before, after) && after &&
        after.syncedAt === loaded.syncedAt && after.contractHash === loaded.contractHash) {
      loadedMirrorSnapshotGenerations.set(loaded.dataset, after);
    }
    return loaded;
  } catch {
    return undefined;
  }
}

/**
 * Preserve positive closeout evidence before the drain advances past its source records.
 * Failure is intentionally fatal to that checkpoint: the outbox remains readable below
 * the old HWM, so a later drain can retry without creating an evidence-free interval.
 */
function persistDrainedCloseoutEvidence(
  dir: string,
  records: readonly OutboxRecord[],
  cursor: CloseoutSessionRowsDrainCursor
): void {
  const additions = records
    .map(closeoutEvidenceEntryFromOutboxRecord)
    .filter((entry): entry is MirrorCloseoutEvidenceEntry => entry !== undefined);
  const askAdditions = records
    .map(repairAskEntryFromOutboxRecord)
    .filter((entry): entry is MirrorRepairAskEntry => entry !== undefined);
  if (records.length === 0 && cursor.ackedThroughSeq <= cursor.previousAckedSeq) return;
  const path = join(dir, CLOSEOUT_EVIDENCE_FILE);
  withPathLock(path, () => {
    // Review F9: the session-row sidecar is best-effort evidence, never a reason to wedge the HWM
    // for every record. On failure it is removed, so every reader answers incomplete (fail closed)
    // until the next drain restarts coverage.
    guardCloseoutSessionRows(dir, () => persistDrainedCloseoutSessionRows(dir, records, cursor));
    persistDrainedRepairAsks(dir, askAdditions);
    if (additions.length === 0) return;
    const current = readMirrorCloseoutEvidenceReplicas(dir);
    let entries = current.entries;
    if (entries.length >= CLOSEOUT_EVIDENCE_SOFT_COMPACTION_THRESHOLD) {
      const snapshot = loadMirrorSnapshot(dir)?.dataset;
      if (snapshot) entries = entries.filter((entry) => !closeoutEvidenceEntryCoveredBySnapshot(entry, snapshot));
    }
    writeMirrorCloseoutEvidenceReplicas(
      dir,
      mergeMirrorCloseoutEvidenceEntries([...entries, ...additions])
    );
  });
}

/**
 * CONTENT projection for the mirror snapshot (gptpro-0916 W-36-11..13).
 *
 * `projectScopedDatasetView` is a SCOPE projection: it drops foreign-project ROWS. This is the
 * orthogonal, per-field half — it drops CONTENT that no mirror-reachable reader consumes, so the
 * hook path parses less JSON on every fire. The durable store is untouched: the outbox replays the
 * records a hook actually wrote, never a row re-read out of the snapshot, so a field absent here
 * can never propagate into Supabase.
 *
 * Every rule below is admitted only on read-trace evidence (`test/mirror-read-trace.ts` +
 * `test/mirror-projection-read-trace.test.ts`) plus a differential byte-equality test over the
 * real outputs. Ruling D2 of `reports/gptpro-0916/verify-36.md` governs the shape: SHAPE, never
 * cap — nothing here truncates a value to a byte budget, and a collection with any mirror-reachable
 * reader keeps whatever that reader consumes.
 *
 * `scratchpadNotes` is deliberately NOT projected. The issue-36 brief proposed collapsing it to
 * `{ workspaceId, sessionId }` closeout tuples on the premise that the closeout boolean is its only
 * mirror consumer; the read trace disproves that. `getContext` feeds the retrieval corpus from
 * `buildSearchableRecords`, which reads `title`/`body`/`metadata`/`area`/`severity`/`agentLabel`/
 * `sourceReceiptIds`; and `MirrorSnapshotStore.intakeScratchpadNote` dedupes on `contentKey`/
 * `duplicateOfId`/`occurrenceCount`/`reporterActorIds`. Notes stay whole. (`hub scratchpad list`
 * is not mirror-served; it reads the live store so another process's resolve is never shadowed.)
 */
export function projectMirrorSnapshotDataset(dataset: HubDataset): HubDataset {
  return {
    ...dataset,
    ...(Array.isArray(dataset.skillForgeClusters)
      ? { skillForgeClusters: dataset.skillForgeClusters.map(projectMirrorSkillForgeCluster) }
      : {}),
    ...(Array.isArray(dataset.retrievalReceipts)
      ? { retrievalReceipts: dataset.retrievalReceipts.map(projectMirrorRetrievalReceipt) }
      : {})
  };
}

/**
 * The only `SkillForgeCluster` field the mirror snapshot drops (gptpro-0916 W-36-12).
 *
 * The brief proposed narrowing cluster rows to `summarizeSkillForgeCluster`'s nine fields plus
 * scope/ordering. The read trace disproves that narrowing: the cross-seat projection at
 * `skill-evidence-projection.ts` reads `actorIds` to decide viewer alignment (which is what makes
 * the emitted `workflowFingerprint` opaque or not) and `observationIds`/`correctionHash`/`metadata`
 * to build the opaque refs; `revision` is read by the `addAgentSkill`/`mergeSkills`/
 * `recordSkillContribution` revision ledger; and `metadata.flywheelSettlement`/`candidateName`/
 * `candidateSlug`/`authoredLesson`/`actions` are read by the gardener, flywheel and
 * recommendation-revision paths. All of those are mirror-reachable, so the rows keep them.
 *
 * `centroidEmbedding` is the exception and the mass: it is WRITTEN by
 * `skill-forge-aggregation.ts` and, outside the Supabase serializers, its only other appearance in
 * the tree is `skill-evidence-projection.ts` *overwriting* it with `undefined`. No mirror-reachable
 * path consumes its value, and no context bundle emits it — `summarizeSkillForgeCluster` does not
 * carry it. Dropping it from the read cache is therefore output-equivalent (pinned by the
 * differential bundle tests) while removing an embedding vector per cluster from every hook parse.
 * The durable row is untouched: the outbox replays the cluster a hook actually wrote.
 */
export const MIRROR_PROJECTION_DROPPED_CLUSTER_FIELDS = ["centroidEmbedding"] as const;

function projectMirrorSkillForgeCluster(
  cluster: HubDataset["skillForgeClusters"][number]
): HubDataset["skillForgeClusters"][number] {
  if (cluster.centroidEmbedding === undefined) return cluster;
  const { centroidEmbedding: _droppedEmbedding, ...retained } = cluster;
  return retained;
}

/**
 * The `RetrievalReceipt.metadata` keys the mirror snapshot keeps (gptpro-0916 W-36-13).
 *
 * `retrievalReceipts` is the heaviest collection in the mirror (9.21 MB / 2,000 rows) and the brief
 * proposed omitting it entirely, on the reading that its only consumers are write-time outcome and
 * citation paths. The read trace disproves the omission — three mirror-reachable readers exist:
 *
 *   - `patchContextExposures` (an inherited `InMemoryHubStore` method, so it is reachable on any
 *     mirror store) resolves the receipt by id through `requireRetrievalReceipt` and THROWS when it
 *     is absent, which is what makes exposure outcomes fail closed rather than record without
 *     evidence. Omitting the collection would convert every mirror-path outcome into that throw.
 *   - the hook spine's citation-use call (`recordContextCitationUse`, host-integration) resolves
 *     the receipt and reads `metadata.items[]` for `citationId`/`sourceKind`/`sourceId`.
 *   - the retrieval health axis, reachable through the store's own schedule-run methods, reads
 *     `createdAt`, `cacheStatus`, `truncated` and `metadata.execution`/`retrievalExecution`/
 *     `degraded`/`droppedRelevantCount`; the MCP context-stats read adds `metadata.documentId`/
 *     `documentIds`/`mode`/`sessionId`.
 *
 * So the rows stay, as an ID-KEYED INDEX: every top-level field is preserved (they are scalars and
 * id arrays, and several are load-bearing above), and only the `metadata` blob — the part that
 * carries the retrieval decision record: `consumedTuning`, `receiptCoverage`, `nearDedup`, `goal`,
 * `intent`, `scoreScale`, `admissionSelection`, `relevanceSelection` — is narrowed to the keys with
 * a consumer covered by the nested-object read trace (health, context-stats and citation use,
 * on both full and projected datasets). The earlier top-level-only trace proved collection use,
 * not this whitelist; call-graph inspection supplied that original decision. Nothing is truncated to a byte budget (ruling D2): a retained key keeps its
 * whole value, including `items`, whose per-item shape is left intact.
 *
 * The durable receipt is untouched. The outbox journals the receipt a hook appended, never a row
 * re-read from the cache, so a key absent here cannot reach Supabase.
 */
export const MIRROR_PROJECTION_RETAINED_RECEIPT_METADATA_KEYS = [
  "degraded",
  "documentId",
  "documentIds",
  "droppedRelevantCount",
  "execution",
  "items",
  "mode",
  "retrievalExecution",
  "sessionId"
] as const;

function projectMirrorRetrievalReceipt(
  receipt: HubDataset["retrievalReceipts"][number]
): HubDataset["retrievalReceipts"][number] {
  const metadata = receipt.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return receipt;
  const retained: Record<string, unknown> = {};
  for (const key of MIRROR_PROJECTION_RETAINED_RECEIPT_METADATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(metadata, key)) retained[key] = metadata[key];
  }
  // Nothing to drop: keep the row by identity so an already-minimal receipt costs no copy.
  if (Object.keys(retained).length === Object.keys(metadata).length) return receipt;
  return { ...receipt, metadata: retained };
}

// Warn once per observed foreign -> local transition, but always repair the serving copy.
// A stale consumer must never pin a long-lived process to an unreadable mirror.
const warnedForeignMirrorProjections = new Set<string>();

/**
 * Project `dataset` down to `scope` (drop foreign-project rows — ADR §6.2) and
 * write it atomically (`tmp` + rename, so a concurrent hook read sees either the
 * old or the new snapshot, never a torn one). The per-pid tmp name keeps two
 * concurrent writers (a hook-start seed racing a sync tick) from clobbering one
 * temp file.
 */
export function persistMirrorSnapshot(
  dir: string,
  dataset: HubDataset,
  scope: MirrorScope,
  options: MirrorSnapshotPublishOptions = {}
): MirrorSnapshotHeader {
  mkdirSync(dir, { recursive: true });
  const headerOptions = resolveMirrorSnapshotHeaderOptions(options);
  const header: MirrorSnapshotHeader = {
    schemaVersion: MIRROR_SCHEMA_VERSION,
    projectionVersion: headerOptions.projectionVersion,
    tuningVersion: headerOptions.tuningVersion,
    syncedAt: new Date().toISOString(),
    scope,
    contractHash: headerOptions.contractHash,
    // After syncedAt, so the fixed-size header probe always meets the header's own syncedAt first.
    ...(options.staleFacets && options.staleFacets.length > 0
      ? { staleFacets: options.staleFacets.map(({ facet, since }) => ({ facet, since })) }
      : {})
  };
  // Scope/content projection is independent of the serving file; keep it outside the
  // publication lock so concurrent hook seeds and sync ticks only serialize publication.
  const file: MirrorSnapshotFile = {
    ...header,
    dataset: projectMirrorSnapshotDataset(projectScopedDatasetView(dataset, scope.workspaceId, scope.projectId))
  };
  const publicationLockPath = join(dir, CLOSEOUT_EVIDENCE_FILE);
  let currentVersion: number | undefined;
  const result = withPathLock(publicationLockPath, () => {
    // Re-probe under the lock: another process may have published while we projected.
    const currentGeneration = readMirrorSnapshotGeneration(dir);
    currentVersion = currentGeneration?.projectionVersion;
    const currentParse = options.currentParse;
    const currentSnapshot = currentParse &&
      sameMirrorSnapshotGeneration(loadedMirrorSnapshotGenerations.get(currentParse.dataset), currentGeneration)
      ? currentParse.dataset
      : loadMirrorSnapshot(dir)?.dataset;
    const checkpointSeq = Math.max(1, readSyncState(dir).lastPushedSeq);
    const currentEntries = readMirrorCloseoutEvidenceReplicas(dir).entries;
    const protectedEntries = mergeMirrorCloseoutEvidenceEntries([
      ...currentEntries,
      ...(currentSnapshot ? closeoutEvidenceEntriesFromSnapshot(currentSnapshot, checkpointSeq) : [])
    ]);

    // The visible snapshot may be fresher than this candidate. Checkpoint all of its positives
    // before replacement, then publish the candidate under the same lock used by drain. This
    // prevents a late stale writer from erasing evidence already absorbed by a newer snapshot.
    writeMirrorCloseoutEvidenceReplicas(dir, protectedEntries);
    // Same protection for the observed-closeout session rows (LOAD-REGRESSION-0925 review F5),
    // on the outgoing parse above. Best-effort: a failure removes the sidecar, so readers fail closed.
    guardCloseoutSessionRows(dir, () => protectCloseoutSessionRowsFromStalePublisher(dir, currentSnapshot, file.dataset));
    // The candidate itself must be durable before its coverage can justify pruning sidecars;
    // otherwise a power loss can roll the snapshot rename back after the positives are gone.
    writeDurableAtomicMirrorFile(dir, SNAPSHOT_FILE, JSON.stringify(file), { force: true });

    // Only the candidate now visible on disk may justify pruning. A partial replica write leaves
    // at least one older positive copy, and a later union heals the pair without false negatives.
    const retained = protectedEntries.filter((entry) => !closeoutEvidenceEntryCoveredBySnapshot(entry, file.dataset));
    writeMirrorCloseoutEvidenceReplicas(dir, retained);
    // Review F2: session rows are pruned here, against the durable candidate in memory, never by a
    // per-batch drain re-parse.
    guardCloseoutSessionRows(dir, () =>
      reconcileCloseoutSessionRowsAfterPublication(dir, file.dataset, options.coversOutboxThroughSeq)
    );
    return header;
  });
  if (currentVersion !== undefined && currentVersion !== header.projectionVersion) {
    const warningKey = JSON.stringify([realpathSync(dir), currentVersion, header.projectionVersion]);
    if (!warnedForeignMirrorProjections.has(warningKey)) {
      warnedForeignMirrorProjections.add(warningKey);
      console.warn(`[serai] Mirror projection ${currentVersion} -> ${header.projectionVersion}; restart long-running mirror consumers.`);
    }
  }
  return result;
}

/**
 * Best-effort drop of a workspace's snapshot after a tuning activation. The warm
 * session-start/hook mirror validates scope and header self-consistency, but it
 * cannot see a tuning revision activated on the durable store after the snapshot
 * was written — a warm boot would keep ranking with pre-activation tuning until
 * the next sync tick. Deleting the file fails the warm-mirror validity check, so
 * the next boot takes the durable-store path and reseeds fresh. Tuning overrides
 * are workspace-scoped, so the guard matches on workspaceId alone; a snapshot
 * belonging to a different workspace is left intact.
 */
export function invalidateMirrorSnapshotForTuningChange(dir: string, activatedScope?: MirrorScope): boolean {
  const path = join(dir, SNAPSHOT_FILE);
  try {
    return withPathLock(join(dir, CLOSEOUT_EVIDENCE_FILE), () => {
      if (!existsSync(path)) return false;
      const snapshot = loadMirrorSnapshot(dir);
      if (!snapshot) return false;
      if (activatedScope && snapshot.scope.workspaceId !== activatedScope.workspaceId) return false;

      // A covered snapshot may be the only remaining copy after sidecar pruning. Preserve every
      // positive under the publication lock before removal; any checkpoint failure returns without
      // unlinking, so tuning invalidation cannot reopen a paid closeout.
      const checkpointSeq = Math.max(1, readSyncState(dir).lastPushedSeq);
      const protectedEntries = mergeMirrorCloseoutEvidenceEntries([
        ...readMirrorCloseoutEvidenceReplicas(dir).entries,
        ...closeoutEvidenceEntriesFromSnapshot(snapshot.dataset, checkpointSeq)
      ]);
      writeMirrorCloseoutEvidenceReplicas(dir, protectedEntries);
      unlinkSync(path);
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * Rules are resolved from the same warm session-start mirror as tuning. A durable mode or
 * harness-profile mutation therefore has the same cache-coherence requirement: remove the
 * scope-owned snapshot so the next boot rehydrates instead of serving one stale rules turn.
 */
export function invalidateMirrorSnapshotForRulesChange(dir: string, changedScope?: MirrorScope): boolean {
  return invalidateMirrorSnapshotForTuningChange(dir, changedScope);
}

// --- outbox.jsonl ----------------------------------------------------------

function parseOutboxLine(line: string): OutboxRecord | undefined {
  try {
    const parsed = JSON.parse(line) as OutboxRecord;
    return typeof parsed?.seq === "number" && typeof parsed?.method === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function outboxSegmentsDir(dir: string): string {
  return join(dir, OUTBOX_SEGMENTS_DIR);
}

function outboxSeqPath(dir: string): string {
  return join(dir, OUTBOX_SEQ_FILE);
}

function formatOutboxSegmentName(startSeq: number): string {
  return `${String(startSeq).padStart(20, "0")}.jsonl`;
}

function parseOutboxSegmentName(file: string): number | undefined {
  const match = /^(\d{20})\.jsonl$/.exec(file);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function listOutboxSegments(dir: string): Array<{ startSeq: number; file: string; path: string }> {
  const segmentsDir = outboxSegmentsDir(dir);
  if (!existsSync(segmentsDir)) return [];
  return readdirSync(segmentsDir)
    .map((file) => {
      const startSeq = parseOutboxSegmentName(file);
      return startSeq ? { startSeq, file, path: join(segmentsDir, file) } : undefined;
    })
    .filter((segment): segment is { startSeq: number; file: string; path: string } => Boolean(segment))
    .sort((a, b) => a.startSeq - b.startSeq);
}

function readOutboxSeqState(dir: string): OutboxSeqState | undefined {
  const path = outboxSeqPath(dir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<OutboxSeqState>;
    if (parsed.schemaVersion !== OUTBOX_SEQ_VERSION) return undefined;
    if (!Number.isSafeInteger(parsed.nextSeq) || parsed.nextSeq! < 1) return undefined;
    // Early local v2 writers did not carry committedSeq. Treat those sidecars
    // conservatively as fully committed so upgrading cannot hide pending data.
    const committedSeq = parsed.committedSeq ?? parsed.nextSeq! - 1;
    if (!Number.isSafeInteger(committedSeq) || committedSeq < 0 || committedSeq >= parsed.nextSeq!) return undefined;
    return {
      schemaVersion: OUTBOX_SEQ_VERSION,
      nextSeq: parsed.nextSeq!,
      committedSeq,
      activeSegment: typeof parsed.activeSegment === "string" && parseOutboxSegmentName(parsed.activeSegment)
        ? parsed.activeSegment
        : undefined
    };
  } catch {
    return undefined;
  }
}

/**
 * Publish a mirror sidecar durably. Losing one of these is not cosmetic: `readOutboxSeqState`
 * then parses nothing, returns `undefined`, and {@link recoverOutboxSeqState} re-derives the
 * sequence from the outbox BODY — which {@link compactOutbox} has already drained, so `nextSeq`
 * restarts and a sequence already handed out is issued twice. That is exactly what the sidecar
 * exists to prevent (see the reservation comment in {@link appendOutboxRecord}).
 *
 * `writeDurableAtomicMirrorFile` is the sibling module's writer, which already stages on
 * `<pid>.<uuid>.tmp`, opens `wx`, and flushes before the rename. Four writers in this file and one
 * in mirror-failure-search-outbox.ts had been hand-rolling `writeFileSync` + `renameSync` with none
 * of those three properties; they now share the one that was already correct. `force` because the
 * durability of the CURRENT bytes is the point, not the difference.
 *
 * One exception: the two per-append `outbox.seq.json` writes go through
 * {@link writeOutboxSeqStateForAppend}, which declares why it does not pay for this.
 */
function writeMirrorSidecarAtomically(dir: string, fileName: string, content: string): void {
  writeDurableAtomicMirrorFile(dir, fileName, content, { force: true });
}

function writeOutboxSeqState(dir: string, state: OutboxSeqState): void {
  writeMirrorSidecarAtomically(dir, OUTBOX_SEQ_FILE, JSON.stringify(state));
}

/**
 * Per-append publication of `outbox.seq.json`. Deliberately NOT synced to stable storage: this
 * copy of the sidecar is safe to lose. An absent or unreadable sidecar is re-derived by
 * {@link recoverOutboxSeqState} from max(`sync.state.json` lastPushedSeq, highest seq in the
 * outbox body). Compaction only drains the body through lastPushedSeq, and `sync.state.json` is
 * written through the synced writer, so that maximum is never below a sequence the drain has
 * acknowledged and the next append cannot hand an acknowledged sequence out again.
 *
 * Why not sync it anyway: {@link appendOutboxRecord} runs on every mirrored store write and
 * publishes this file twice (reservation, then commit). Measured on macOS, syncing both took one
 * append from about 0.4 ms to about 17 ms (four sync calls). The compaction-time write stays on
 * the synced {@link writeOutboxSeqState}: it runs once per drain and is the write that outlives
 * the drained body.
 *
 * Still atomic against a process crash, and stricter than the writer it replaces: a unique
 * staging name opened exclusively (a crashed writer's leftover is never reopened or truncated),
 * owner-only mode, and the staging file is removed on every failure path.
 */
function writeOutboxSeqStateForAppend(dir: string, state: OutboxSeqState): void {
  mkdirSync(dir, { recursive: true });
  const path = outboxSeqPath(dir);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(state));
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        // The sidecar was not replaced; leftover cleanup is best-effort.
      }
    }
  }
}

function highestOutboxSeqInFile(path: string): number {
  if (!existsSync(path)) return 0;
  let highest = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    const record = parseOutboxLine(line);
    if (record && record.seq > highest) highest = record.seq;
  }
  return highest;
}

function recoverOutboxSeqState(dir: string): OutboxSeqState {
  const legacyPath = join(dir, OUTBOX_FILE);
  let highest = Math.max(readSyncState(dir).lastPushedSeq, highestOutboxSeqInFile(legacyPath));
  const segments = listOutboxSegments(dir);
  for (const segment of segments) {
    highest = Math.max(highest, highestOutboxSeqInFile(segment.path));
  }
  const latestSegment = segments.at(-1);
  return {
    schemaVersion: OUTBOX_SEQ_VERSION,
    nextSeq: highest + 1,
    committedSeq: highest,
    activeSegment: latestSegment?.file
  };
}

function positiveByteLimit(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw?.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function outboxMaxBytes(): number {
  return positiveByteLimit(process.env.SERAI_OUTBOX_MAX_BYTES, DEFAULT_OUTBOX_MAX_BYTES);
}

/**
 * The durable outbox total byte cap in effect (env `SERAI_OUTBOX_MAX_BYTES` or the 64MiB
 * default). Surfaced so status/doctor can raise a hard "crit" as the queue nears the cap —
 * before new appends start spilling to the DLQ (the Jul 14 mechanism).
 */
export function outboxCapBytes(): number {
  return outboxMaxBytes();
}

function dlqMaxBytes(): number {
  return positiveByteLimit(process.env.SERAI_DLQ_MAX_BYTES, DEFAULT_DLQ_MAX_BYTES);
}

const cachedOutboxAppendFds = new Map<string, number>();

function closeCachedOutboxAppendFd(path: string): void {
  const fd = cachedOutboxAppendFds.get(path);
  if (fd === undefined) return;
  cachedOutboxAppendFds.delete(path);
  try {
    closeSync(fd);
  } catch {
    // Best effort; the next append will reopen a fresh descriptor.
  }
}

function closeCachedOutboxAppendFdsInDir(dir: string): void {
  const segmentsDir = outboxSegmentsDir(dir);
  for (const path of [...cachedOutboxAppendFds.keys()]) {
    if (dirname(path) === segmentsDir) closeCachedOutboxAppendFd(path);
  }
}

function cachedOutboxAppendFdMatchesPath(path: string, fd: number): boolean {
  try {
    const descriptor = fstatSync(fd);
    const current = statSync(path);
    return descriptor.dev === current.dev && descriptor.ino === current.ino;
  } catch {
    return false;
  }
}

function appendOutboxLine(path: string, line: string): number {
  const prefix = outboxNeedsLeadingNewline(path) ? "\n" : "";
  let fd = cachedOutboxAppendFds.get(path);
  // Maintenance can atomically replace an active segment after another process
  // opened it. The append lock prevents overlap, but a cached descriptor still
  // points at the unlinked old inode after the replacement. Revalidate the inode
  // on every append so the first post-maintenance write reopens the visible path.
  if (fd !== undefined && !cachedOutboxAppendFdMatchesPath(path, fd)) {
    closeCachedOutboxAppendFd(path);
    fd = undefined;
  }
  if (fd === undefined) {
    fd = openSync(path, "a");
    cachedOutboxAppendFds.set(path, fd);
  }
  appendFileSync(fd, `${prefix}${line}\n`, "utf8");
  return prefix.length + Buffer.byteLength(line) + 1;
}

function prepareOutboxAppendTarget(dir: string, state: OutboxSeqState, payloadBytes: number): { path: string; file: string; state: OutboxSeqState } {
  const segmentsDir = outboxSegmentsDir(dir);
  mkdirSync(segmentsDir, { recursive: true });
  let file = state.activeSegment;
  let path = file ? join(segmentsDir, file) : undefined;
  if (!file || !path || !existsSync(path)) {
    file = formatOutboxSegmentName(state.nextSeq);
    path = join(segmentsDir, file);
  } else {
    const size = outboxFileSize(path);
    if (size > 0 && (size + payloadBytes > OUTBOX_SEGMENT_MAX_BYTES || size + payloadBytes > outboxMaxBytes())) {
      closeCachedOutboxAppendFd(path);
      file = formatOutboxSegmentName(state.nextSeq);
      path = join(segmentsDir, file);
    }
  }
  return {
    path,
    file,
    state: { ...state, activeSegment: file }
  };
}

const warnedOutboxCapDirs = new Set<string>();

function spillClosedOutboxSegmentsForCap(dir: string, activeSegment: string): void {
  const maxBytes = outboxMaxBytes();
  let segments = listOutboxSegments(dir);
  let totalBytes = segments.reduce((sum, segment) => sum + outboxFileSize(segment.path), 0);
  if (totalBytes <= maxBytes) return;
  // A closed segment still holds every record the drain has acknowledged since the last
  // compaction (a drain advances the mark batch by batch and compacts once, at its end, and a
  // body that could not be replaced stays whole). Those records already left the queue: they were
  // pushed, or dead-lettered under their own kind. Spilling them as "capacity" would hand the
  // re-drive, which replays capacity letters whatever their sequence, a second delivery under a
  // fresh operation id. They are dropped with the segment, exactly as compaction drops them. The
  // mark only ever advances, so one read (inside the outbox lock the caller holds) can only
  // under-count what was acknowledged; an unreadable state reads as 0 and spills everything.
  const ackedThroughSeq = readSyncState(dir).lastPushedSeq;
  while (totalBytes > maxBytes) {
    const oldest = segments.find((segment) => segment.file !== activeSegment);
    if (!oldest) return;
    const oldestBytes = outboxFileSize(oldest.path);
    const records = readFileSync(oldest.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(parseOutboxLine)
      .filter((record): record is OutboxRecord => record !== undefined && record.seq > ackedThroughSeq);
    for (const record of records) {
      // Spilled ONLY because the queue is full — never a real push failure. Mark
      // it "capacity" (retryable/redrivable), NOT "permanent": a full queue is a
      // transient backpressure condition, and the Jul 14 outage proved that
      // labeling this "permanent" turns a recoverable backlog into silent loss.
      appendOutboxDeadLetter(dir, record, "capacity", "Outbox total cap exceeded", "outbox-cap");
    }
    closeCachedOutboxAppendFd(oldest.path);
    unlinkSync(oldest.path);
    totalBytes -= oldestBytes;
    segments = segments.filter((segment) => segment.file !== oldest.file);
    if (!warnedOutboxCapDirs.has(dir)) {
      warnedOutboxCapDirs.add(dir);
      process.stderr.write(`[serai] mirror outbox cap reached in ${dir}; oldest closed segments moved to the DLQ\n`);
    }
  }
}

function outboxReplayKey(record: OutboxRecord): string {
  return record.operationId ?? record.key;
}

export function appendOutboxRecord(dir: string, method: OutboxWriteMethod, args: unknown[]): OutboxRecord {
  const lockPath = join(dir, OUTBOX_FILE);
  return withPathLock(lockPath, () => {
    mkdirSync(dir, { recursive: true });
    const state = readOutboxSeqState(dir) ?? recoverOutboxSeqState(dir);
    const seq = state.nextSeq;
    const operationId = randomUUID();
    const record: OutboxRecord = {
      schemaVersion: OUTBOX_RECORD_VERSION,
      seq,
      operationId,
      key: operationId,
      method,
      args,
      createdAt: new Date().toISOString()
    };
    const line = JSON.stringify(record);
    const payloadBytes = Buffer.byteLength(line) + 1;
    const target = prepareOutboxAppendTarget(dir, state, payloadBytes);
    // Reserve the sequence before writing the body. If the process exits after
    // the body append, the sidecar is already ahead and the next writer cannot
    // reuse this sequence. If the append itself fails, a harmless gap remains.
    writeOutboxSeqStateForAppend(dir, {
      schemaVersion: OUTBOX_SEQ_VERSION,
      nextSeq: seq + 1,
      committedSeq: state.committedSeq,
      activeSegment: target.state.activeSegment
    });
    appendOutboxLine(target.path, line);
    writeOutboxSeqStateForAppend(dir, {
      schemaVersion: OUTBOX_SEQ_VERSION,
      nextSeq: seq + 1,
      committedSeq: Math.max(state.committedSeq, seq),
      activeSegment: target.state.activeSegment
    });
    // Spill only after the new body and committed watermark are durable. If an
    // append fails, the prior replayable prefix must stay in place rather than
    // being moved to the DLQ with no later seq available to advance the HWM.
    spillClosedOutboxSegmentsForCap(dir, target.file);
    return record;
  });
}

/**
 * Run asynchronous maintenance while holding the exact advisory lock used by
 * {@link appendOutboxRecord}. Local cached append descriptors are closed before
 * and after the mutation; appenders in other processes revalidate their inode on
 * their next locked write. A busy writer fails closed so maintenance never races
 * an append or silently skips the requested operation.
 */
export async function withOutboxMutationLock<T>(dir: string, operation: () => Promise<T>): Promise<T> {
  const lockTarget = join(dir, OUTBOX_FILE);
  const outcome = await tryWithPathLockAsync(lockTarget, async () => {
    closeCachedOutboxAppendFdsInDir(dir);
    try {
      return { value: await operation() };
    } finally {
      closeCachedOutboxAppendFdsInDir(dir);
    }
  });
  if (!outcome) {
    throw new Error(`Mirror outbox is busy; retry after the active append completes: ${lockTarget}`);
  }
  return outcome.value;
}

export interface ReadOutboxRecordsOptions {
  /** Soft record limit; all records sharing the boundary seq are returned together. */
  limit?: number;
}

interface OutboxReadScan {
  records: OutboxRecord[];
  invalidLineCount: number;
  firstInvalid?: { file: string; line: number };
}

function scanOutboxRecords(dir: string, afterSeq: number, options: ReadOutboxRecordsOptions): OutboxReadScan {
  const records: OutboxRecord[] = [];
  let invalidLineCount = 0;
  let firstInvalid: OutboxReadScan["firstInvalid"];
  const limit = options.limit === undefined ? undefined : Math.max(0, Math.floor(options.limit));
  if (limit === 0) return { records, invalidLineCount };
  let boundarySeq: number | undefined;
  const readPath = (path: string) => {
    if (!existsSync(path)) return;
    const lines = readFileSync(path, "utf8").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (!line) continue;
      const record = parseOutboxLine(line);
      if (!record) {
        invalidLineCount += 1;
        firstInvalid ??= { file: basename(path), line: index + 1 };
        continue;
      }
      if (record.seq <= afterSeq) continue;
      if (boundarySeq !== undefined && record.seq > boundarySeq) break;
      records.push(record);
      if (limit !== undefined && records.length === limit) boundarySeq = record.seq;
    }
  };
  readPath(join(dir, OUTBOX_FILE));
  const segments = listOutboxSegments(dir);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const nextSegment = segments[index + 1];
    if (boundarySeq !== undefined && segment.startSeq > boundarySeq) break;
    // Segment filenames encode the first seq and seqs are monotonic. If the
    // next segment starts at or below the first pending seq, this entire segment
    // is already drained and need not be opened. The final segment is always read.
    if (nextSegment && nextSegment.startSeq <= afterSeq + 1) continue;
    readPath(segment.path);
  }
  records.sort((a, b) => a.seq - b.seq);
  return { records, invalidLineCount, ...(firstInvalid ? { firstInvalid } : {}) };
}

export function readOutboxRecords(dir: string, afterSeq = 0, options: ReadOutboxRecordsOptions = {}): OutboxRecord[] {
  return scanOutboxRecords(dir, afterSeq, options).records;
}

function parseDeadLetterLine(line: string): OutboxDeadLetterRecord | undefined {
  try {
    const parsed = JSON.parse(line) as OutboxDeadLetterRecord;
    return typeof parsed?.seq === "number" && typeof parsed?.method === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function appendOutboxDeadLetter(
  dir: string,
  record: OutboxRecord,
  errorKind: OutboxDeadLetterRecord["errorKind"],
  error: unknown,
  spilled?: OutboxDeadLetterRecord["spilled"]
): OutboxDeadLetterRecord {
  const path = join(dir, OUTBOX_DLQ_FILE);
  mkdirSync(dir, { recursive: true });
  const letter: OutboxDeadLetterRecord = {
    schemaVersion: OUTBOX_RECORD_VERSION,
    failedAt: new Date().toISOString(),
    seq: record.seq,
    operationId: record.operationId,
    key: outboxReplayKey(record),
    method: record.method,
    errorKind,
    error: error instanceof Error ? error.message : String(error),
    ...(spilled ? { spilled } : {}),
    record
  };
  const line = `${JSON.stringify(letter)}\n`;
  const currentBytes = outboxFileSize(path);
  const lineBytes = Buffer.byteLength(line);
  const maxBytes = dlqMaxBytes();
  const highWaterBytes = maxBytes * DLQ_HIGH_WATER_FRACTION;
  if (currentBytes < highWaterBytes && currentBytes + lineBytes >= highWaterBytes) {
    process.stderr.write(
      `[serai] mirror DLQ at or above 80% in ${dir} bytes=${currentBytes + lineBytes} cap=${maxBytes}; drain or archive before retention loss\n`
    );
  }
  if (currentBytes > 0 && currentBytes + lineBytes > maxBytes) {
    const rotated = `${path}.1`;
    if (existsSync(rotated)) {
      const previous = readOutboxDlqLossReceipt(dir);
      let droppedCount = 0;
      let first: number | undefined;
      let last: number | undefined;
      forEachOutboxDeadLetterInFile(rotated, (candidate) => {
        droppedCount += 1;
        first = first === undefined ? candidate.seq : Math.min(first, candidate.seq);
        last = last === undefined ? candidate.seq : Math.max(last, candidate.seq);
      });
      const priorRange = previous?.droppedSeqRange;
      const receipt: OutboxDlqLossReceipt = {
        schemaVersion: 1,
        droppedGenerations: (previous?.droppedGenerations ?? 0) + 1,
        droppedCount: (previous?.droppedCount ?? 0) + droppedCount,
        ...((first !== undefined || priorRange)
          ? {
              droppedSeqRange: {
                first: Math.min(first ?? priorRange!.first, priorRange?.first ?? first!),
                last: Math.max(last ?? priorRange!.last, priorRange?.last ?? last!)
              }
            }
          : {}),
        at: new Date().toISOString()
      };
      writeOutboxDlqLossReceipt(dir, receipt);
      process.stderr.write(
        `[serai] mirror DLQ retention dropped generation count=${droppedCount}` +
        `${first !== undefined ? ` seq=${first}-${last}` : " seq=unknown"} cumulative_generations=${receipt.droppedGenerations}\n`
      );
      unlinkSync(rotated);
    }
    renameSync(path, rotated);
  }
  appendFileSync(path, line);
  return letter;
}

/** Read size for {@link forEachJsonlLine}; memory stays at one chunk plus the longest line. */
export const DEAD_LETTER_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Visit every non-empty line of a JSONL file, streaming it in fixed chunks. The whole file is never
 * held as one string: the live dead-letter pair is ~46 MB (~201 MB across every DLQ file), and each
 * drain used to readFileSync + split + JSON.parse all of it just to count it (syncbloat-0923).
 * Lines split on the 0x0A byte, which never occurs inside a multi-byte UTF-8 sequence, and each line
 * is decoded on its own. The result matches `readFileSync(path, "utf8").split("\n")` without the
 * empty entries. A missing file visits nothing.
 */
export function forEachJsonlLine(
  path: string,
  visit: (line: string) => void,
  chunkBytes: number = DEAD_LETTER_READ_CHUNK_BYTES
): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.floor(chunkBytes)));
    let pending: Buffer[] = [];
    const emit = (tail: Buffer): void => {
      const bytes = pending.length > 0 ? Buffer.concat([...pending, tail]) : tail;
      pending = [];
      if (bytes.length > 0) visit(bytes.toString("utf8"));
    };
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      const view = chunk.subarray(0, read);
      let start = 0;
      for (let newline = view.indexOf(0x0a, start); newline >= 0; newline = view.indexOf(0x0a, start)) {
        emit(view.subarray(start, newline));
        start = newline + 1;
      }
      // The chunk buffer is reused by the next read, so a partial line must be copied out.
      if (start < read) pending.push(Buffer.from(view.subarray(start)));
    }
    if (pending.length > 0) emit(Buffer.alloc(0));
  } finally {
    closeSync(fd);
  }
}

function forEachOutboxDeadLetterInFile(path: string, visit: (letter: OutboxDeadLetterRecord) => void): void {
  forEachJsonlLine(path, (line) => {
    const letter = parseDeadLetterLine(line);
    if (letter) visit(letter);
  });
}

function outboxDeadLetterPaths(dir: string): [rotated: string, live: string] {
  const path = join(dir, OUTBOX_DLQ_FILE);
  return [`${path}.1`, path];
}

/** Stream every well-formed dead letter, rotated generation first, holding one letter at a time. */
function forEachOutboxDeadLetter(dir: string, visit: (letter: OutboxDeadLetterRecord) => void): void {
  for (const path of outboxDeadLetterPaths(dir)) forEachOutboxDeadLetterInFile(path, visit);
}

function readOutboxDeadLetterFile(path: string): OutboxDeadLetterRecord[] {
  const records: OutboxDeadLetterRecord[] = [];
  forEachOutboxDeadLetterInFile(path, (letter) => records.push(letter));
  return records;
}

export function readOutboxDlqLossReceipt(dir: string): OutboxDlqLossReceipt | undefined {
  const path = join(dir, OUTBOX_DLQ_META_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<OutboxDlqLossReceipt>;
    if (
      parsed.schemaVersion !== 1 ||
      !Number.isSafeInteger(parsed.droppedGenerations) ||
      Number(parsed.droppedGenerations) < 0 ||
      !Number.isSafeInteger(parsed.droppedCount) ||
      Number(parsed.droppedCount) < 0 ||
      typeof parsed.at !== "string"
    ) return undefined;
    const range = parsed.droppedSeqRange;
    if (range && (
      !Number.isSafeInteger(range.first) ||
      !Number.isSafeInteger(range.last) ||
      range.first! < 1 ||
      range.last! < range.first!
    )) return undefined;
    return {
      schemaVersion: 1,
      droppedGenerations: parsed.droppedGenerations!,
      droppedCount: parsed.droppedCount!,
      ...(range ? { droppedSeqRange: { first: range.first!, last: range.last! } } : {}),
      at: parsed.at,
      ...(typeof parsed.acknowledgedAt === "string" && Number.isFinite(Date.parse(parsed.acknowledgedAt))
        ? { acknowledgedAt: parsed.acknowledgedAt }
        : {})
    };
  } catch {
    return undefined;
  }
}

/**
 * Settle the operator alarm for the latest cumulative loss receipt without deleting or
 * rewriting the recorded generation/count/range evidence. A later drop writes a fresh receipt
 * without acknowledgedAt, so new loss always re-enters the warning path.
 */
export function acknowledgeOutboxDlqLoss(
  dir: string,
  acknowledgedAt = new Date().toISOString()
): OutboxDlqLossReceipt | undefined {
  const receipt = readOutboxDlqLossReceipt(dir);
  if (!receipt) return undefined;
  if (!Number.isFinite(Date.parse(acknowledgedAt))) {
    throw new Error(`Invalid DLQ loss acknowledgement clock: ${acknowledgedAt}`);
  }
  const acknowledged = { ...receipt, acknowledgedAt };
  writeOutboxDlqLossReceipt(dir, acknowledged);
  return acknowledged;
}

function writeOutboxDlqLossReceipt(dir: string, receipt: OutboxDlqLossReceipt): void {
  mkdirSync(dir, { recursive: true });
  writeMirrorSidecarAtomically(dir, OUTBOX_DLQ_META_FILE, JSON.stringify(receipt));
}

export function readOutboxDeadLetters(dir: string): OutboxDeadLetterRecord[] {
  return outboxDeadLetterPaths(dir).flatMap(readOutboxDeadLetterFile);
}

/** Identity of both DLQ generations on disk; any append, rotation or rewrite changes it. */
function outboxDeadLetterFilesIdentity(dir: string): string {
  return outboxDeadLetterPaths(dir).map((path) => {
    try {
      const stats = statSync(path, { bigint: true });
      return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
    } catch {
      return "absent";
    }
  }).join("|");
}

const OUTBOX_DEAD_LETTER_COUNT_MEMO_LIMIT = 64;
const outboxDeadLetterCountMemo = new Map<string, { identity: string; count: number }>();

/**
 * Dead letters that require operator attention. The current record shape carries no durable
 * equivalence proof, so even legacy `already-applied` rows are counted conservatively. A future
 * verified outcome needs explicit evidence in the record before it can safely leave this count.
 *
 * Every drain counts twice (before and after). The count streams the files with bounded memory, and
 * it is memoized on the files' identity, so an unchanged DLQ is not read again at all.
 */
export function countOutboxDeadLetters(dir: string): number {
  const identity = outboxDeadLetterFilesIdentity(dir);
  const memo = outboxDeadLetterCountMemo.get(dir);
  if (memo?.identity === identity) return memo.count;
  let count = 0;
  forEachOutboxDeadLetter(dir, () => {
    count += 1;
  });
  // Re-check after the read: a write that landed mid-count must not be memoized as this count.
  if (outboxDeadLetterFilesIdentity(dir) === identity) {
    if (!outboxDeadLetterCountMemo.has(dir) && outboxDeadLetterCountMemo.size >= OUTBOX_DEAD_LETTER_COUNT_MEMO_LIMIT) {
      outboxDeadLetterCountMemo.clear();
    }
    outboxDeadLetterCountMemo.set(dir, { identity, count });
  }
  return count;
}

function countAlarmingDeadLetters(dir: string): number {
  return countOutboxDeadLetters(dir);
}

export function readOutboxDlqStats(dir: string): OutboxDlqStats {
  const candidates = outboxDeadLetterPaths(dir).filter(existsSync);
  const loss = readOutboxDlqLossReceipt(dir);
  const byErrorKind: Record<string, number> = {};
  let count = 0;
  for (const candidate of candidates) {
    forEachOutboxDeadLetterInFile(candidate, (letter) => {
      count += 1;
      byErrorKind[letter.errorKind] = (byErrorKind[letter.errorKind] ?? 0) + 1;
    });
  }
  return {
    count,
    bytes: candidates.reduce((total, candidate) => total + outboxFileSize(candidate), 0),
    generations: candidates.length,
    byErrorKind,
    ...(loss ? { loss } : {})
  };
}


function normalizeOutboxRetryEntry(value: unknown): OutboxRetryEntry | undefined {
  if (!isRecord(value)) return undefined;
  const seq = value.seq;
  const key = value.key;
  const method = value.method;
  const classification = value.classification;
  const attempts = value.attempts;
  const lastError = value.lastError;
  const lastAttemptAt = value.lastAttemptAt;
  if (!Number.isSafeInteger(seq) || typeof key !== "string" || !key) return undefined;
  if (typeof method !== "string" || !method) return undefined;
  if (classification !== "replay-retryable" && classification !== "flush") return undefined;
  if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 1) return undefined;
  if (typeof lastError !== "string" || typeof lastAttemptAt !== "string") return undefined;
  return {
    seq: seq as number,
    key,
    method,
    classification: classification as OutboxRetryClassification,
    attempts,
    lastError,
    lastAttemptAt,
    operationId: typeof value.operationId === "string" ? value.operationId : undefined
  };
}

function readNormalizedOutboxRetryEntries(dir: string): OutboxRetryEntry[] {
  const path = join(dir, OUTBOX_RETRY_FILE);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<OutboxRetryState> | null;
    if (!parsed || parsed.schemaVersion !== OUTBOX_RETRY_STATE_VERSION || !Array.isArray(parsed.entries)) {
      return [];
    }
    return parsed.entries
      .map(normalizeOutboxRetryEntry)
      .filter((entry): entry is OutboxRetryEntry => Boolean(entry))
      .sort((a, b) => a.seq - b.seq || a.key.localeCompare(b.key));
  } catch {
    return [];
  }
}

function dedupeOutboxRetryEntries(entries: readonly OutboxRetryEntry[]): OutboxRetryEntry[] {
  const bySeq = new Map<number, OutboxRetryEntry>();
  for (const candidate of entries) {
    const existing = bySeq.get(candidate.seq);
    if (!existing) {
      bySeq.set(candidate.seq, candidate);
      continue;
    }
    const latest = candidate.lastAttemptAt > existing.lastAttemptAt ? candidate : existing;
    bySeq.set(candidate.seq, {
      ...latest,
      attempts: Math.max(existing.attempts, candidate.attempts)
    });
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq || a.key.localeCompare(b.key));
}

export function readOutboxRetryState(dir: string): OutboxRetryState {
  return {
    schemaVersion: OUTBOX_RETRY_STATE_VERSION,
    entries: dedupeOutboxRetryEntries(readNormalizedOutboxRetryEntries(dir))
  };
}

function writeOutboxRetryState(dir: string, state: OutboxRetryState): void {
  mkdirSync(dir, { recursive: true });
  writeMirrorSidecarAtomically(dir, OUTBOX_RETRY_FILE, JSON.stringify({
    schemaVersion: OUTBOX_RETRY_STATE_VERSION,
    entries: dedupeOutboxRetryEntries(state.entries).slice(-MAX_OUTBOX_RETRY_ENTRIES)
  }));
}

function recordOutboxRetryFailure(
  dir: string,
  input: {
    seq: number;
    operationId?: string;
    key: string;
    method: string;
    classification: OutboxRetryClassification;
    error: string;
    at: string;
  }
): OutboxRetryEntry & { dispatched?: false } {
  const current = readOutboxRetryState(dir);
  const existing = current.entries.find((entry) => entry.seq === input.seq);
  const preDispatch = isSupabasePreDispatchError({ message: input.error });
  const entry: OutboxRetryEntry = {
    seq: input.seq,
    operationId: input.operationId,
    key: input.key,
    method: input.method,
    classification: input.classification,
    attempts: (existing?.attempts ?? 0) + (preDispatch ? 0 : 1),
    lastError: input.error,
    lastAttemptAt: input.at
  };
  // Local contention is not a failed delivery. Preserve the persisted ledger exactly.
  if (preDispatch) return { ...entry, dispatched: false };
  const entries = [
    ...current.entries.filter((candidate) => candidate.seq !== input.seq),
    entry
  ].sort((a, b) => a.seq - b.seq || a.key.localeCompare(b.key));
  writeOutboxRetryState(dir, { schemaVersion: OUTBOX_RETRY_STATE_VERSION, entries });
  return entry;
}

function reconcileOutboxRetryState(dir: string, throughSeq: number): void {
  const rawEntries = readNormalizedOutboxRetryEntries(dir);
  if (rawEntries.length === 0) return;
  const quarantinedSeqs = new Set<number>();
  forEachOutboxDeadLetter(dir, (letter) => quarantinedSeqs.add(letter.seq));
  const entries = dedupeOutboxRetryEntries(rawEntries).filter(
    (entry) => entry.seq > throughSeq && !quarantinedSeqs.has(entry.seq)
  );
  const changed = rawEntries.length !== entries.length
    || rawEntries.some((entry, index) => JSON.stringify(entry) !== JSON.stringify(entries[index]));
  if (changed) writeOutboxRetryState(dir, { schemaVersion: OUTBOX_RETRY_STATE_VERSION, entries });
}

function clearOutboxRetryEntriesThrough(dir: string, throughSeq: number): void {
  const current = readOutboxRetryState(dir);
  const entries = current.entries.filter((entry) => entry.seq > throughSeq);
  if (entries.length !== current.entries.length) {
    writeOutboxRetryState(dir, { schemaVersion: OUTBOX_RETRY_STATE_VERSION, entries });
  }
}

// `writeDurableAtomicMirrorFile` stages `<target>.<pid>.<uuid>.tmp` beside the target.
const OUTBOX_STAGING_SUFFIX = String.raw`\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp`;
const OUTBOX_BODY_STAGING_NAME = new RegExp(String.raw`^outbox\.jsonl${OUTBOX_STAGING_SUFFIX}$`);
const OUTBOX_SEGMENT_STAGING_NAME = new RegExp(String.raw`^\d{20}\.jsonl${OUTBOX_STAGING_SUFFIX}$`);

/**
 * Remove staging files a crashed compaction left beside the outbox body or a segment. Called with
 * the outbox lock held, and a body's staging file is only ever live inside that lock, so any match
 * is dead. Only exact staging names that are regular files are removed: never the body, a segment,
 * the lockfile, another sidecar's staging file, or a symlink. Best effort throughout.
 */
function sweepStaleOutboxStagingFiles(dir: string): void {
  const sweep = (directory: string, pattern: RegExp): void => {
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const path = join(directory, name);
      try {
        if (lstatSync(path).isFile()) unlinkSync(path);
      } catch {
        // A leftover staging file is inert; sweeping must never fail a compaction.
      }
    }
  };
  sweep(dir, OUTBOX_BODY_STAGING_NAME);
  sweep(outboxSegmentsDir(dir), OUTBOX_SEGMENT_STAGING_NAME);
}

// Drop drained lines so the outbox stays small; keep anything appended after the
// high-water mark (a hook may have appended concurrently while the tick drained).
//
// A surviving body is published by rename, never rewritten in place. Readers memoize a pending
// scan on each outbox file's stat identity ({@link pendingOutboxStateKey}), and that is only sound
// while a file is append-only under its inode: an in-place shrink followed by an append of the same
// length inside one inode-timestamp tick would restore the whole identity over different records.
// A rename always yields a new inode, and {@link appendOutboxLine} already revalidates its cached
// descriptor against the visible path on every append. The surviving records are journaled writes
// that have not been pushed yet, so the replacement is flushed before it takes the name.
//
// Compaction only reclaims space: every reader skips records at or below `lastPushedSeq`, so a body
// that could not be replaced is left exactly as it was and the next pass tries again. A failed
// publish (a rename refused while another process holds the file open, a full disk under the
// staged copy) therefore never throws into the drain; it is counted and returned instead.
function compactOutbox(dir: string, throughSeq: number): { uncompactedBodies: number } {
  const lockPath = join(dir, OUTBOX_FILE);
  return withPathLock(lockPath, () => {
    let uncompactedBodies = 0;
    const publish = (bodyDir: string, file: string, content: string): void => {
      try {
        // The writer removes its own staging file on every failure path.
        writeDurableAtomicMirrorFile(bodyDir, file, content, { force: true });
      } catch {
        uncompactedBodies += 1;
      }
    };
    sweepStaleOutboxStagingFiles(dir);
    const legacyPath = join(dir, OUTBOX_FILE);
    if (existsSync(legacyPath)) {
      const current = readFileSync(legacyPath, "utf8");
      const remaining: string[] = [];
      for (const line of current.split("\n")) {
        if (!line) continue;
        const record = parseOutboxLine(line);
        if (!record || record.seq > throughSeq) remaining.push(line);
      }
      const next = remaining.length ? `${remaining.join("\n")}\n` : "";
      if (next !== current) publish(dir, OUTBOX_FILE, next);
    }

    const segments = listOutboxSegments(dir);
    for (const segment of segments) {
      if (segment.startSeq > throughSeq) continue;
      const lines = readFileSync(segment.path, "utf8").split("\n").filter(Boolean);
      const remaining: string[] = [];
      let highest = 0;
      for (const line of lines) {
        const record = parseOutboxLine(line);
        if (record && record.seq > highest) highest = record.seq;
        if (!record || record.seq > throughSeq) remaining.push(line);
      }
      if (highest > 0 && remaining.length === 0) {
        closeCachedOutboxAppendFd(segment.path);
        unlinkSync(segment.path);
      } else if (remaining.length !== lines.length) {
        closeCachedOutboxAppendFd(segment.path);
        publish(dirname(segment.path), segment.file, `${remaining.join("\n")}\n`);
      }
    }

    const state = readOutboxSeqState(dir);
    if (!state) return { uncompactedBodies };
    const activeSegmentExists = state.activeSegment
      ? existsSync(join(outboxSegmentsDir(dir), state.activeSegment))
      : false;
    writeOutboxSeqState(dir, {
      schemaVersion: OUTBOX_SEQ_VERSION,
      nextSeq: Math.max(state.nextSeq, throughSeq + 1),
      committedSeq: Math.max(state.committedSeq, throughSeq),
      activeSegment: activeSegmentExists ? state.activeSegment : undefined
    });
    return { uncompactedBodies };
  });
}

/**
 * Compact after a drain has written `state`, and record on that drain's diagnostics how many
 * bodies could not be replaced. The second write happens only when something was skipped.
 */
function compactOutboxAfterDrain(dir: string, state: MirrorSyncState): void {
  const { uncompactedBodies } = compactOutbox(dir, state.lastPushedSeq);
  if (uncompactedBodies > 0 && state.outboxDrain) {
    writeSyncState(dir, { ...state, outboxDrain: { ...state.outboxDrain, uncompactedBodies } });
  }
}

function normalizeOutboxDrainDiagnostics(value: unknown): OutboxDrainDiagnostics | undefined {
  if (!isRecord(value)) return undefined;
  const classification = value.classification;
  if (
    classification !== "empty" &&
    classification !== "success" &&
    classification !== "falling-behind" &&
    classification !== "completed-with-errors" &&
    classification !== "replay-deferred" &&
    classification !== "flush-deferred" && classification !== "budget-deferred"
  ) {
    return undefined;
  }
  const attemptedAt = typeof value.attemptedAt === "string" ? value.attemptedAt : undefined;
  const ackedSeq = value.ackedSeq;
  const pushed = value.pushed;
  const skipped = value.skipped;
  const pendingBefore = value.pendingBefore;
  const dlqBefore = value.dlqBefore;
  if (
    !attemptedAt ||
    !Number.isSafeInteger(ackedSeq) ||
    !Number.isSafeInteger(pushed) ||
    !Number.isSafeInteger(skipped) ||
    !Number.isSafeInteger(pendingBefore) ||
    !Number.isSafeInteger(dlqBefore)
  ) {
    return undefined;
  }
  const errors = Array.isArray(value.errors)
    ? value.errors
        .filter(isRecord)
        .flatMap((error) =>
          Number.isSafeInteger(error.seq) && typeof error.method === "string" && typeof error.error === "string"
            ? [{ seq: error.seq as number, method: error.method, error: error.error }]
            : []
        )
    : [];
  const blocked = isRecord(value.firstBlocked) ? value.firstBlocked : undefined;
  const blockedClassification = blocked?.classification;
  const blockedAttempts = typeof blocked?.attempts === "number" && Number.isSafeInteger(blocked.attempts)
    ? blocked.attempts
    : undefined;
  const firstBlocked = blocked &&
    Number.isSafeInteger(blocked.seq) &&
    typeof blocked.method === "string" &&
    typeof blocked.error === "string" &&
    (blockedClassification === "replay-retryable" || blockedClassification === "flush")
      ? {
          seq: blocked.seq as number,
          method: blocked.method,
          error: blocked.error,
          classification: blockedClassification as OutboxRetryClassification,
          ...(blockedAttempts !== undefined ? { attempts: blockedAttempts } : {})
        }
      : undefined;
  const skippedByReason = isRecord(value.skippedByReason)
    ? {
        ...(Number.isSafeInteger(value.skippedByReason["unsupported-subagent-live-kind"])
          && (value.skippedByReason["unsupported-subagent-live-kind"] as number) > 0
          ? {
              "unsupported-subagent-live-kind":
                value.skippedByReason["unsupported-subagent-live-kind"] as number
            }
          : {})
      }
    : undefined;
  const pendingBeforeEstimateKind = value.pendingBeforeEstimateKind === "exact" || value.pendingBeforeEstimateKind === "saturated"
    ? value.pendingBeforeEstimateKind
    : undefined;
  const pendingAfterEstimateKind = value.pendingAfterEstimateKind === "exact" || value.pendingAfterEstimateKind === "saturated"
    ? value.pendingAfterEstimateKind
    : undefined;
  return {
    attemptedAt,
    classification: classification as OutboxDrainClassification,
    ackedSeq: ackedSeq as number,
    pushed: pushed as number,
    skipped: skipped as number,
    ...(skippedByReason && Object.keys(skippedByReason).length > 0 ? { skippedByReason } : {}),
    pendingBefore: pendingBefore as number,
    ...(pendingBeforeEstimateKind ? { pendingBeforeEstimateKind } : {}),
    dlqBefore: dlqBefore as number,
    errors,
    completedAt: typeof value.completedAt === "string" ? value.completedAt : undefined,
    pendingAfter: Number.isSafeInteger(value.pendingAfter) ? value.pendingAfter as number : undefined,
    ...(pendingAfterEstimateKind ? { pendingAfterEstimateKind } : {}),
    dlqAfter: Number.isSafeInteger(value.dlqAfter) ? value.dlqAfter as number : undefined,
    dlqGrowth: Number.isSafeInteger(value.dlqGrowth) ? value.dlqGrowth as number : undefined,
    flushBatchSize:
      Number.isSafeInteger(value.flushBatchSize) && (value.flushBatchSize as number) > 0
        ? value.flushBatchSize as number
        : undefined,
    consecutiveSuccesses:
      Number.isSafeInteger(value.consecutiveSuccesses) && (value.consecutiveSuccesses as number) >= 0
        ? value.consecutiveSuccesses as number
        : undefined,
    ...(Number.isSafeInteger(value.uncompactedBodies) && (value.uncompactedBodies as number) > 0
      ? { uncompactedBodies: value.uncompactedBodies as number }
      : {}),
    ...(firstBlocked ? { firstBlocked } : {})
  };
}


// --- sync.state.json -------------------------------------------------------

export function readSyncState(dir: string): MirrorSyncState {
  const path = join(dir, SYNC_STATE_FILE);
  if (!existsSync(path)) return { schemaVersion: MIRROR_SCHEMA_VERSION, lastPushedSeq: 0, pushedKeys: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MirrorSyncState>;
    return {
      schemaVersion: MIRROR_SCHEMA_VERSION,
      lastPushedSeq: typeof parsed.lastPushedSeq === "number" ? parsed.lastPushedSeq : 0,
      pushedKeys: Array.isArray(parsed.pushedKeys) ? parsed.pushedKeys : [],
      lastSyncedAt: typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : undefined,
      heartbeatAt: typeof parsed.heartbeatAt === "string" ? parsed.heartbeatAt : undefined,
      lastCycleStartedAt: typeof parsed.lastCycleStartedAt === "string" ? parsed.lastCycleStartedAt : undefined,
      lastCycleCompletedAt: typeof parsed.lastCycleCompletedAt === "string" ? parsed.lastCycleCompletedAt : undefined,
      lastSuccessAt: typeof parsed.lastSuccessAt === "string" ? parsed.lastSuccessAt : undefined,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : undefined,
      consecutiveErrors: typeof parsed.consecutiveErrors === "number" ? parsed.consecutiveErrors : undefined,
      outboxDrain: normalizeOutboxDrainDiagnostics(parsed.outboxDrain),
      lastDrainAttemptAt: typeof parsed.lastDrainAttemptAt === "string" ? parsed.lastDrainAttemptAt : undefined,
      lastDrainProgressAt: typeof parsed.lastDrainProgressAt === "string" ? parsed.lastDrainProgressAt : undefined
    };
  } catch {
    return { schemaVersion: MIRROR_SCHEMA_VERSION, lastPushedSeq: 0, pushedKeys: [] };
  }
}

export function compactOutboxThroughHighWater(dir: string): { compactedThroughSeq: number; uncompactedBodies?: number } {
  const throughSeq = readSyncState(dir).lastPushedSeq;
  const { uncompactedBodies } = compactOutbox(dir, throughSeq);
  clearOutboxRetryEntriesThrough(dir, throughSeq);
  return { compactedThroughSeq: throughSeq, ...(uncompactedBodies > 0 ? { uncompactedBodies } : {}) };
}

export function writeSyncState(dir: string, state: MirrorSyncState): void {
  mkdirSync(dir, { recursive: true });
  // `lastPushedSeq` is the other half of the outbox sequence allocator: recoverOutboxSeqState
  // takes the max of this and the body, so a lost write here lets the sequence restart too.
  writeMirrorSidecarAtomically(dir, SYNC_STATE_FILE, JSON.stringify(state));
}

export function recordSyncCycleStart(dir: string, now: Date = new Date()): MirrorSyncState {
  const state = readSyncState(dir);
  const next: MirrorSyncState = {
    ...state,
    lastCycleStartedAt: now.toISOString()
  };
  writeSyncState(dir, next);
  return next;
}

export function recordSyncCycleResult(
  dir: string,
  result: { ok: boolean; error?: string },
  now: Date = new Date()
): MirrorSyncState {
  const state = readSyncState(dir);
  const timestamp = now.toISOString();
  const next: MirrorSyncState = {
    ...state,
    lastCycleCompletedAt: timestamp,
    heartbeatAt: timestamp,
    ...(result.ok
      ? {
          lastSuccessAt: timestamp,
          lastError: undefined,
          consecutiveErrors: 0
        }
      : {
          lastError: result.error ?? "sync cycle failed",
          consecutiveErrors: (state.consecutiveErrors ?? 0) + 1
        })
  };
  writeSyncState(dir, next);
  return next;
}

function replayIdempotencyKey(record: OutboxRecord): string {
  return `mirror-outbox:${outboxReplayKey(record)}`;
}

// These replay methods intentionally no-op, wholly or in part, on an in-memory
// duplicate. A failed Supabase flush leaves that optimistic duplicate in a
// long-lived daemon store, so replay must explicitly re-enqueue every required
// idempotent durable write before ACKing.
const FORCE_PERSIST_REPLAY_METHODS = new Set<string>([
  "appendReceipt",
  "appendSkillUsage",
  "appendSkillOutcomeEvent",
  "appendSkillAttributionEvent",
  "appendForgeActionEvent",
  "recordRunEvent",
  "setSessionIntentState",
  "setActorScopeIntentState",
  "emitWarRoomEvent"
]);

function replayArgsForRecord(record: OutboxRecord): unknown[] {
  const [first, ...rest] = record.args;
  if (!isRecord(first)) return record.args;
  const idempotencyKey = replayIdempotencyKey(record);
  let replayFirst = first;
  if (
    (record.method === "appendReceipt" ||
      record.method === "recordRunEvent" ||
      record.method === "emitWarRoomEvent" ||
      record.method === "setSessionIntentState" ||
      record.method === "setActorScopeIntentState") &&
    typeof first.idempotencyKey !== "string"
  ) {
    replayFirst = { ...first, idempotencyKey };
  }
  if (!FORCE_PERSIST_REPLAY_METHODS.has(record.method)) {
    return replayFirst === first ? record.args : [replayFirst, ...rest];
  }
  const [existingOptions, ...tail] = rest;
  const replayOptions = isRecord(existingOptions)
    ? { ...existingOptions, forcePersist: true }
    : { forcePersist: true };
  return [replayFirst, replayOptions, ...(isRecord(existingOptions) ? tail : rest)];
}

const MEMORY_ADD_OUTBOX_METHOD = "invokeMemoryAdd" satisfies OutboxWriteMethod;

function refuseSharedBatchMemoryAdd(): never {
  // A governed memory invoke flushes and refreshes the target it runs on. Inside a shared
  // batch that would settle (and consume) an earlier record's pending write failure, so the
  // batch flush would then ack a lost write. Memory ADDs replay only in drainIsolatedMemoryAdd;
  // a legacy seq twin that cannot be isolated is quarantined for operator review instead.
  throw new PermanentOutboxError(
    "Queued memory ADD shares its outbox sequence with another record and cannot replay in isolation."
  );
}

function outboxReplayHandler(
  record: OutboxRecord,
  callable: Record<string, ((...args: unknown[]) => unknown) | undefined>
): ((...args: unknown[]) => unknown) | undefined {
  if (record.method === MEMORY_ADD_OUTBOX_METHOD) return refuseSharedBatchMemoryAdd;
  return OUTBOX_WRITE_METHOD_LOOKUP[record.method] ? callable[record.method] : undefined;
}

function replayArgsWithoutLiveItem(record: OutboxRecord): unknown[] {
  const [first, ...rest] = replayArgsForRecord(record);
  if (!isRecord(first)) return [first, ...rest];
  const auditOnlyInput = { ...first };
  delete auditOnlyInput.liveItem;
  return [auditOnlyInput, ...rest];
}

// Transport-level failures: the request never got a durable answer, so replay may succeed
// once the backend is reachable again. Undici reports these as `TypeError: fetch failed`
// with the system error code on `cause`; Node sockets report the code directly.
const RETRYABLE_OUTBOX_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET"
]);

function hasRetryableOutboxNetworkCode(error: unknown, depth = 0): boolean {
  if (!isRecord(error) || depth > 8) return false;
  if (typeof error.code === "string" && RETRYABLE_OUTBOX_NETWORK_CODES.has(error.code.toUpperCase())) return true;
  return error.cause !== error && hasRetryableOutboxNetworkCode(error.cause, depth + 1);
}

function isRetryableOutboxError(error: unknown): boolean {
  if (error instanceof RetryableOutboxError) return true;
  if (error instanceof Error && error.name === "RetryableOutboxError") return true;
  if (isRecord(error) && error.retryable === true) return true;
  if (isPermanentOutboxError(error)) return false;
  if (hasRetryableOutboxNetworkCode(error)) return true;
  const message = outboxErrorMessage(error);
  return /\b(?:timeout|timed out|temporar(?:y|ily)|retry|rate.?limit|429|500|502|503|504|network|econnreset|econnrefused|econnaborted|etimedout|enotfound|eai_again|enetunreach|ehostunreach|fetch failed|socket hang up)\b/i.test(message);
}

function outboxErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  if (typeof error.code === "string") return error.code.toUpperCase();
  return error.cause === error ? undefined : outboxErrorCode(error.cause);
}

function isPermanentFlushOutboxError(error: unknown): boolean {
  if (isPermanentOutboxError(error)) return true;
  const code = outboxErrorCode(error);
  if (code === "23505" || code === "22P02" || code === "23514") return true;
  const message = outboxErrorMessage(error);
  return /Workspace not found for SupabaseHubStore/i.test(message)
    || /duplicate key value violates unique constraint/i.test(message)
    || /invalid input value for enum/i.test(message)
    || /violates check constraint/i.test(message)
    // A tenancy guard refusing the write is a verdict about the record, not a transient
    // condition: replaying it can never succeed, so retrying only blocks the queue.
    || /cross-tenant/i.test(message)
    || /bound to a different workspace\/actor\/project scope/i.test(message)
    // An immutability guard reporting that the stored row differs from the replay payload is
    // a genuine conflict worth quarantining with its evidence — and it is deterministic, so
    // spending the whole retry budget on it only slows the queue down.
    || /differs from its replay payload/i.test(message)
    // Receipt reconciliation compares the complete immutable ledger identity after an RPC or
    // insert conflict. A mismatch is authoritative and cannot heal on retry; quarantine it for
    // operator review so a redriven historical receipt cannot throttle the entire outbox.
    || /receipt identity mismatch/i.test(message);
}

let warnedUnsupportedSubagentLiveKind = false;

function isUnsupportedSubagentLiveKindFlush(record: OutboxRecord, error: unknown): boolean {
  if (record.method !== "emitWarRoomEvent") return false;
  const [emitInput] = record.args;
  if (!isRecord(emitInput) || !isRecord(emitInput.liveItem) || emitInput.liveItem.kind !== "subagent") {
    return false;
  }
  const code = outboxErrorCode(error);
  const message = outboxErrorMessage(error);
  const invalidEnum = code === "22P02" || /invalid input value for enum/i.test(message);
  return invalidEnum
    && /workflow_live_kind/i.test(message)
    && /\bsubagent\b/i.test(message);
}

function warnUnsupportedSubagentLiveKindOnce(): void {
  if (warnedUnsupportedSubagentLiveKind) return;
  warnedUnsupportedSubagentLiveKind = true;
  process.stderr.write(
    "[serai] mirror outbox preserved a subagent war-room audit event but omitted its live item because the backend workflow_live_kind enum does not support subagent; apply migration 20260730150000_workflow_live_kind_subagent.sql\n"
  );
}

function buildOutboxDrainDiagnostics(input: {
  attemptedAt: string;
  completedAt?: string;
  classification: OutboxDrainClassification;
  ackedSeq: number;
  pushed: number;
  skipped: number;
  skippedByReason?: OutboxDrainSkipCounts;
  pendingBefore: number;
  pendingBeforeEstimateKind?: OutboxPendingEstimateKind;
  pendingAfter?: number;
  pendingAfterEstimateKind?: OutboxPendingEstimateKind;
  dlqBefore: number;
  dlqAfter?: number;
  flushBatchSize?: number;
  consecutiveSuccesses?: number;
  firstBlocked?: OutboxDrainDiagnostics["firstBlocked"];
  errors: DrainOutboxResult["errors"];
}): OutboxDrainDiagnostics {
  return {
    attemptedAt: input.attemptedAt,
    classification: input.classification,
    ackedSeq: input.ackedSeq,
    pushed: input.pushed,
    skipped: input.skipped,
    ...(input.skippedByReason && Object.keys(input.skippedByReason).length > 0
      ? { skippedByReason: input.skippedByReason }
      : {}),
    pendingBefore: input.pendingBefore,
    ...(input.pendingBeforeEstimateKind ? { pendingBeforeEstimateKind: input.pendingBeforeEstimateKind } : {}),
    dlqBefore: input.dlqBefore,
    errors: input.errors.slice(0, 8),
    ...(input.completedAt ? { completedAt: input.completedAt } : {}),
    ...(input.pendingAfter !== undefined ? { pendingAfter: input.pendingAfter } : {}),
    ...(input.pendingAfterEstimateKind ? { pendingAfterEstimateKind: input.pendingAfterEstimateKind } : {}),
    ...(input.dlqAfter !== undefined ? { dlqAfter: input.dlqAfter, dlqGrowth: input.dlqAfter - input.dlqBefore } : {}),
    ...(input.flushBatchSize !== undefined ? { flushBatchSize: input.flushBatchSize } : {}),
    ...(input.consecutiveSuccesses !== undefined ? { consecutiveSuccesses: input.consecutiveSuccesses } : {}),
    ...(input.firstBlocked ? { firstBlocked: input.firstBlocked } : {})
  };
}


export interface DrainOutboxOptions {
  /** Cancellation belongs to the whole drain, including replay before flush. */
  signal?: AbortSignal;
  /** Host scheduling cancellation defers without penalizing transport health. */
  isFlushCancellation?: (error: unknown) => boolean;
  /**
   * Called after a prefix is durably flushed, before its local high-water mark advances, and only
   * while the drain has recorded no error (so the target holds exactly the acknowledged prefix).
   */
  onAcknowledgedPrefix?: (lastSeq: number) => void | Promise<void>;
  maxRecordsPerFlush?: number;
  maxRecordsPerDrain?: number;
  /** Per-batch flush deadline. Defaults to SERAI_OUTBOX_FLUSH_TIMEOUT_MS or 90 seconds. */
  flushTimeoutMs?: number;
  /** Bound for waiting on a previously timed-out flush before deferring this drain. */
  flushSettlementTimeoutMs?: number;
  /** Hard ceiling after which a still-in-flight flush is treated as wedged and abandoned
   * so this drain takes over. Defaults to SERAI_OUTBOX_FLUSH_WEDGE_MS or 120 seconds. */
  flushWedgeCeilingMs?: number;
}

const DEFAULT_MAX_RECORDS_PER_FLUSH = 500;
const DEFAULT_MAX_RECORDS_PER_DRAIN = 10_000;

function positiveDrainLimit(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(1, Math.floor(value));
}

function adaptiveFlushBatchSize(state: MirrorSyncState, configuredMax: number): number {
  const persisted = state.outboxDrain?.flushBatchSize;
  if (persisted !== undefined) {
    const defaultBatchSize = Math.min(configuredMax, DEFAULT_MAX_RECORDS_PER_FLUSH);
    if ((state.outboxDrain?.consecutiveSuccesses ?? 0) >= 3 && persisted < defaultBatchSize) {
      return defaultBatchSize;
    }
    return Math.min(configuredMax, persisted);
  }
  const previous = state.outboxDrain;
  if (
    previous?.classification !== "flush-deferred"
    || previous.firstBlocked?.method !== "flush"
    || !/Outbox flush batch exceeded its \d+ms deadline/i.test(previous.firstBlocked.error)
  ) {
    return configuredMax;
  }
  const failedSpan = previous.firstBlocked.seq - previous.ackedSeq;
  return failedSpan > 1 ? Math.min(configuredMax, Math.max(1, Math.floor(failedSpan / 2))) : 1;
}

function outboxFlushTimeoutMs(override: number | undefined): number {
  if (override !== undefined) return positiveDrainLimit(override, DEFAULT_OUTBOX_FLUSH_TIMEOUT_MS);
  const configured = Number(process.env.SERAI_OUTBOX_FLUSH_TIMEOUT_MS);
  return positiveDrainLimit(Number.isFinite(configured) && configured > 0 ? configured : undefined, DEFAULT_OUTBOX_FLUSH_TIMEOUT_MS);
}

function outboxFlushSettlementTimeoutMs(override: number | undefined): number {
  if (override !== undefined) return positiveDrainLimit(override, DEFAULT_OUTBOX_FLUSH_SETTLEMENT_TIMEOUT_MS);
  const configured = Number(process.env.SERAI_OUTBOX_FLUSH_SETTLEMENT_TIMEOUT_MS);
  return positiveDrainLimit(
    Number.isFinite(configured) && configured > 0 ? configured : undefined,
    DEFAULT_OUTBOX_FLUSH_SETTLEMENT_TIMEOUT_MS
  );
}

function outboxFlushWedgeCeilingMs(override: number | undefined): number {
  if (override !== undefined) return positiveDrainLimit(override, DEFAULT_OUTBOX_FLUSH_WEDGE_MS);
  const configured = Number(process.env.SERAI_OUTBOX_FLUSH_WEDGE_MS);
  return positiveDrainLimit(
    Number.isFinite(configured) && configured > 0 ? configured : undefined,
    DEFAULT_OUTBOX_FLUSH_WEDGE_MS
  );
}

interface InFlightOutboxFlush {
  settled: Promise<void>;
  /** Date.now() when the flush began, so a watchdog can measure how long it has held the slot. */
  startedAt: number;
  /** Abort the underlying flush (best-effort; a store call may ignore the signal). */
  abort: (reason: Error) => void;
}

const inFlightOutboxFlushes = new WeakMap<object, InFlightOutboxFlush>();

/**
 * Decide whether this drain may proceed given any prior in-flight flush on `target`.
 * Returns `true` to proceed (no prior flush, it settled in time, or it is WEDGED and
 * was just abandoned), `false` to defer (a prior flush is running but still within the
 * wedge ceiling). A flush that has held the slot beyond `wedgeCeilingMs` is aborted and
 * evicted so a hung store call can never defer the drain forever (the Jul 14 wedge).
 */
async function waitForPriorOutboxFlush(
  target: HubStore,
  timeoutMs: number,
  wedgeCeilingMs: number
): Promise<boolean> {
  const inFlight = inFlightOutboxFlushes.get(target as object);
  if (!inFlight) return true;
  const heldMs = Date.now() - inFlight.startedAt;
  if (heldMs >= wedgeCeilingMs) {
    inFlightOutboxFlushes.delete(target as object);
    try {
      inFlight.abort(new OutboxFlushWedgeError(heldMs, wedgeCeilingMs));
    } catch {
      // aborting is best-effort; the slot is already released so the drain proceeds
    }
    process.stderr.write(
      `[serai] mirror outbox flush wedged: held ${heldMs}ms (ceiling ${wedgeCeilingMs}ms); abandoning the stuck flush and taking over (replay is idempotent by seq+operationId)\n`
    );
    return true;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      inFlight.settled.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function flushOutboxBatchWithDeadline(
  target: HubStore,
  flush: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  const controller = new AbortController();
  const flushPromise = Promise.resolve().then(() => flush(controller.signal));
  const tracked: InFlightOutboxFlush = {
    settled: flushPromise.then(() => undefined, () => undefined),
    startedAt: Date.now(),
    abort: (reason: Error) => controller.abort(reason)
  };
  inFlightOutboxFlushes.set(target as object, tracked);
  void tracked.settled.finally(() => {
    if (inFlightOutboxFlushes.get(target as object) === tracked) {
      inFlightOutboxFlushes.delete(target as object);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new OutboxFlushDeadlineError(timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    await Promise.race([flushPromise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface PendingOutboxDeadLetter {
  record: OutboxRecord;
  errorKind: OutboxDeadLetterRecord["errorKind"];
  error: unknown;
  flushLevel?: boolean;
}

interface IsolatedFlushBatchResult {
  batchKeys: string[];
  batchDeadLetters: PendingOutboxDeadLetter[];
  batchPushed: number;
  batchSkipped: number;
  skippedByReason: OutboxDrainSkipCounts;
  batchAckedThrough: number;
  replayDeferred: boolean;
  replayBlockedSeq?: number;
  firstBlocked?: OutboxDrainDiagnostics["firstBlocked"];
  errors: DrainOutboxResult["errors"];
}

async function isolatePermanentFlushBatch(input: {
  dir: string;
  target: HubStore;
  callable: Record<string, ((...args: unknown[]) => unknown) | undefined>;
  batch: readonly OutboxRecord[];
  flush: (signal: AbortSignal) => Promise<unknown>;
  flushTimeoutMs: number;
  seen: Set<string>;
  ackedThrough: number;
  attemptedAt: string;
  isCancellation?: (error?: unknown) => boolean;
}): Promise<IsolatedFlushBatchResult> {
  const result: IsolatedFlushBatchResult = {
    batchKeys: [],
    batchDeadLetters: [],
    batchPushed: 0,
    batchSkipped: 0,
    skippedByReason: {},
    batchAckedThrough: input.ackedThrough,
    replayDeferred: false,
    errors: []
  };

  for (let groupStart = 0; groupStart < input.batch.length;) {
    const groupSeq = input.batch[groupStart]!.seq;
    let groupEnd = groupStart + 1;
    while (groupEnd < input.batch.length && input.batch[groupEnd]!.seq === groupSeq) groupEnd += 1;
    const groupDeadLetters: PendingOutboxDeadLetter[] = [];
    let groupBlocked = false;

    for (const record of input.batch.slice(groupStart, groupEnd)) {
      if (input.isCancellation?.()) { groupBlocked = true; break; }
      const replayKey = outboxReplayKey(record);
      if (input.seen.has(replayKey) || record.method === OUTBOX_TRIAGE_TOMBSTONE_METHOD) {
        result.batchSkipped += 1;
        continue;
      }
      const fn = outboxReplayHandler(record, input.callable);
      if (typeof fn !== "function") {
        const error = `No replay handler for ${record.method}`;
        groupDeadLetters.push({ record, errorKind: "unknown-method", error });
        result.errors.push({ seq: record.seq, method: record.method, error });
        result.batchSkipped += 1;
        continue;
      }

      try {
        await fn.apply(input.target, replayArgsForRecord(record));
      } catch (error) {
        if (input.isCancellation?.(error)) { groupBlocked = true; break; }
        const message = outboxErrorMessage(error);
        result.errors.push({ seq: record.seq, method: record.method, error: message });
        if (isRetryableOutboxError(error)) {
          const retryEntry = recordOutboxRetryFailure(input.dir, {
            seq: record.seq,
            operationId: record.operationId,
            key: replayKey,
            method: record.method,
            classification: "replay-retryable",
            error: message,
            at: input.attemptedAt
          });
          if (retryEntry.dispatched !== false && retryEntry.attempts >= MAX_OUTBOX_REPLAY_ATTEMPTS) {
            groupDeadLetters.push({
              record,
              errorKind: "attempts-exhausted",
              error: `${message} (gave up after ${retryEntry.attempts} attempts)`
            });
            result.batchSkipped += 1;
            continue;
          }
          result.firstBlocked = {
            seq: retryEntry.seq,
            method: retryEntry.method,
            error: retryEntry.lastError,
            classification: retryEntry.classification,
            attempts: retryEntry.attempts
          };
          groupBlocked = true;
          break;
        }
        groupDeadLetters.push({ record, errorKind: "permanent", error });
        result.batchSkipped += 1;
        continue;
      }

      try {
        await flushOutboxBatchWithDeadline(input.target, input.flush, input.flushTimeoutMs);
        input.seen.add(replayKey);
        result.batchKeys.push(replayKey);
        result.batchPushed += 1;
      } catch (error) {
        if (input.isCancellation?.(error)) { groupBlocked = true; break; }
        const message = outboxErrorMessage(error);
        result.errors.push({ seq: record.seq, method: "flush", error: message });
        if (isUnsupportedSubagentLiveKindFlush(record, error)) {
          // Production can temporarily lag the TypeScript WorkflowLiveKind union while
          // the forward migration waits for its operator-gated push. Retry the SAME emit
          // without its rejected live projection so the durable war-room audit row still
          // lands. Count the partial omission explicitly; every other enum/constraint
          // failure retains strict permanent handling below.
          try {
            await fn.apply(input.target, replayArgsWithoutLiveItem(record));
            await flushOutboxBatchWithDeadline(input.target, input.flush, input.flushTimeoutMs);
            input.seen.add(replayKey);
            result.batchKeys.push(replayKey);
            result.batchPushed += 1;
            result.batchSkipped += 1;
            result.skippedByReason["unsupported-subagent-live-kind"] =
              (result.skippedByReason["unsupported-subagent-live-kind"] ?? 0) + 1;
            warnUnsupportedSubagentLiveKindOnce();
            continue;
          } catch (auditError) {
            if (input.isCancellation?.(auditError)) { groupBlocked = true; break; }
            const auditMessage = outboxErrorMessage(auditError);
            result.errors.push({ seq: record.seq, method: "emitWarRoomEvent.audit-only", error: auditMessage });
            if (isRetryableOutboxError(auditError)) {
              const retryEntry = recordOutboxRetryFailure(input.dir, {
                seq: record.seq,
                operationId: record.operationId,
                key: `flush:audit-only:${record.seq}:${replayKey}`,
                method: "flush",
                classification: "flush",
                error: auditMessage,
                at: input.attemptedAt
              });
              if (retryEntry.dispatched !== false && retryEntry.attempts >= MAX_OUTBOX_REPLAY_ATTEMPTS) {
                groupDeadLetters.push({
                  record,
                  errorKind: "attempts-exhausted",
                  error: `${auditMessage} (gave up after ${retryEntry.attempts} attempts)`,
                  flushLevel: true
                });
                result.batchSkipped += 1;
                continue;
              }
              result.firstBlocked = {
                seq: retryEntry.seq,
                method: retryEntry.method,
                error: retryEntry.lastError,
                classification: retryEntry.classification,
                attempts: retryEntry.attempts
              };
              groupBlocked = true;
              break;
            }
            groupDeadLetters.push({ record, errorKind: "permanent", error: auditError, flushLevel: true });
            result.batchSkipped += 1;
            continue;
          }
        }
        if (isPermanentFlushOutboxError(error)) {
          groupDeadLetters.push({ record, errorKind: "permanent", error, flushLevel: true });
          result.batchSkipped += 1;
          continue;
        }
        const retryEntry = recordOutboxRetryFailure(input.dir, {
          seq: record.seq,
          operationId: record.operationId,
          key: `flush:${record.seq}:${replayKey}`,
          method: "flush",
          classification: "flush",
          error: message,
          at: input.attemptedAt
        });
        if (retryEntry.dispatched !== false && retryEntry.attempts >= MAX_OUTBOX_REPLAY_ATTEMPTS) {
          groupDeadLetters.push({
            record,
            errorKind: "attempts-exhausted",
            error: `${message} (gave up after ${retryEntry.attempts} attempts)`,
            flushLevel: true
          });
          result.batchSkipped += 1;
          continue;
        }
        result.firstBlocked = {
          seq: retryEntry.seq,
          method: retryEntry.method,
          error: retryEntry.lastError,
          classification: retryEntry.classification,
          attempts: retryEntry.attempts
        };
        groupBlocked = true;
        break;
      }
    }

    result.batchDeadLetters.push(...groupDeadLetters);
    if (groupBlocked) {
      result.replayDeferred = true;
      result.replayBlockedSeq = groupSeq;
      break;
    }
    result.batchAckedThrough = groupSeq;
    groupStart = groupEnd;
  }
  return result;
}

interface IsolatedMemoryAddDrainResult {
  checkpointState: MirrorSyncState;
  pushed: number;
  skipped: number;
  deferred: boolean;
  firstBlocked?: OutboxDrainDiagnostics["firstBlocked"];
}

/** A queued memory ADD that is not yet pushed and owns its outbox sequence alone. */
function isIsolatableMemoryAdd(records: readonly OutboxRecord[], index: number, seen: ReadonlySet<string>): boolean {
  const record = records[index]!;
  if (record.method !== MEMORY_ADD_OUTBOX_METHOD || seen.has(outboxReplayKey(record))) return false;
  return records[index - 1]?.seq !== record.seq && records[index + 1]?.seq !== record.seq;
}

/**
 * Replay ONE queued memory ADD outside every shared batch, and ack it only after its own
 * writes settle. The governed invoke flushes and refreshes the target (SupabaseHubStore's
 * refresh flushes first, and flush consumes the store-wide pendingFailure), so running it
 * beside other queued writes would let this record consume an earlier record's failure and
 * the batch would ack a write that never landed. Sequence per record:
 *   1. settle: flush anything still queued on the target. A failure here predates this
 *      record, so it is never attributed to (or acked with) it; the drain defers.
 *   2. replay: hydrate the scope, re-check approval-free admission, governed invoke.
 *   3. settle again: this record's own writes must be durable before the ack.
 *   4. ack: advance the high-water mark to this seq and remember its replay key.
 * A retryable failure leaves the record pending under the shared retry budget; a permanent
 * one (or an exhausted budget) moves it to the dead-letter queue. Replay is keyed by the
 * caller's idempotency key, so a crash anywhere before step 4 replays without duplicating.
 */
async function drainIsolatedMemoryAdd(input: {
  dir: string;
  target: HubStore;
  record: OutboxRecord;
  flush?: (signal: AbortSignal) => Promise<unknown>;
  flushTimeoutMs: number;
  seen: Set<string>;
  checkpointState: MirrorSyncState;
  attemptedAt: string;
  errors: DrainOutboxResult["errors"];
  isCancellation?: (error?: unknown) => boolean;
  onAcknowledgedPrefix?: (lastSeq: number) => void | Promise<void>;
}): Promise<IsolatedMemoryAddDrainResult> {
  const { dir, record, attemptedAt, checkpointState } = input;
  const canceled = (): IsolatedMemoryAddDrainResult => ({ checkpointState, pushed: 0, skipped: 0, deferred: true });
  if (input.isCancellation?.()) return canceled();
  const replayKey = outboxReplayKey(record);
  const settle = async (): Promise<void> => {
    if (input.flush) await flushOutboxBatchWithDeadline(input.target, input.flush, input.flushTimeoutMs);
  };
  const acknowledge = async (outcome: "pushed" | "dead-lettered"): Promise<MirrorSyncState> => {
    persistDrainedCloseoutEvidence(dir, [record], {
      previousAckedSeq: checkpointState.lastPushedSeq,
      ackedThroughSeq: record.seq,
      deadLetterSeqs: new Set(outcome === "dead-lettered" ? [record.seq] : [])
    });
    if (outcome === "pushed") {
      input.seen.add(replayKey);
      // Same guard as the batch path: once any earlier record in this drain errored (a
      // quarantined poison pill keeps its optimistic row in the target), the target no longer
      // equals the acknowledged prefix, so nothing may be published from it.
      if (input.errors.length === 0) await input.onAcknowledgedPrefix?.(record.seq);
    }
    const at = new Date().toISOString();
    const next: MirrorSyncState = {
      ...checkpointState,
      lastPushedSeq: Math.max(checkpointState.lastPushedSeq, record.seq),
      pushedKeys: outcome === "pushed"
        ? [...checkpointState.pushedKeys, replayKey].slice(-MAX_PUSHED_KEYS)
        : checkpointState.pushedKeys,
      lastSyncedAt: at,
      heartbeatAt: at,
      lastDrainAttemptAt: attemptedAt,
      lastDrainProgressAt: at
    };
    writeSyncState(dir, next);
    return next;
  };
  const deadLetter = async (
    errorKind: OutboxDeadLetterRecord["errorKind"],
    error: unknown,
    flushLevel = false
  ): Promise<IsolatedMemoryAddDrainResult> => {
    appendOutboxDeadLetter(dir, record, errorKind, error);
    if (flushLevel) {
      process.stderr.write(
        `[serai] mirror outbox quarantined ${errorKind} flush failure seq=${record.seq} method=${record.method} dlq_count=1\n`
      );
    }
    return { checkpointState: await acknowledge("dead-lettered"), pushed: 0, skipped: 1, deferred: false };
  };
  const retry = async (
    stage: "settle-before" | "replay" | "settle-after",
    message: string
  ): Promise<IsolatedMemoryAddDrainResult> => {
    const classification: OutboxRetryClassification = stage === "replay" ? "replay-retryable" : "flush";
    const retryEntry = recordOutboxRetryFailure(dir, {
      seq: record.seq,
      operationId: record.operationId,
      key: stage === "replay" ? replayKey : `flush:${stage}:${record.seq}:${replayKey}`,
      method: stage === "replay" ? record.method : "flush",
      classification,
      error: message,
      at: attemptedAt
    });
    if (retryEntry.dispatched !== false && retryEntry.attempts >= MAX_OUTBOX_REPLAY_ATTEMPTS) {
      return await deadLetter(
        "attempts-exhausted",
        `${message} (gave up after ${retryEntry.attempts} attempts)`,
        stage !== "replay"
      );
    }
    return {
      checkpointState,
      pushed: 0,
      skipped: 0,
      deferred: true,
      firstBlocked: {
        seq: retryEntry.seq,
        method: retryEntry.method,
        error: retryEntry.lastError,
        classification: retryEntry.classification,
        attempts: retryEntry.attempts
      }
    };
  };

  try {
    await settle();
  } catch (error) {
    if (input.isCancellation?.(error)) return canceled();
    // Nothing of this record has run: the failure belongs to a write queued before it.
    const message = outboxErrorMessage(error);
    input.errors.push({ seq: record.seq, method: "flush", error: message });
    return await retry("settle-before", message);
  }

  let outcome: MemoryAddReplayOutcome;
  try {
    const { replayQueuedMemoryAdd } = await import("./memory-outbox.js");
    if (input.isCancellation?.()) return canceled();
    outcome = await replayQueuedMemoryAdd(input.target, record.args[0]);
  } catch (error) {
    if (input.isCancellation?.(error)) return canceled();
    const message = outboxErrorMessage(error);
    outcome = isRetryableOutboxError(error)
      ? { outcome: "retryable", reason: message }
      : { outcome: "permanent", reason: message };
  }
  if (outcome.outcome === "failed") {
    outcome = isRetryableOutboxError(new Error(outcome.reason))
      ? { outcome: "retryable", reason: outcome.reason }
      : { outcome: "permanent", reason: outcome.reason };
  }
  if (outcome.outcome !== "applied") {
    input.errors.push({ seq: record.seq, method: record.method, error: outcome.reason });
    try {
      // Settle whatever the failed attempt queued, so no later record inherits its failure.
      await settle();
    } catch {
      // The attempt already failed and its record is not acked below; nothing else to attribute.
    }
    return outcome.outcome === "retryable"
      ? await retry("replay", outcome.reason)
      : await deadLetter("permanent", new PermanentOutboxError(outcome.reason));
  }

  try {
    await settle();
  } catch (error) {
    if (input.isCancellation?.(error)) return canceled();
    const message = outboxErrorMessage(error);
    input.errors.push({ seq: record.seq, method: "flush", error: message });
    if (isPermanentFlushOutboxError(error)) return await deadLetter("permanent", error, true);
    return await retry("settle-after", message);
  }
  return { checkpointState: await acknowledge("pushed"), pushed: 1, skipped: 0, deferred: false };
}

/**
 * Estimate pending records without scanning the outbox. Reserved gaps and invalid
 * records make the committed high-water span an upper bound. A missing legacy sidecar
 * falls back to a bounded read so diagnostics never materialize an unbounded queue.
 * The one bounded read on the sidecar path is the active segment, and only while a
 * sequence reservation is outstanding (an append in flight, or one that died before
 * its committed watermark landed).
 */
/**
 * Pending-record estimate plus whether it is exact. Without a readable sequence sidecar the
 * count comes from a bounded scan that saturates at `fallbackLimit`, so two saturated values
 * say nothing about whether the backlog grew or shrank between them.
 *
 * `exact` means "not saturated", which is what makes two estimates comparable; it does not
 * mean a record count. On the sidecar path the count is a sequence span, so a sequence that
 * was reserved and never published is counted in it whether or not a reservation is still
 * outstanding, and the one read of the active segment while a reservation is outstanding
 * only raises the high-water mark to a record that is already appended. Appends reserve
 * under the outbox lock and name their segment in the reservation, so the span is not below
 * the number of replayable records above the mark. It overstates that number by one for each
 * sequence in it that has no replayable record: a reservation whose append failed or whose
 * writer died before publishing, and a record the size cap moved to the dead-letter queue.
 */
function pendingOutboxEstimate(
  dir: string,
  afterSeq: number,
  fallbackLimit: number
): { count: number; exact: boolean } {
  const seqState = readOutboxSeqState(dir);
  if (seqState) {
    // The record append can reach the active segment before the following atomic
    // sidecar replacement advances committedSeq. Inspect that bounded segment so
    // a process crash in that window cannot make durable work look like an empty
    // queue forever. Clamp foreign/corrupt future seqs to the reserved range.
    //
    // Only an outstanding reservation (nextSeq - 1 > committedSeq) can hide a durable
    // record, so the steady state stays the two-integer subtraction it was: this
    // estimate runs on the hook path and must not read a segment per call.
    const reservedSeq = seqState.nextSeq - 1;
    const activePath = reservedSeq > seqState.committedSeq && seqState.activeSegment
      ? join(outboxSegmentsDir(dir), seqState.activeSegment)
      : undefined;
    const durableSeq = activePath
      ? Math.min(reservedSeq, highestOutboxSeqInFile(activePath))
      : 0;
    return { count: Math.max(0, Math.max(seqState.committedSeq, durableSeq) - afterSeq), exact: true };
  }
  const count = readOutboxRecords(dir, afterSeq, { limit: fallbackLimit }).length;
  return { count, exact: count < fallbackLimit };
}

function pendingEstimateKind(estimate: { exact: boolean }): OutboxPendingEstimateKind {
  return estimate.exact ? "exact" : "saturated";
}

function estimatePendingOutboxRecords(dir: string, afterSeq: number, fallbackLimit: number): number {
  return pendingOutboxEstimate(dir, afterSeq, fallbackLimit).count;
}

/**
 * Cheap upper-bound count of records still pending push for this scope: the committed
 * high-water span above the last pushed seq. The daemon uses it to tell a wedge
 * ("pushed nothing while the queue is nonempty") from an idle no-op (queue empty), and
 * liveness/doctor checks use it to condition a push-progress alarm on there actually
 * being work to lose.
 */
export function outboxPendingDepth(dir: string): number {
  const afterSeq = readSyncState(dir).lastPushedSeq;
  return estimatePendingOutboxRecords(dir, afterSeq, DEFAULT_MAX_RECORDS_PER_DRAIN + 1);
}

/**
 * Replay a bounded prefix of outbox records into `target` and checkpoint every
 * successfully flushed batch. Idempotency is layered: the high-water `seq` skips
 * already-drained records, persisted `pushedKeys` cover the crash-after-push
 * window, and replayed methods receive stable operation ids where supported.
 * `success` means every attempted record was ACKed and any remaining backlog shrank;
 * `falling-behind` means concurrent writes kept an exact pending estimate flat or growing
 * despite a clean replay; it never slows adaptive flush-batch recovery.
 */
export async function drainOutbox(
  dir: string,
  target: HubStore,
  flush?: (signal: AbortSignal) => Promise<unknown>,
  options: DrainOutboxOptions = {}
): Promise<DrainOutboxResult> {
  const scoped = target as HubStore & {
    runWithWriteDrain?: <T>(signal: AbortSignal | undefined, run: () => Promise<T>) => Promise<T>;
  };
  const run = () => drainOutboxWithinContext(dir, target, flush, options);
  return scoped.runWithWriteDrain ? scoped.runWithWriteDrain(options.signal, run) : run();
}

async function drainOutboxWithinContext(
  dir: string,
  target: HubStore,
  flush: ((signal: AbortSignal) => Promise<unknown>) | undefined,
  options: DrainOutboxOptions
): Promise<DrainOutboxResult> {
  const initialState = readSyncState(dir);
  if (options.signal?.aborted) {
    return { pushed: 0, skipped: 0, lastSeq: initialState.lastPushedSeq, deferred: true, errors: [] };
  }
  if (flush && options.signal) {
    const originalFlush = flush;
    flush = (signal) => originalFlush(AbortSignal.any([signal, options.signal!]));
  }
  reconcileOutboxRetryState(dir, initialState.lastPushedSeq);
  const configuredMaxRecordsPerFlush = positiveDrainLimit(options.maxRecordsPerFlush, DEFAULT_MAX_RECORDS_PER_FLUSH);
  const maxRecordsPerFlush = adaptiveFlushBatchSize(initialState, configuredMaxRecordsPerFlush);
  const maxRecordsPerDrain = positiveDrainLimit(options.maxRecordsPerDrain, DEFAULT_MAX_RECORDS_PER_DRAIN);
  const flushTimeoutMs = outboxFlushTimeoutMs(options.flushTimeoutMs);
  const flushSettlementTimeoutMs = outboxFlushSettlementTimeoutMs(options.flushSettlementTimeoutMs);
  const flushWedgeCeilingMs = outboxFlushWedgeCeilingMs(options.flushWedgeCeilingMs);
  const attemptedAt = new Date().toISOString();
  const dlqBefore = countAlarmingDeadLetters(dir);
  if (!await waitForPriorOutboxFlush(target, flushSettlementTimeoutMs, flushWedgeCeilingMs)) {
    const initialPendingEstimate = pendingOutboxEstimate(dir, initialState.lastPushedSeq, maxRecordsPerDrain + 1);
    const initialPending = initialPendingEstimate.count;
    const error = `Previous outbox flush is still running after ${flushSettlementTimeoutMs}ms; deferring without replay to prevent overlapping writes`;
    process.stderr.write(`[serai] ${error}\n`);
    const errors = [{ seq: initialState.lastPushedSeq + 1, method: "flush-settlement", error }];
    writeSyncState(dir, {
      ...initialState,
      heartbeatAt: attemptedAt,
      outboxDrain: buildOutboxDrainDiagnostics({
        attemptedAt,
        completedAt: attemptedAt,
        classification: "flush-deferred",
        ackedSeq: initialState.lastPushedSeq,
        pushed: 0,
        skipped: 0,
        pendingBefore: initialPending,
        pendingBeforeEstimateKind: pendingEstimateKind(initialPendingEstimate),
        pendingAfter: initialPending,
        pendingAfterEstimateKind: pendingEstimateKind(initialPendingEstimate),
        dlqBefore,
        dlqAfter: dlqBefore,
        flushBatchSize: maxRecordsPerFlush,
        firstBlocked: {
          seq: initialState.lastPushedSeq + 1,
          method: "flush-settlement",
          error,
          classification: "flush"
        },
        errors
      }),
      lastDrainAttemptAt: attemptedAt
    });
    return {
      pushed: 0,
      skipped: 0,
      lastSeq: initialState.lastPushedSeq,
      deferred: true,
      errors
    };
  }
  // A canceled store retains the exact in-flight continuation. Settle/reconcile it BEFORE
  // replaying any journal operation, including isolated memory ADDs. Keep the same deadline
  // and in-flight guard as ordinary batches so an uncooperative fetch cannot wedge this call.
  const cancellable = target as HubStore & { beginWriteDrain?: (signal?: AbortSignal) => boolean };
  if (cancellable.beginWriteDrain?.(options.signal) && flush) {
    try {
      await flushOutboxBatchWithDeadline(target, flush, flushTimeoutMs);
    } catch (error) {
      const completedAt = new Date().toISOString();
      const pendingEstimate = pendingOutboxEstimate(dir, initialState.lastPushedSeq, maxRecordsPerDrain + 1);
      const pending = pendingEstimate.count;
      const canceled = options.signal?.aborted || options.isFlushCancellation?.(error);
      const errors = canceled ? [] : [{ seq: initialState.lastPushedSeq + 1, method: "flush-settlement", error: outboxErrorMessage(error) }];
      writeSyncState(dir, {
        ...initialState, heartbeatAt: completedAt, lastDrainAttemptAt: attemptedAt,
        outboxDrain: buildOutboxDrainDiagnostics({
          attemptedAt, completedAt, classification: canceled ? "budget-deferred" : "flush-deferred",
          ackedSeq: initialState.lastPushedSeq, pushed: 0, skipped: 0, pendingBefore: pending,
          pendingBeforeEstimateKind: pendingEstimateKind(pendingEstimate), pendingAfter: pending,
          pendingAfterEstimateKind: pendingEstimateKind(pendingEstimate), dlqBefore, dlqAfter: dlqBefore, errors,
          flushBatchSize: maxRecordsPerFlush
        })
      });
      return { pushed: 0, skipped: 0, lastSeq: initialState.lastPushedSeq, deferred: true, errors };
    }
  }
  const scan = scanOutboxRecords(dir, initialState.lastPushedSeq, { limit: maxRecordsPerDrain });
  const records = scan.records;
  const pendingBeforeEstimate = pendingOutboxEstimate(dir, initialState.lastPushedSeq, maxRecordsPerDrain + 1);
  const pendingBefore = pendingBeforeEstimate.count;
  if (scan.invalidLineCount > 0 && pendingBefore > 0) {
    const firstPendingSeq = initialState.lastPushedSeq + 1;
    const location = scan.firstInvalid ? `${scan.firstInvalid.file}:${scan.firstInvalid.line}` : "outbox";
    const error = `Outbox contains ${scan.invalidLineCount} unparseable line(s) in the pending read set (first at ${location}); refusing to advance the high-water mark`;
    const errors = [{ seq: firstPendingSeq, method: "outbox.parse", error }];
    const diagnostics = buildOutboxDrainDiagnostics({
      attemptedAt,
      completedAt: attemptedAt,
      classification: "replay-deferred",
      ackedSeq: initialState.lastPushedSeq,
      pushed: 0,
      skipped: 0,
      pendingBefore,
      pendingBeforeEstimateKind: pendingEstimateKind(pendingBeforeEstimate),
      pendingAfter: pendingBefore,
      pendingAfterEstimateKind: pendingEstimateKind(pendingBeforeEstimate),
      dlqBefore,
      dlqAfter: dlqBefore,
      flushBatchSize: maxRecordsPerFlush,
      firstBlocked: {
        seq: firstPendingSeq,
        method: "outbox.parse",
        error,
        classification: "replay-retryable"
      },
      errors
    });
    writeSyncState(dir, {
      ...initialState,
      heartbeatAt: attemptedAt,
      outboxDrain: diagnostics,
      lastDrainAttemptAt: attemptedAt
    });
    return { pushed: 0, skipped: 0, lastSeq: initialState.lastPushedSeq, deferred: true, errors };
  }
  if (records.length === 0) {
    const unreadablePending = pendingBefore > 0;
    const firstPendingSeq = initialState.lastPushedSeq + 1;
    const unreadableError = unreadablePending
      ? `Outbox sequence state reports ${pendingBefore} pending record(s), but no parseable record is readable after seq ${initialState.lastPushedSeq}`
      : undefined;
    const errors = unreadableError
      ? [{ seq: firstPendingSeq, method: "outbox.read", error: unreadableError }]
      : [];
    const diagnostics = buildOutboxDrainDiagnostics({
      attemptedAt,
      completedAt: attemptedAt,
      classification: unreadablePending ? "replay-deferred" : "empty",
      ackedSeq: initialState.lastPushedSeq,
      pushed: 0,
      skipped: 0,
      pendingBefore,
      pendingBeforeEstimateKind: pendingEstimateKind(pendingBeforeEstimate),
      pendingAfter: pendingBefore,
      pendingAfterEstimateKind: pendingEstimateKind(pendingBeforeEstimate),
      dlqBefore,
      dlqAfter: dlqBefore,
      flushBatchSize: maxRecordsPerFlush,
      firstBlocked: unreadableError
        ? {
            seq: firstPendingSeq,
            method: "outbox.read",
            error: unreadableError,
            classification: "replay-retryable"
          }
        : undefined,
      errors
    });
    writeSyncState(dir, {
      ...initialState,
      heartbeatAt: attemptedAt,
      outboxDrain: diagnostics,
      lastDrainAttemptAt: attemptedAt
    });
    return {
      pushed: 0,
      skipped: 0,
      lastSeq: initialState.lastPushedSeq,
      deferred: unreadablePending,
      errors
    };
  }
  const seen = new Set(initialState.pushedKeys);
  const errors: DrainOutboxResult["errors"] = [];
  const callable = target as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  let pushed = 0;
  let skipped = 0;
  const skippedByReason: OutboxDrainSkipCounts = {};
  let checkpointState = initialState;
  let deferred = false;
  let budgetDeferred = false;
  const isCancellation = (error?: unknown): boolean => {
    const canceled = Boolean(options.signal?.aborted || (error !== undefined && options.isFlushCancellation?.(error)));
    if (canceled) budgetDeferred = true;
    return canceled;
  };
  let firstBlocked: OutboxDrainDiagnostics["firstBlocked"] | undefined;
  for (let batchStart = 0; batchStart < records.length;) {
    if (isCancellation()) { deferred = true; break; }
    if (isIsolatableMemoryAdd(records, batchStart, seen)) {
      const isolated = await drainIsolatedMemoryAdd({
        dir,
        target,
        record: records[batchStart]!,
        flush,
        flushTimeoutMs,
        seen,
        checkpointState,
        attemptedAt,
        errors,
        isCancellation,
        onAcknowledgedPrefix: options.onAcknowledgedPrefix
      });
      checkpointState = isolated.checkpointState;
      pushed += isolated.pushed;
      skipped += isolated.skipped;
      if (isolated.deferred) {
        firstBlocked = isolated.firstBlocked;
        deferred = true;
        break;
      }
      batchStart += 1;
      continue;
    }
    let batchEnd = Math.min(batchStart + maxRecordsPerFlush, records.length);
    // A queued memory ADD never joins a shared batch: end this batch before it.
    for (let index = batchStart + 1; index < batchEnd; index += 1) {
      if (isIsolatableMemoryAdd(records, index, seen)) {
        batchEnd = index;
        break;
      }
    }
    const boundarySeq = records[batchEnd - 1]!.seq;
    // A legacy crash may have produced twin records with one seq. Flush and
    // checkpoint that group atomically so compaction cannot delete an unflushed twin.
    while (batchEnd < records.length && records[batchEnd]!.seq === boundarySeq) batchEnd += 1;
    const batch = records.slice(batchStart, batchEnd);
    const batchKeys: string[] = [];
    const batchDeadLetters: PendingOutboxDeadLetter[] = [];
    let batchPushed = 0;
    let batchSkipped = 0;
    let batchAckedThrough = checkpointState.lastPushedSeq;
    let replayDeferred = false;
    let replayBlockedSeq: number | undefined;

    for (const record of batch) {
      if (options.signal?.aborted) break;
      const replayKey = outboxReplayKey(record);
      if (seen.has(replayKey)) {
        batchSkipped += 1;
        batchAckedThrough = record.seq;
        continue;
      }
      if (record.method === OUTBOX_TRIAGE_TOMBSTONE_METHOD) {
        batchSkipped += 1;
        batchAckedThrough = record.seq;
        continue;
      }
      const fn = outboxReplayHandler(record, callable);
      if (typeof fn !== "function") {
        const error = `No replay handler for ${record.method}`;
        batchDeadLetters.push({ record, errorKind: "unknown-method", error });
        errors.push({ seq: record.seq, method: record.method, error });
        batchSkipped += 1;
        batchAckedThrough = record.seq;
        continue;
      }
      try {
        await fn.apply(target, replayArgsForRecord(record));
        seen.add(replayKey);
        batchKeys.push(replayKey);
        batchPushed += 1;
        batchAckedThrough = record.seq;
      } catch (error) {
        if (options.signal?.aborted) break;
        const message = outboxErrorMessage(error);
        errors.push({ seq: record.seq, method: record.method, error: message });
        if (isRetryableOutboxError(error)) {
          const retryEntry = recordOutboxRetryFailure(dir, {
            seq: record.seq,
            operationId: record.operationId,
            key: replayKey,
            method: record.method,
            classification: "replay-retryable",
            error: message,
            at: attemptedAt
          });
          if (retryEntry.dispatched !== false && retryEntry.attempts >= MAX_OUTBOX_REPLAY_ATTEMPTS) {
            batchDeadLetters.push({
              record,
              errorKind: "attempts-exhausted",
              error: `${message} (gave up after ${retryEntry.attempts} attempts)`
            });
            batchSkipped += 1;
            batchAckedThrough = record.seq;
            continue;
          }
          firstBlocked = {
            seq: retryEntry.seq,
            method: retryEntry.method,
            error: retryEntry.lastError,
            classification: retryEntry.classification,
            attempts: retryEntry.attempts
          };
          replayDeferred = true;
          replayBlockedSeq = record.seq;
          break;
        }
        batchDeadLetters.push({ record, errorKind: "permanent", error });
        batchSkipped += 1;
        batchAckedThrough = record.seq;
      }
    }

    try {
      if (options.signal?.aborted) throw options.signal.reason;
      if (flush && batchPushed > 0) await flushOutboxBatchWithDeadline(target, flush, flushTimeoutMs);
    } catch (error) {
      if (options.signal?.aborted || options.isFlushCancellation?.(error)) {
        const completedAt = new Date().toISOString();
        const pendingAfterEstimate = pendingOutboxEstimate(dir, checkpointState.lastPushedSeq, maxRecordsPerDrain + 1);
        writeSyncState(dir, {
          ...checkpointState,
          heartbeatAt: completedAt,
          lastDrainAttemptAt: attemptedAt,
          outboxDrain: buildOutboxDrainDiagnostics({
            attemptedAt, completedAt, classification: "budget-deferred",
            ackedSeq: checkpointState.lastPushedSeq, pushed, skipped, skippedByReason,
            pendingBefore, pendingBeforeEstimateKind: pendingEstimateKind(pendingBeforeEstimate),
            pendingAfter: pendingAfterEstimate.count, pendingAfterEstimateKind: pendingEstimateKind(pendingAfterEstimate),
            dlqBefore, dlqAfter: countAlarmingDeadLetters(dir), errors,
            flushBatchSize: maxRecordsPerFlush,
            consecutiveSuccesses: checkpointState.outboxDrain?.consecutiveSuccesses ?? 0
          })
        });
        return { pushed, skipped, skippedByReason, lastSeq: checkpointState.lastPushedSeq, deferred: true, errors };
      }
      // A batch-level flush failure names no single record, so the retry ledger is the only
      // place its attempts accumulate. Once the budget is spent, stop re-deferring the same
      // batch forever and fall into the isolation pass: replaying one record at a time turns
      // an opaque stuck batch into per-record outcomes (push, or a quarantined offender).
      const flushRetryAttempts = flush && !isPermanentFlushOutboxError(error) && !isSupabasePreDispatchError(error)
        ? recordOutboxRetryFailure(dir, {
          seq: batchAckedThrough,
          key: `flush:${checkpointState.lastPushedSeq}->${batchAckedThrough}`,
          method: "flush",
          classification: "flush",
          error: outboxErrorMessage(error),
          at: attemptedAt
        }).attempts
        : 0;
      if (flush && (isPermanentFlushOutboxError(error) || flushRetryAttempts >= MAX_OUTBOX_REPLAY_ATTEMPTS)) {
        // A Supabase flush reports only the batch-level failure. Replay that failed
        // batch one record at a time to quarantine the permanent offender without
        // sacrificing good neighbors. Remove optimistic batch keys first so the
        // isolation pass re-enqueues them on the long-lived target store.
        for (const key of batchKeys) seen.delete(key);
        const isolated = await isolatePermanentFlushBatch({
          dir,
          target,
          callable,
          batch,
          flush,
          flushTimeoutMs,
          seen,
          ackedThrough: checkpointState.lastPushedSeq,
          attemptedAt,
          isCancellation
        });
        batchKeys.splice(0, batchKeys.length, ...isolated.batchKeys);
        batchDeadLetters.splice(0, batchDeadLetters.length, ...isolated.batchDeadLetters);
        batchPushed = isolated.batchPushed;
        batchSkipped = isolated.batchSkipped;
        for (const [reason, count] of Object.entries(isolated.skippedByReason)) {
          const typedReason = reason as OutboxDrainSkipReason;
          skippedByReason[typedReason] = (skippedByReason[typedReason] ?? 0) + (count ?? 0);
        }
        batchAckedThrough = isolated.batchAckedThrough;
        replayDeferred = isolated.replayDeferred;
        replayBlockedSeq = isolated.replayBlockedSeq;
        firstBlocked = isolated.firstBlocked;
        errors.push(...isolated.errors);
      } else {
        const message = outboxErrorMessage(error);
        const nextFlushBatchSize = Math.max(
          1,
          Math.floor(Math.min(batch.length, maxRecordsPerFlush) / 2)
        );
        errors.push({ seq: batchAckedThrough, method: "flush", error: message });
        firstBlocked = {
          seq: batchAckedThrough,
          method: "flush",
          error: message,
          classification: "flush",
          attempts: flushRetryAttempts
        };
        const completedAt = new Date().toISOString();
        const pendingAfterEstimate = pendingOutboxEstimate(dir, checkpointState.lastPushedSeq, maxRecordsPerDrain + 1);
        const diagnostics = buildOutboxDrainDiagnostics({
          attemptedAt,
          completedAt,
          classification: "flush-deferred",
          ackedSeq: checkpointState.lastPushedSeq,
          pushed,
          skipped: skipped + batchSkipped,
          skippedByReason,
          pendingBefore,
          pendingBeforeEstimateKind: pendingEstimateKind(pendingBeforeEstimate),
          pendingAfter: pendingAfterEstimate.count,
          pendingAfterEstimateKind: pendingEstimateKind(pendingAfterEstimate),
          dlqBefore,
          dlqAfter: countAlarmingDeadLetters(dir),
          flushBatchSize: nextFlushBatchSize,
          consecutiveSuccesses: 0,
          firstBlocked,
          errors
        });
        const deferredState: MirrorSyncState = {
          ...checkpointState,
          heartbeatAt: completedAt,
          outboxDrain: diagnostics,
          lastDrainAttemptAt: attemptedAt
        };
        writeSyncState(dir, deferredState);
        compactOutboxAfterDrain(dir, deferredState);
        clearOutboxRetryEntriesThrough(dir, checkpointState.lastPushedSeq);
        return {
          pushed,
          skipped: skipped + batchSkipped,
          skippedByReason,
          lastSeq: checkpointState.lastPushedSeq,
          deferred: true,
          errors
        };
      }
    }

    // A retryable member leaves its whole seq group pending. Persist successful
    // replay keys, but do not advance the HWM or emit same-seq DLQs until every
    // twin is terminal; the next tick skips the flushed prefix by key.
    const durableDeadLetters = replayBlockedSeq === undefined
      ? batchDeadLetters
      : batchDeadLetters.filter((pending) => pending.record.seq < replayBlockedSeq);
    for (const pending of durableDeadLetters) {
      appendOutboxDeadLetter(dir, pending.record, pending.errorKind, pending.error);
      if (pending.flushLevel) {
        process.stderr.write(
          `[serai] mirror outbox quarantined ${pending.errorKind} flush failure seq=${pending.record.seq} method=${pending.record.method} dlq_count=1\n`
        );
      }
    }
    const deferredDeadLetterCount = batchDeadLetters.length - durableDeadLetters.length;
    const durableBatchSkipped = batchSkipped - deferredDeadLetterCount;
    const durableAckedThrough = replayBlockedSeq === undefined
      ? batchAckedThrough
      : Math.max(
          checkpointState.lastPushedSeq,
          Math.min(batchAckedThrough, replayBlockedSeq - 1)
        );
    // The snapshot refresh happens only after this drain. Preserve every positive
    // carried by the prefix we are about to ACK before the HWM can hide/compact
    // those records; a sidecar failure leaves the old HWM (and source outbox) intact.
    persistDrainedCloseoutEvidence(
      dir,
      batch.filter((record) => record.seq <= durableAckedThrough),
      {
        previousAckedSeq: checkpointState.lastPushedSeq,
        ackedThroughSeq: durableAckedThrough,
        deadLetterSeqs: new Set(durableDeadLetters.map((pending) => pending.record.seq))
      }
    );
    pushed += batchPushed;
    skipped += durableBatchSkipped;
    const checkpointedAt = new Date().toISOString();
    const madeProgress = durableAckedThrough > checkpointState.lastPushedSeq || batchPushed > 0 || durableBatchSkipped > 0;
    // Publish a flushed prefix before advancing the local HWM. If publication fails, the
    // outbox remains replayable; if a later batch defers, callers still retain this safe prefix.
    if (errors.length === 0 && durableAckedThrough > checkpointState.lastPushedSeq) {
      await options.onAcknowledgedPrefix?.(durableAckedThrough);
    }
    checkpointState = {
      ...checkpointState,
      lastPushedSeq: durableAckedThrough,
      pushedKeys: [...checkpointState.pushedKeys, ...batchKeys].slice(-MAX_PUSHED_KEYS),
      lastSyncedAt: checkpointedAt,
      heartbeatAt: checkpointedAt,
      lastDrainAttemptAt: attemptedAt,
      lastDrainProgressAt: madeProgress ? checkpointedAt : checkpointState.lastDrainProgressAt
    };
    // This per-batch durable write is the livelock fix: a later flush failure
    // cannot make the next daemon tick replay an already-flushed prefix.
    writeSyncState(dir, checkpointState);
    if (replayDeferred) {
      deferred = true;
      break;
    }
    batchStart = batchEnd;
  }

  const now = new Date().toISOString();
  const dlqAfter = countAlarmingDeadLetters(dir);
  const pendingAfterEstimate = pendingOutboxEstimate(
    dir,
    checkpointState.lastPushedSeq,
    maxRecordsPerDrain + 1
  );
  const pendingAfter = pendingAfterEstimate.count;
  // Only two exact estimates can prove the backlog did not shrink; a saturated fallback scan
  // reads the same before and after a drain that removed a full budget of records.
  const backlogDidNotShrink = pendingBeforeEstimate.exact && pendingAfterEstimate.exact &&
    pendingAfter > 0 && pendingAfter >= pendingBefore;
  const classification: OutboxDrainClassification = budgetDeferred
    ? "budget-deferred"
    : deferred ? "replay-deferred"
    : errors.length > 0
      ? "completed-with-errors"
      : backlogDidNotShrink
        ? "falling-behind"
      : "success";
  // `falling-behind` is still a clean replay: every flush ACKed, so the adaptive flush batch
  // keeps recovering. Freezing it at a halved floor while writers outpace the drain would
  // deepen the very backlog the classification reports.
  const cleanReplay = classification === "success" || classification === "falling-behind";
  const recoveryCeiling = Math.min(configuredMaxRecordsPerFlush, DEFAULT_MAX_RECORDS_PER_FLUSH);
  const nextFlushBatchSize = cleanReplay
    ? Math.min(recoveryCeiling, Math.max(maxRecordsPerFlush * 2, maxRecordsPerFlush + 1))
    : maxRecordsPerFlush;
  const consecutiveSuccesses = cleanReplay
    ? (initialState.outboxDrain?.consecutiveSuccesses ?? 0) + 1
    : budgetDeferred ? (initialState.outboxDrain?.consecutiveSuccesses ?? 0) : 0;
  const diagnostics = buildOutboxDrainDiagnostics({
    attemptedAt,
    completedAt: now,
    classification,
    ackedSeq: checkpointState.lastPushedSeq,
    pushed,
    skipped,
    skippedByReason,
    pendingBefore,
    pendingBeforeEstimateKind: pendingEstimateKind(pendingBeforeEstimate),
    pendingAfter,
    pendingAfterEstimateKind: pendingEstimateKind(pendingAfterEstimate),
    dlqBefore,
    dlqAfter,
    flushBatchSize: nextFlushBatchSize,
    consecutiveSuccesses,
    firstBlocked,
    errors
  });
  const finalState: MirrorSyncState = {
    ...checkpointState,
    lastSyncedAt: now,
    heartbeatAt: now,
    outboxDrain: diagnostics,
    lastDrainAttemptAt: attemptedAt
  };
  writeSyncState(dir, finalState);
  compactOutboxAfterDrain(dir, finalState);
  clearOutboxRetryEntriesThrough(dir, checkpointState.lastPushedSeq);
  return { pushed, skipped, skippedByReason, lastSeq: checkpointState.lastPushedSeq, deferred, errors };
}

export interface DrainAndPersistResult {
  drained: DrainOutboxResult;
  /** The persisted snapshot header, or undefined when persist was skipped (deferred drain). */
  persisted?: MirrorSnapshotHeader;
}

/**
 * Drain the outbox and persist the mirror snapshot — but ONLY state the backend acknowledged.
 *
 * A clean drain persists the whole replayed dataset. A drain that acknowledged some batches and
 * then deferred persists the snapshot taken at the last acknowledged batch (before any later
 * batch replayed into `target`), so a crash after the drain cannot lose that prefix from the
 * snapshot while its outbox records are already behind the high-water mark. Once any record in
 * the drain errors, no later prefix is published.
 *
 * A deferred drain means the remote `flush()` FAILED. A non-deferred drain with errors can
 * likewise have quarantined a permanent flush poison pill. In both cases
 * {@link drainOutbox} already replayed records into `target`'s in-memory dataset before
 * durability was known, and it does not roll those optimistic mutations back. Persisting
 * that dataset would publish un-flushed or quarantined rows to `snapshot.json` as durable
 * hub state. Skipping the persist leaves the prior snapshot warm so the next tick — or the
 * daemon, which re-pulls authoritative state via `refresh()` before it persists —
 * reconciles instead. Use this wherever a one-shot caller drains then persists; the daemon
 * keeps its own refresh-then-persist cycle.
 */
export async function drainAndPersistMirror(
  dir: string,
  target: HubStore,
  flush: (() => Promise<void>) | undefined,
  scope: MirrorScope,
  options: MirrorSnapshotWriteOptions = {}
): Promise<DrainAndPersistResult> {
  let persisted: MirrorSnapshotHeader | undefined;
  let persistedThroughSeq: number | undefined;
  const persistAcknowledgedPrefix = (lastSeq: number): void => {
    persisted = persistMirrorSnapshot(dir, target.snapshot(), scope, {
      ...options,
      coversOutboxThroughSeq: lastSeq
    });
    persistedThroughSeq = lastSeq;
  };
  const drained = await drainOutbox(dir, target, flush, {
    onAcknowledgedPrefix: persistAcknowledgedPrefix
  });
  if (drained.deferred || drained.errors.length > 0) return { drained, persisted };
  // The target replayed and flushed every record through `drained.lastSeq` before its snapshot.
  // The last acknowledged prefix already is that state when it reached the same seq.
  if (persisted === undefined || persistedThroughSeq !== drained.lastSeq) {
    persisted = persistMirrorSnapshot(dir, target.snapshot(), scope, { ...options, coversOutboxThroughSeq: drained.lastSeq });
  }
  return { drained, persisted };
}

/** Lock path the sync tick single-flights on (`tryWithPathLockAsync`). */
export function syncLockPath(dir: string): string {
  return join(dir, SYNC_LOCK_FILE);
}

/**
 * The snapshot a `MirrorSnapshotStore` boots from, honouring a caller hand-off.
 *
 * A handed-over file is NOT trusted on the caller's word: it goes through the same
 * header gates `loadMirrorSnapshot` applies — `expectedScope`, contract hash,
 * projection/tuning version — plus the same dataset shape check. That is a comparison
 * over an object the caller already parsed, so it costs no read and no parse and the
 * whole point of the hand-off survives; what it buys is that `preloaded` cannot be used
 * (from here or from `createRuntimeStore({ mirrorSnapshot })`) to smuggle a foreign-scope
 * or off-contract dataset past the checks this module enforces everywhere else, and a
 * malformed `dataset` degrades to the documented cold-cache behaviour instead of throwing
 * out of `InMemoryHubStore`.
 *
 * `allowLegacyHeader: false` is the exception, and it is re-read rather than re-checked:
 * a pre-header file loaded permissively comes back carrying a SYNTHESIZED complete header,
 * so no comparison over the handed object can recover its legacy-ness.
 *
 * A rejected hand-off falls back to this store's OWN load rather than booting cold: a
 * caller whose read options disagree with the store's should pay one read, not silently
 * lose a mirror that is sitting on disk and valid under the store's own options.
 */
function resolveSnapshotForStore(
  mirrorDir: string,
  options: MirrorSnapshotStoreOptions
): MirrorSnapshotFile | undefined {
  const handed = options.preloaded;
  if (handed === undefined) return loadMirrorSnapshot(mirrorDir, options);
  // An explicit negative verdict from a caller that read the same file under the same
  // options in this same process; re-reading would only reproduce it.
  if (handed === null) return undefined;
  // The ONE gate a handed header cannot express: `normalizeMirrorSnapshotHeader`
  // SYNTHESIZES a complete header for a pre-header file, so a hand-off produced by a
  // permissive caller is indistinguishable from a current-format one. A store that
  // refuses legacy headers must therefore re-read rather than re-check.
  if (options.allowLegacyHeader === false) return loadMirrorSnapshot(mirrorDir, options);
  if (!handed.dataset || typeof handed.dataset !== "object") return loadMirrorSnapshot(mirrorDir, options);
  const header = normalizeMirrorSnapshotHeader(handed, options);
  if (!header) return loadMirrorSnapshot(mirrorDir, options);
  // Same shape `loadMirrorSnapshot` returns: a normalized header over the caller's dataset,
  // adopted by reference so the hand-off stays a take-ownership transfer, not a copy.
  return { ...header, dataset: handed.dataset };
}

/**
 * Bytes read from the FRONT of `snapshot.json` to recover its header. `persistMirrorSnapshot`
 * serializes `{ ...header, dataset }`, so every header key precedes the multi-MB `dataset`
 * value. If `"dataset"` has not appeared inside this window the layout is not the one this
 * probe understands, and the probe declines rather than guessing (a `"syncedAt"` matched from
 * somewhere inside the dataset would be a wrong answer, not a slow one).
 */
const MIRROR_SNAPSHOT_HEADER_PROBE_BYTES = 8 * 1024;

/**
 * Which generation of `snapshot.json` is on disk, established WITHOUT parsing it.
 *
 * `dev`/`ino`/`size`/`mtimeNs` come from an `fstat` on the very descriptor the header bytes are
 * read through, so the two halves can never describe different files. Publication is `tmp` +
 * `rename` (`writeDurableAtomicMirrorFile`), which always yields a NEW inode; an in-place
 * rewrite would still move `size`/`mtimeNs`. Header fields also verify the expected layout
 * and projection contract. Header equality alone does not identify a publication: the loader
 * must bind a parsed dataset to these file attributes before a handed parse can be reused.
 */
interface MirrorSnapshotGeneration {
  projectionVersion?: number;
  /** Header-only fields for {@link readMirrorSnapshotSyncedAt}; never part of generation identity. */
  schemaVersion?: number;
  tuningVersion?: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  syncedAt: string;
  contractHash: string;
  /** Header-only, never part of generation identity: the carried-forward marker, when present. */
  staleFacets?: MirrorStaleFacet[];
}

// Provenance stays process-local and follows the parsed dataset through normalized header
// wrappers. Caller-created/deserialized hand-offs carry no proof and cannot skip a disk read.
const loadedMirrorSnapshotGenerations = new WeakMap<HubDataset, MirrorSnapshotGeneration>();

function readMirrorSnapshotGeneration(dir: string): MirrorSnapshotGeneration | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, SNAPSHOT_FILE), "r");
    const stats = fstatSync(fd, { bigint: true });
    const probeBytes = stats.size < BigInt(MIRROR_SNAPSHOT_HEADER_PROBE_BYTES)
      ? Number(stats.size)
      : MIRROR_SNAPSHOT_HEADER_PROBE_BYTES;
    const buffer = Buffer.allocUnsafe(probeBytes);
    const read = readSync(fd, buffer, 0, probeBytes, 0);
    const prefix = buffer.toString("utf8", 0, read);
    const datasetAt = prefix.indexOf('"dataset"');
    if (datasetAt < 0) return undefined;
    const header = prefix.slice(0, datasetAt);
    const syncedAt = /"syncedAt"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    const contractHash = /"contractHash"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    if (!syncedAt || !contractHash) return undefined;
    const version = /"projectionVersion"\s*:\s*(\d+)/.exec(header)?.[1];
    const projectionVersion = version === undefined ? undefined : Number(version);
    const schema = /"schemaVersion"\s*:\s*(\d+)/.exec(header)?.[1];
    const tuningVersion = /"tuningVersion"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    // Same verdict as the full load: a marker that is present but malformed is no generation at all.
    const staleFacetsJson = probeMirrorStaleFacetsJson(header);
    if (staleFacetsJson === null) return undefined;
    const marker = staleFacetsJson === undefined ? {} : readMirrorStaleFacetsMarker(JSON.parse(staleFacetsJson));
    if (!marker) return undefined;
    const staleFacets = marker.facets;
    return {
      projectionVersion,
      ...(schema === undefined ? {} : { schemaVersion: Number(schema) }),
      ...(tuningVersion === undefined ? {} : { tuningVersion }),
      ...(staleFacets ? { staleFacets } : {}),
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeNs: stats.mtimeNs,
      syncedAt,
      contractHash
    };
  } catch {
    // Absent, unreadable or short file: no generation to speak of, so no reuse.
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * `syncedAt` of the snapshot on disk, read from the fixed header probe only. The multi-MB
 * dataset is never read or parsed.
 *
 * Liveness and staleness checks must use this instead of `loadMirrorSnapshot(dir)?.syncedAt`.
 * The sync daemon's 30 s heartbeat parsed the whole 54.7 MB `snapshot.json` just to read this
 * timestamp, allocating 1.3-1.5 GB every 200-240 s (syncbloat-0923). It accepts what
 * `loadMirrorSnapshot` accepts for a complete header: the current schema and projection version,
 * and a contract hash that matches the header's own tuning version. A `syncedAt` that is not a
 * parseable date also reads as absent. Anything rejected reads as absent, so callers keep their
 * existing fallback; before this, a non-date `syncedAt` made the heartbeat skip its stale check
 * entirely (syncbloat-0923 review F5).
 */
export function readMirrorSnapshotSyncedAt(dir: string): string | undefined {
  return acceptedMirrorSnapshotHeaderProbe(dir)?.syncedAt;
}

/**
 * The header's `staleFacets` marker from the same fixed probe, with the same acceptance as
 * {@link readMirrorSnapshotSyncedAt}; `[]` when the snapshot is absent, rejected or unmarked. The sync
 * daemon asks this every cycle, so it must not parse the dataset (REFRESH-TIMEOUT-0925 review F1).
 */
export function readMirrorSnapshotStaleFacets(dir: string): MirrorStaleFacet[] {
  return acceptedMirrorSnapshotHeaderProbe(dir)?.staleFacets ?? [];
}

function acceptedMirrorSnapshotHeaderProbe(dir: string): MirrorSnapshotGeneration | undefined {
  const generation = readMirrorSnapshotGeneration(dir);
  if (!generation || generation.schemaVersion !== MIRROR_SCHEMA_VERSION) return undefined;
  const { projectionVersion, tuningVersion } = generation;
  if (projectionVersion !== MIRROR_PROJECTION_VERSION || !tuningVersion) return undefined;
  if (generation.contractHash !== mirrorSnapshotContractHash({ projectionVersion, tuningVersion })) return undefined;
  return Number.isFinite(Date.parse(generation.syncedAt)) ? generation : undefined;
}

function sameMirrorSnapshotGeneration(
  adopted: MirrorSnapshotGeneration | undefined,
  current: MirrorSnapshotGeneration | undefined
): boolean {
  if (!adopted || !current) return false;
  return adopted.dev === current.dev
    && adopted.ino === current.ino
    && adopted.size === current.size
    && adopted.mtimeNs === current.mtimeNs
    && adopted.syncedAt === current.syncedAt
    && adopted.contractHash === current.contractHash;
}

/** Row counts of exactly the four collections `resolveSessionCloseoutEvidence` consults. */
interface CloseoutEvidenceRowCounts {
  hookEvents: number;
  skillOutcomeEvents: number;
  scratchpadNotes: number;
  receipts: number;
}

function closeoutEvidenceRowCounts(dataset: HubDataset): CloseoutEvidenceRowCounts {
  return {
    hookEvents: dataset.hookEvents.length,
    skillOutcomeEvents: dataset.skillOutcomeEvents.length,
    scratchpadNotes: dataset.scratchpadNotes.length,
    receipts: dataset.receipts.length
  };
}

function sameCloseoutEvidenceRowCounts(a: CloseoutEvidenceRowCounts, b: CloseoutEvidenceRowCounts): boolean {
  return a.hookEvents === b.hookEvents
    && a.skillOutcomeEvents === b.skillOutcomeEvents
    && a.scratchpadNotes === b.scratchpadNotes
    && a.receipts === b.receipts;
}

function outboxFileStateKey(path: string): string {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return "-";
  }
}

/**
 * The exact on-disk state a pending-outbox read depends on: the directory's real path, the HWM
 * the read starts after, and the identity, size and change times of the legacy outbox file and of
 * every segment. An append, rotation, spill, compaction or HWM advance changes it.
 */
function pendingOutboxStateKey(dir: string, afterSeq: number): string {
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    realDir = dir;
  }
  const files = [`${OUTBOX_FILE}=${outboxFileStateKey(join(dir, OUTBOX_FILE))}`];
  for (const segment of listOutboxSegments(dir)) files.push(`${segment.file}=${outboxFileStateKey(segment.path)}`);
  return JSON.stringify([realDir, afterSeq, files]);
}

/** The `snapshot.json` generation a store adopted, plus the shape that parse had at adoption. */
interface AdoptedMirrorSnapshot {
  scope: MirrorScope;
  generation: MirrorSnapshotGeneration;
  rowCounts: CloseoutEvidenceRowCounts;
}

/**
 * Hook-path store. Boots warm from `snapshot.json` (sync, network-free reads via
 * the inherited InMemoryHubStore) and routes the audit writes a hook emits to
 * `outbox.jsonl`. It deliberately implements NEITHER `getContextAsync` NOR
 * `refresh` NOR `flush`, so `getRuntimeContext` falls to the sync `getContext`,
 * `hydrateRuntimeStore` is a no-op, and `flushRuntimeStore` never round-trips —
 * the hot path does zero network I/O.
 */
export class MirrorSnapshotStore extends InMemoryHubStore {
  override readonly capabilities: StoreBackendCapabilities = {
    backendKind: "mirror",
    approvalReservationAtomicity: "process-local",
    workflowClaimAtomicity: "process-local",
    triggerDispatchAtomicity: "process-local"
  };

  private readonly mirrorDir: string;
  /** Header time from the exact snapshot that seeded this process. */
  readonly mirrorSyncedAt?: string;
  /** Facets carried forward from an older generation; status must not claim they are fresh. */
  readonly mirrorStaleFacets?: readonly MirrorStaleFacet[];
  /**
   * The on-disk generation `this.dataset` came from, when that is provable. Undefined whenever
   * it is not (cold boot, rejected snapshot, a hand-off older than the file, a legacy header),
   * and every reuse decision below reads it as "no reuse".
   */
  private readonly adoptedSnapshot?: AdoptedMirrorSnapshot;
  private readonly adoptedApprovals = this.dataset.approvals;
  private readonly adoptedApprovalsLength = this.adoptedApprovals.length;
  private readonly adoptedApprovalsFingerprint = sha256(JSON.stringify(this.adoptedApprovals));
  private pendingOutbox = 0;
  private outboxCaptureDepth = 0;
  /** Review F6: the last peer generation parsed for a closeout read; see loadCurrentGenerationForCloseout. */
  private closeoutGenerationParse: MirrorSnapshotFile | undefined;
  /** C-OPT-pending-scan-memo: the last pending-outbox parse and the on-disk state it was keyed on. */
  private pendingOutboxScan: { key: string; records: OutboxRecord[] } | undefined;

  constructor(seed: HubDataset, mirrorDir: string, options: MirrorSnapshotStoreOptions = {}) {
    // `preloaded` is a caller hand-off of the SAME load this constructor would perform
    // (see MirrorSnapshotStoreOptions.preloaded): adopting it — including its negative
    // result — collapses the hook path's validate-then-construct double parse into one read.
    //
    const resolved = resolveSnapshotForStore(mirrorDir, options);
    // The snapshot is writable local input. One whose collection is present but not an array
    // is a corrupt cache, not a dataset: boot cold, exactly as for a rejected header, so the
    // callers that compare `mirrorSyncedAt` fall back to the durable store instead of this
    // constructor throwing, or of a reader crashing on the collection later.
    const loaded = resolved && malformedHubDatasetCollection(resolved.dataset) === undefined
      ? resolved
      : undefined;
    // A snapshot loaded here is freshly parsed JSON (unshared) and a validated hand-off is
    // a take-ownership transfer, so clone:false is safe either way; fall back to the
    // caller's seed (an empty dataset) when the cache is cold.
    super(loaded?.dataset ?? seed, loaded ? { clone: false } : options);
    this.mirrorDir = mirrorDir;
    this.mirrorSyncedAt = loaded?.syncedAt;
    this.mirrorStaleFacets = loaded?.staleFacets;
    // Only the loader can bind a parse to a file generation. Construction-time header equality
    // cannot prove a hand-off is current: two atomic publications may share a millisecond.
    const generation = loaded && loadedMirrorSnapshotGenerations.get(loaded.dataset);
    this.adoptedSnapshot =
      loaded && generation && generation.syncedAt === loaded.syncedAt && generation.contractHash === loaded.contractHash
        ? { scope: { ...loaded.scope }, generation, rowCounts: closeoutEvidenceRowCounts(this.dataset) }
        : undefined;
    this.installOutboxCapture();
  }

  /** Return disk-equivalent adopted approval rows and their actual refresh time while generation and content match. */
  adoptedMirrorApprovals(expectedScope: MirrorScope): { approvals: HubDataset["approvals"]; syncedAt: string } | undefined {
    const adopted = this.adoptedSnapshot;
    if (!adopted || !scopesMatch(adopted.scope, expectedScope) || !this.adoptedGenerationStillOnDisk()) return undefined;
    if (this.dataset.approvals !== this.adoptedApprovals || this.adoptedApprovals.length !== this.adoptedApprovalsLength) return undefined;
    if (sha256(JSON.stringify(this.adoptedApprovals)) !== this.adoptedApprovalsFingerprint) return undefined;
    const publishedAt = adopted.generation.syncedAt;
    const approvalsSince = adopted.generation.staleFacets?.find(({ facet }) => facet === "approvals")?.since;
    // The older of the two: a marker newer than its own snapshot must not freshen carried rows.
    // The marker is compared as the strict instant the loader admitted. The publication time
    // keeps the loader's own lenient rule; a marker that is somehow not an instant is never used.
    const sinceMs = approvalsSince === undefined ? null : isoInstantToEpochMs(approvalsSince);
    const carriedEarlier = approvalsSince !== undefined && sinceMs !== null && sinceMs < Date.parse(publishedAt);
    return { approvals: this.adoptedApprovals, syncedAt: carriedEarlier ? approvalsSince : publishedAt };
  }

  /** True once this process has appended at least one record awaiting a drain. */
  hasPendingOutbox(): boolean {
    return this.pendingOutbox > 0;
  }

  /**
   * Mirror-first memory ADD (default-off SERAI_CLI_MIRROR_FIRST_WRITES). Journals the intent
   * ONLY when the governed invoke would execute it without an approval against this
   * projection; otherwise it journals nothing and answers `queued: false`, and the caller takes
   * today's live governed invoke (which may still return needs_approval). The journaled intent
   * is the JSON form replay will read, so admission judges exactly what replay re-judges. An
   * outbox append failure throws: the write is neither queued nor applied.
   */
  async queueMemoryAdd(input: QueuedMemoryAdd): Promise<MemoryAddQueueResult> {
    const { evaluateMemoryAddOutboxAdmission } = await import("./memory-outbox.js");
    const intent = JSON.parse(JSON.stringify({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      runId: input.runId,
      approvalId: input.approvalId,
      idempotencyKey: input.idempotencyKey,
      proposal: input.proposal
    })) as QueuedMemoryAdd;
    const admission = evaluateMemoryAddOutboxAdmission(this.dataset, intent);
    if (!admission.admitted) return { queued: false, reason: admission.reason };
    this.recordOutbox(MEMORY_ADD_OUTBOX_METHOD, [intent]);
    return { queued: true, durability: "pending-sync", idempotencyKey: intent.idempotencyKey };
  }

  /**
   * Closeout evidence for one session, read WITHOUT the network.
   *
   * Why this override exists (live re-fire, 2026-08-14): every `hook-*` command — the installed
   * `hub-hook hook-stop --harness` AND a manual `hub hook-stop --json --skillOutcomes ...` — runs on
   * this store, which boots from `snapshot.json` alone and journals its writes to the outbox. So a
   * closeout paid by one hook process was invisible to the next one until the sync daemon happened
   * to drain AND re-persist, and the Stop ratings reminder re-fired on an already-satisfied session
   * every turn in between. Without this override the generic snapshot fallback in
   * readSessionCloseoutSignalsOnStore would also read only the stale snapshot — and would call that
   * `authoritative`.
   *
   * So: union the warm snapshot with both the outbox records this cache has not pushed yet and the
   * positive-only sidecar preserved before the drain HWM advances. Claim authority only for
   * evidence actually FOUND. A lagging cache can prove presence; it can never prove absence, and
   * callers must stay free to look further when it finds nothing.
   */
  async readSessionCloseoutSignals(input: SessionCloseoutEvidenceScope): Promise<SessionCloseoutSignals> {
    const { durableEvidence, currentSnapshotEvidence, pendingEvidence, durableAsks, repairAskCoverageResetAt, currentSnapshotAsks } = withPathLock(
      join(this.mirrorDir, CLOSEOUT_EVIDENCE_FILE),
      () => {
        // Read sidecar -> current snapshot -> pending outbox/HWM as one critical section.
        // Drain checkpoints under this same lock before advancing the HWM outside it, so a reader
        // sees either the old pending record or its new durable positive, never neither.
        const durableEvidence = readDurableCloseoutEvidence(this.mirrorDir, input);
        // FU1 ask markers ride the same union through their own sidecar (review G1).
        const askFile = readMirrorRepairAskEvidence(this.mirrorDir);
        const durableAsks = askFile
          ? askFile.entries
            .filter((entry) => entry.workspaceId === input.workspaceId && entry.sessionId === input.sessionId)
            .flatMap((entry) => entry.slugs)
          : undefined;
        // W-36-10: the second FULL parse of a multi-MB snapshot is owed only when the file is
        // NOT the generation this store already adopted. When it is, `this.dataset` IS that
        // parse (clone:false take-ownership) and `adoptedSnapshotStillOnDisk` has proved the
        // rows this predicate reads are still the rows that parse produced — so reusing it
        // yields byte-identical evidence for one `fstat` plus an 8 KB header probe. The union
        // below, the lock, and the authority rule are untouched.
        const currentSnapshot = this.adoptedSnapshotStillOnDisk()
          ? this.dataset
          : this.loadCurrentGenerationForCloseout()?.dataset;
        const currentSnapshotEvidence = currentSnapshot
          ? resolveSessionCloseoutEvidence(currentSnapshot, input)
          : emptySessionCloseoutEvidence();
        const currentSnapshotAsks = currentSnapshot ? repairAskedSlugsFromHookEvents(currentSnapshot.hookEvents, input) : [];
        const pendingEvidence = this.pendingOutboxCloseoutEvidence(input);
        return {
          durableEvidence,
          currentSnapshotEvidence,
          pendingEvidence,
          durableAsks,
          repairAskCoverageResetAt: askFile?.coverageResetAt,
          currentSnapshotAsks
        };
      }
    );
    const snapshotEvidence = resolveSessionCloseoutEvidence(this.dataset, input);
    const evidence: SessionCloseoutEvidence = {
      blockedMarkerPresent:
        snapshotEvidence.blockedMarkerPresent || currentSnapshotEvidence.blockedMarkerPresent ||
        durableEvidence.blockedMarkerPresent || pendingEvidence.blockedMarkerPresent,
      satisfiedMarkerPresent:
        snapshotEvidence.satisfiedMarkerPresent || currentSnapshotEvidence.satisfiedMarkerPresent ||
        durableEvidence.satisfiedMarkerPresent || pendingEvidence.satisfiedMarkerPresent,
      ratedOutcomesPresent:
        snapshotEvidence.ratedOutcomesPresent || currentSnapshotEvidence.ratedOutcomesPresent ||
        durableEvidence.ratedOutcomesPresent || pendingEvidence.ratedOutcomesPresent,
      ...(snapshotEvidence.testingStageNotePresent === true ||
        currentSnapshotEvidence.testingStageNotePresent === true ||
        durableEvidence.testingStageNotePresent === true ||
        pendingEvidence.testingStageNotePresent === true
        ? { testingStageNotePresent: true as const }
        : {})
    };
    const repairAskedSlugs = [...new Set([
      ...repairAskedSlugsFromHookEvents(this.dataset.hookEvents, input),
      ...currentSnapshotAsks,
      ...(durableAsks ?? []),
      ...pendingEvidence.repairAskedSlugs
    ])].sort();
    // Complete only when every place a peer's ask marker can sit was actually read.
    const repairAskCoverageHeld = durableAsks !== undefined &&
      repairAskCoverageResetAt !== undefined &&
      Date.now() - Date.parse(repairAskCoverageResetAt) < REPAIR_ASK_COVERAGE_RESET_HOLD_MS;
    const repairAskEvidenceComplete = durableAsks !== undefined && pendingEvidence.readable && !repairAskCoverageHeld;
    return {
      authoritative: positiveCloseoutEvidence(evidence),
      ...evidence,
      ...(repairAskedSlugs.length > 0 ? { repairAskedSlugs } : {}),
      ...(repairAskEvidenceComplete ? { repairAskEvidenceComplete: true as const } : {})
    };
  }

  /**
   * LOAD-REGRESSION-0925 F2 — this session's rows the adopted snapshot cannot hold, for the
   * Stop/PreCompact observed-evidence read (`session-closeout-overlay.ts`).
   *
   * The same union as `readSessionCloseoutSignals` above, over the rows that read needs rather
   * than markers: a snapshot generation published after this process adopted its own, the
   * drain-preserved `closeout-session-rows.json`, and the outbox records this cache has not pushed.
   * Read under the evidence lock the drain checkpoints under, so a drained row is always seen in
   * the pending outbox or in the sidecar, never in neither.
   *
   * `complete` needs all of it: a readable sidecar whose seq watermark reaches the drain HWM (so no
   * older build drained past it, review F1) and whose coverage start the snapshot we unioned against
   * has reached, a readable pending outbox, and a known snapshot generation. Anything else answers
   * incomplete and the closeout writes no observed evidence.
   */
  readSessionCloseoutOverlay(scope: SessionCloseoutOverlayScope): SessionCloseoutOverlay {
    return withPathLock(join(this.mirrorDir, CLOSEOUT_EVIDENCE_FILE), () => {
      const rows: SessionCloseoutOverlayRow[] = [];
      const sidecar = readMirrorCloseoutSessionRows(this.mirrorDir);
      let snapshotSyncedAt = this.mirrorSyncedAt;
      if (!this.adoptedGenerationStillOnDisk()) {
        // A peer (the daemon) published a newer generation: it may hold rows the drain has since
        // pruned from the sidecar, so union this session's rows from it.
        const current = this.loadCurrentGenerationForCloseout();
        if (current) {
          rows.push(...sessionCloseoutOverlayRowsFromDataset(current.dataset, scope));
          snapshotSyncedAt = laterIso(snapshotSyncedAt, current.syncedAt);
        }
      }
      for (const entry of sidecar?.entries ?? []) rows.push(entry);
      // One HWM read serves both the pending scan and the watermark check below.
      let pushedSeq: number | undefined;
      try {
        pushedSeq = readSyncState(this.mirrorDir).lastPushedSeq;
        for (const record of this.pendingOutboxRecords(pushedSeq)) {
          const row = sessionCloseoutOverlayRowFromOutboxRecord(record);
          if (row) rows.push(row);
        }
      } catch {
        pushedSeq = undefined;
      }
      // Review F1: every seq the HWM covers must have passed through a drain that wrote the sidecar.
      const complete = sidecar !== undefined &&
        pushedSeq !== undefined &&
        sidecar.carriedThroughSeq >= pushedSeq &&
        snapshotSyncedAt !== undefined &&
        Date.parse(snapshotSyncedAt) >= Date.parse(sidecar.coveredOnceSyncedAt);
      return sessionCloseoutOverlayFromRows(rows, scope, complete);
    });
  }

  /**
   * Review F6: the on-disk snapshot for the closeout reads, parsed at most once per generation.
   * A Stop runs `readSessionCloseoutSignals` and then `readSessionCloseoutOverlay`; when a peer has
   * published since this process adopted its snapshot, each needed a full parse of the same file.
   * Only a parse the loader bound to its generation is kept, and it is reused only while that exact
   * generation (stat identity and header) is still on disk, so a later publication is always read.
   */
  private loadCurrentGenerationForCloseout(): MirrorSnapshotFile | undefined {
    const cached = this.closeoutGenerationParse;
    if (cached) {
      const bound = loadedMirrorSnapshotGenerations.get(cached.dataset);
      if (bound && sameMirrorSnapshotGeneration(bound, readMirrorSnapshotGeneration(this.mirrorDir))) return cached;
    }
    const loaded = loadMirrorSnapshot(this.mirrorDir);
    this.closeoutGenerationParse = loaded && loadedMirrorSnapshotGenerations.has(loaded.dataset) ? loaded : undefined;
    return loaded;
  }

  /** True when `snapshot.json` on disk is still the exact generation this process adopted. */
  private adoptedGenerationStillOnDisk(): boolean {
    const adopted = this.adoptedSnapshot;
    if (!adopted) return false;
    return sameMirrorSnapshotGeneration(adopted.generation, readMirrorSnapshotGeneration(this.mirrorDir));
  }

  /**
   * True when re-reading `snapshot.json` provably cannot yield different closeout evidence than
   * `this.dataset` already carries, which is the ONLY condition under which the second parse may
   * be skipped:
   *
   *   - the file on disk is the exact generation this store adopted — stat identity AND header —
   *     so no peer has published since construction, and
   *   - no row has been appended to (or removed from) any of the four collections
   *     `resolveSessionCloseoutEvidence` consults, so the adopted parse has not diverged into a
   *     superset of the file. Monotonicity is deliberately NOT assumed here:
   *     `deriveCloseoutSessionIdentity` picks the LATEST identity it can see, so a superset can
   *     resolve the A13 fallback differently rather than merely finding more. Diverged => read.
   *
   * Anything unknown (cold boot, rejected snapshot, unreadable or legacy header) answers false,
   * so the fallback is exactly the behaviour that shipped before this optimization.
   */
  private adoptedSnapshotStillOnDisk(): boolean {
    const adopted = this.adoptedSnapshot;
    if (!adopted) return false;
    if (!sameMirrorSnapshotGeneration(adopted.generation, readMirrorSnapshotGeneration(this.mirrorDir))) return false;
    return sameCloseoutEvidenceRowCounts(adopted.rowCounts, closeoutEvidenceRowCounts(this.dataset));
  }

  /**
   * C-OPT-pending-scan-memo — the records journaled after `afterSeq`, parsed at most once per
   * on-disk outbox state. A Stop reads the pending outbox twice, the observed-evidence overlay
   * (`readSessionCloseoutOverlay`) and then the closeout signals (`readSessionCloseoutSignals`),
   * and under a deep backlog each read parsed every pending line. Both callers hold the
   * closeout-evidence lock the drain checkpoints under, and the key is recomputed on every call
   * inside it: any append, segment rotation or spill, compaction, or drain HWM advance changes the
   * key and forces a fresh read. The key is taken BEFORE the read, so an append racing the read can
   * only make the kept parse a superset of the keyed state, and that state cannot recur: every
   * outbox file is append-only under its inode (compaction and maintenance publish a surviving
   * body by rename, never in place), so one inode never holds two different bodies of one size.
   * Change times alone would not prove that, because inode timestamps come from a coarse clock.
   * Callers treat the records as read-only: both project them into fresh rows or primitive
   * verdicts.
   */
  private pendingOutboxRecords(afterSeq: number): OutboxRecord[] {
    const key = pendingOutboxStateKey(this.mirrorDir, afterSeq);
    const cached = this.pendingOutboxScan;
    if (cached && cached.key === key) return cached.records;
    const records = readOutboxRecords(this.mirrorDir, afterSeq);
    this.pendingOutboxScan = { key, records };
    return records;
  }

  /**
   * Replay-free scan of the records this cache has journaled but not yet pushed. Bounded by the
   * drain high-water mark (`lastPushedSeq`), so fully drained segments are skipped by the reader
   * and a healthy daemon keeps this to the active segment. Best-effort: cache I/O must never fail
   * a hook, and an unreadable outbox degrades to "no extra evidence", never to a wrong verdict.
   */
  private pendingOutboxCloseoutEvidence(
    scope: SessionCloseoutEvidenceScope
  ): SessionCloseoutEvidence & { repairAskedSlugs: string[]; readable: boolean } {
    try {
      const records = this.pendingOutboxRecords(readSyncState(this.mirrorDir).lastPushedSeq);
      const hookEvents: HookEventRecord[] = [];
      const skillOutcomeEvents: SkillOutcomeEvent[] = [];
      const scratchpadNotes: HubDataset["scratchpadNotes"] = [];
      for (const record of records) {
        const value = record.args?.[0];
        if (!isRecord(value)) continue;
        if (record.method === "appendHookEvent") hookEvents.push(value as unknown as HookEventRecord);
        else if (record.method === "appendSkillOutcomeEvent") skillOutcomeEvents.push(value as unknown as SkillOutcomeEvent);
        else if (record.method === "appendScratchpadNote") {
          scratchpadNotes.push(value as unknown as HubDataset["scratchpadNotes"][number]);
        } else if (record.method === "intakeScratchpadNote" && isRecord(value.record)) {
          scratchpadNotes.push(value.record as unknown as HubDataset["scratchpadNotes"][number]);
        }
      }
      return {
        ...resolveSessionCloseoutEvidence({ hookEvents, skillOutcomeEvents, scratchpadNotes }, scope),
        repairAskedSlugs: repairAskedSlugsFromHookEvents(hookEvents, scope),
        readable: true
      };
    } catch {
      // No extra closeout evidence, and — for the FU1 ask — no proof that no ask is pending.
      return { ...emptySessionCloseoutEvidence(), repairAskedSlugs: [], readable: false };
    }
  }

  override getContext(input: ContextBundleInput): ContextBundle {
    // Mirror reads power constant-fire hooks. Context artifact persistence on a
    // durable store is useful, but here it turns a read into extra outbox writes
    // per hook. Tool/hook receipts remain captured by the explicit write methods.
    return buildContextBundle(this.dataset, this.resolveStickyLensContextInput(input));
  }

  override async intakeScratchpadNote(
    request: Parameters<InMemoryHubStore["intakeScratchpadNote"]>[0]
  ): ReturnType<InMemoryHubStore["intakeScratchpadNote"]> {
    // The inherited intake calls appendScratchpadNote internally. Suppress that
    // nested wrapper record and journal the composite request only after the
    // in-memory note + occurrence have both resolved successfully.
    this.outboxCaptureDepth += 1;
    try {
      const result = await super.intakeScratchpadNote(request);
      if (this.outboxCaptureDepth === 1) {
        this.recordOutbox("intakeScratchpadNote", [request]);
      }
      return result;
    } finally {
      this.outboxCaptureDepth -= 1;
    }
  }

  private recordOutbox(method: OutboxWriteMethod, args: unknown[]): OutboxRecord {
    let record: OutboxRecord;
    try {
      record = appendOutboxRecord(this.mirrorDir, method, args);
      this.pendingOutbox += 1;
      noteMirrorOutboxCaptured(this.mirrorDir, record.seq);
    } catch (error) {
      noteMirrorOutboxCaptureFailed();
      // The outbox is the durability boundary for hook-originated writes. Reporting
      // success after the append failed would lose the write; surface the failure.
      throw new Error(`Mirror outbox append failed for ${method}: ${outboxErrorMessage(error)}`);
    }
    // FU1: stamp a shown ask into its sidecar now, under the lock the drain checkpoints under, so
    // suppression holds whatever build the sync daemon runs. Only a Stop that showed an ask pays
    // the lock and the durable write; the check before it is pure. Best-effort: the outbox record
    // above is already durable and readers union it, so a failure only falls back to that.
    if (method === "appendHookEvent") {
      const entry = repairAskEntryFromOutboxRecord(record);
      if (entry) {
        try {
          withPathLock(join(this.mirrorDir, CLOSEOUT_EVIDENCE_FILE), () => {
            persistDrainedRepairAsks(this.mirrorDir, [entry]);
          });
        } catch (error) {
          process.stderr.write(
            `[serai] mirror repair-ask sidecar write failed (${outboxErrorMessage(error)}); ` +
              "the durable outbox record remains available\n"
          );
        }
      }
    }
    return record;
  }

  // Wrap the inherited audit-write methods in place (rather than restating each
  // typed signature) so every queued write goes through one capture path and the
  // declared HubStore types at call sites stay intact. Observation delivery stages the durable
  // outbox record first; the remaining legacy wrappers append after their in-memory operation.
  private installOutboxCapture(): void {
    const self = this as unknown as Record<string, unknown>;
    for (const method of OUTBOX_CAPTURE_METHODS) {
      const original = self[method];
      if (typeof original !== "function") continue; // optional methods may be absent on the base
      const inner = (original as (...args: unknown[]) => unknown).bind(this);
      self[method] = (...args: unknown[]): unknown => {
        this.outboxCaptureDepth += 1;
        try {
          if (this.outboxCaptureDepth === 1 && method === "appendSkillForgeObservation") {
            const observation = args[0] as SkillForgeObservation;
            // Pending-only admission: journal without calling the inherited coalescer. The
            // Supabase repository never persists PostToolUse embeddings; journal that same
            // vector-free projection for replay to any runtime store, while preserving
            // the caller's observation.
            let journaled = observation;
            if (!persistsSkillForgeObservationEmbedding(observation.eventName)) {
              const { embedding: _embedding, embeddingProvenance: _provenance, mintInputHash: _mintHash, ...persisted } = observation;
              journaled = persisted;
            }
            assertSkillForgeObservationAdmission(journaled);
            this.recordOutbox(method, [journaled, ...args.slice(1)]);
            return observation;
          }
          const result = inner(...args);
          if (this.outboxCaptureDepth === 1) {
            // Observation durability is delivery-ledger based. Capture the ORIGINAL arguments,
            // even when the in-memory store returned a coalesced canonical projection, so retry
            // and restart preserve the producer source id and the full admitted provenance.
            this.recordOutbox(method, args);
          }
          return result;
        } finally {
          this.outboxCaptureDepth -= 1;
        }
      };
    }
  }
}
