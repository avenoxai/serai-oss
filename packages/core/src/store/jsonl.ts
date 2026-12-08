import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, truncateSync } from "node:fs";
import { dirname } from "node:path";
import type { BenchExperimentEventRecord, BenchTraceDecisionKind, BenchTraceRecord } from "../bench-trace/index.js";
import type { LatencySpanQuery, LatencySpanRecord } from "../latency/index.js";
import {
  activeWorkspaceTuningOverride,
  listWorkspaceTuningOverridesFromRecords,
  type ActivateWorkspaceTuningOverrideInput,
  type ListWorkspaceTuningOverridesInput,
  type ProposeWorkspaceTuningOverrideInput,
  type WorkspaceTuningOverrideRecord
} from "../tuning/index.js";
import { stableJson } from "../ids.js";
import type { HubActor, HubDataset, MemoryRecord, ToolCallReceipt, UUID } from "../types.js";
import type { StoreBackendCapabilities } from "../contracts/backend-capabilities.js";
import { EventSourcedHubStore } from "./event-sourced.js";
import { recomputeReceiptHash } from "./internal.js";
import { filterBenchExperimentEvents, filterBenchLatencySpans, filterBenchTraces } from "./bench-filters.js";
import { readBenchJsonlRecords, readJsonlContent, readLatestJsonlRecords, repairJsonlTail } from "./jsonl-helpers.js";
import type { StoreEvent } from "./jsonl-events.js";
import { withPathLock as withSharedPathLock } from "./file-lock.js";

// The journal and its sidecars hold receipts, memories and token hashes. A directory this store
// creates is owner-only (0700) and a file it creates is owner-only (0600). Both modes apply at
// creation only: a directory or file that already exists keeps whatever mode its owner gave it.
const OWNER_ONLY_FILE = { mode: 0o600 } as const;

function ensureOwnerOnlyDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}

// Top-level receipt fields a journal writer before 2026-06-20 could hold as present-but-undefined
// when it signed: the caller's optional fields spread through createReceipt, and the chain fields
// appendReceipt always set (a ledger's first receipt carried `previousReceiptHash: undefined`).
const PRE_CANONICAL_JSON_OPTIONAL_FIELDS = [
  "projectId",
  "sessionId",
  "outputHash",
  "approvalId",
  "idempotencyKey",
  "requestHash",
  "sequence",
  "completedAt",
  "previousReceiptHash",
  "safeSummary",
  "metadata"
] as const;

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// The old quick-pretool emitter always included these optional metadata fields.
const PRE_CANONICAL_HOOK_FIELDS = [
  "recommendedCategory", "advisoryRecommendation", "requiredAction", "toolInputHash"
] as const;

function historicalReceiptVerifies(hashable: Record<string, unknown>, expected: string): boolean {
  const metadata = hashable.metadata as Record<string, unknown> | undefined;
  const restoredHookFields = metadata?.auditRoute === "harness.quick_pretool"
    ? PRE_CANONICAL_HOOK_FIELDS.filter((key) => !Object.hasOwn(metadata, key))
    : [];
  const historical = restoredHookFields.length > 0
    ? { ...hashable, metadata: { ...Object.fromEntries(restoredHookFields.map((key) => [key, undefined])), ...metadata } }
    : hashable;
  const absent = PRE_CANONICAL_JSON_OPTIONAL_FIELDS.filter((key) => !Object.hasOwn(historical, key));
  let choices = absent.length;
  type Renderer = (mask: number) => string;
  const render = (value: unknown): Renderer => {
    if (value === null || typeof value !== "object") {
      const text = JSON.stringify(value) ?? "undefined";
      return () => text;
    }
    if (Array.isArray(value)) {
      const children = value.map((item): Renderer => {
        // A singleton undefined signed as [] and is indistinguishable from an empty
        // array. It needs explicit recovery, never automatic acceptance.
        if (item !== null || value.length === 1) return render(item);
        // JSON persisted both a null and an undefined element as null. The old signer
        // rendered undefined as an empty element; preserve every other array element.
        const bit = choices++;
        return (mask) => mask & (1 << bit) ? "" : "null";
      });
      return (mask) => `[${children.map((child) => child(mask)).join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const children = Object.keys(record).sort().map((key) => [JSON.stringify(key), render(record[key])] as const);
    return (mask) => `{${children.map(([key, child]) => `${key}:${child(mask)}`).join(",")}}`;
  };
  const members = Object.entries(historical).map(([key, value]) => [key, render(value)] as const);
  absent.forEach((key, bit) => members.push([key, (mask) => mask & (1 << bit) ? "undefined" : ""]));
  members.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  // Never turn a malformed journal into unbounded exponential work. Known historical
  // hook shapes fit this budget; unrecoverable shapes require an explicit recovery.
  if (choices > 16) return false;
  for (let mask = 0; mask < 2 ** choices; mask += 1) {
    // The old signer collapses [undefined] and [] to the same bytes. Require an
    // undefined OBJECT field as proof of a historical signature; without that
    // proof, accepting an array reconstruction could accept a changed modern line.
    if (restoredHookFields.length === 0 && (mask & ((1 << absent.length) - 1)) === 0) continue;
    const text = `{${members.flatMap(([key, child]) => {
      const value = child(mask);
      return value === "" ? [] : [`${JSON.stringify(key)}:${value}`];
    }).join(",")}}`;
    if (sha256Text(text) === expected) return true;
  }
  return false;
}

/**
 * True when a journaled receipt carries the hash its writer computed over exactly this content.
 * The writer has signed in three forms over time, and a line written by any of them verifies:
 * - since 2026-09-21: the canonical receipt hash (both timestamps in one canonical UTC spelling);
 * - 2026-06-20 to 2026-09-21: the same canonical JSON over the timestamps as written;
 * - before 2026-06-20: as above, but the serializer also rendered a field that was present with
 *   no value as `"field":undefined`. A JSON line cannot carry such a field, so each combination of
 *   the optional fields the line does not hold is tried. An undefined field carries no content,
 *   so a match still proves every value on the line is the one that was signed.
 * Historical quick-pretool metadata and undefined array elements are also reconstructed within
 * a fixed search budget. Only a byte-exact match to the original hash permits replay.
 * Every writer has stamped a receipt hash on every receipt line, so a line without one is refused.
 */
function journaledReceiptVerifies(record: unknown): boolean {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return false;
  const receipt = record as ToolCallReceipt;
  const expected = receipt.receiptHash;
  if (typeof expected !== "string" || expected.length === 0) return false;
  if (typeof receipt.startedAt === "string" && recomputeReceiptHash(receipt).receiptHash === expected) return true;

  const { receiptHash: _receiptHash, ...hashable } = receipt as unknown as Record<string, unknown>;
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(hashable)) entries.set(key, stableJson(value));
  const absent = PRE_CANONICAL_JSON_OPTIONAL_FIELDS.filter((key) => !entries.has(key));
  for (let mask = 0; mask < 1 << absent.length; mask += 1) {
    const rendered = new Map(entries);
    absent.forEach((key, bit) => {
      if (mask & (1 << bit)) rendered.set(key, "undefined");
    });
    const text = `{${[...rendered.keys()].sort().map((key) => `${JSON.stringify(key)}:${rendered.get(key)}`).join(",")}}`;
    if (sha256Text(text) === expected) return true;
  }
  return historicalReceiptVerifies(hashable, expected);
}

const SAFE_RECEIPT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function assertJournaledReceipt(event: StoreEvent, fileOffset: number): void {
  if (event.type !== "receipt" || journaledReceiptVerifies(event.record)) return;
  const id = (event.record as { id?: unknown } | null)?.id;
  const named = typeof id === "string" && SAFE_RECEIPT_ID.test(id) ? ` (receipt ${id})` : "";
  throw new Error(
    `JSONL journal line at byte ${fileOffset}${named} does not match the receipt hash on that line; ` +
    "the journal was changed or its historical signed shape cannot be recovered automatically. Preserve the original journal; " +
    "restore an unchanged copy, or recover an isolated copy with the matching historical release before migrating."
  );
}

// Local append-only JSONL store for filesystem surfaces (CLI/MCP dogfood). Concurrency
// contract: every WRITE goes through the on-disk file lock and, before any read-modify
// decision (receipt idempotency/chaining, approval state, run-event sequencing), folds in
// other writers' appended lines via catchUpFromDisk — so concurrent local writers cannot
// tear a line, reuse a sequence, or miss a peer's idempotency key. Residual limitation: a
// pure READ on a long-lived instance (e.g. getContext/snapshot without an intervening
// mutation) can still observe a slightly stale view until the next mutate(); a fully
// concurrent multi-agent runtime should use the Supabase backend, which is the system of
// record. See optimization-readiness finding #17.
export class JsonlHubStore extends EventSourcedHubStore {
  override readonly capabilities: StoreBackendCapabilities = {
    backendKind: "jsonl",
    approvalReservationAtomicity: "local-file-linearizable",
    workflowClaimAtomicity: "local-file-linearizable",
    triggerDispatchAtomicity: "local-file-linearizable"
  };

  private inJsonlCriticalSection = false;
  // Byte offset into the JSONL file that has already been folded into this process's
  // in-memory dataset. Every locked mutation reads forward from here (catchUpFromDisk) so a
  // concurrent local writer's appends are observed before we make an idempotency/sequence
  // decision, and advances it to EOF after its own append. Set once replay() rehydrates.
  private syncedBytes = 0;
  // Bench sidecars are append-only under their path lock. Cache ids with the file generation
  // that produced them so ordinary appends only stat + append; an external append, repair,
  // replacement, or truncation changes the identity and forces a full, safe rebuild.
  private readonly benchIdIndexes = new Map<string, { identity: string; ids: Set<string> }>();

  constructor(seed: HubDataset, private readonly filePath: string, options?: { clone?: boolean }) {
    super(seed, options);
    this.replay();
    // Tuning overrides persist to a sidecar (not the main JSONL / StoreEvent log), so replay()
    // does not restore them. Seed the in-memory projection from the sidecar on construction so
    // the very first propose/activate after a process restart computes revisions, find targets,
    // and supersede sets against the real on-disk state instead of an empty list (split-brain).
    this.materializeSeedSidecars();
    this.syncTuningOverridesFromDisk();
    this.syncBenchLatencySpansFromDisk();
  }

  /**
   * Write the seed's own sidecar-backed records into the sidecar files, so a seed carrying a
   * tuning override or a latency span is readable through the sidecar-only read paths
   * (listWorkspaceTuningOverrides, getActiveWorkspaceTuningOverride, listBenchLatencySpans) and
   * survives a restart. Without it the two syncs above overwrite this.dataset with the file's
   * contents, and the seed's records are dropped from every read path — which also makes
   * nextWorkspaceTuningRevision restart at 1 for a seed that already declared revision 7, so a
   * later activate targets the wrong revision.
   *
   * Idempotent: an id already present in the file is skipped, so reopening an unchanged store
   * appends nothing. Unlike the runtime write paths this does not hold the main journal lock:
   * it runs once in the constructor, before this process has written anything, and append-only
   * sidecars keep a concurrent writer's append from being lost — the same argument the bench
   * append path makes. Tuning overrides are keyed by id with the last line winning, so a status
   * transition written later still supersedes the seeded row.
   */
  private materializeSeedSidecars(): void {
    this.appendMissingSidecarRecords(
      this.tuningOverridesPath(),
      this.dataset.workspaceTuningOverrides
    );
    this.appendMissingSidecarRecords(this.benchLatencySpansPath(), this.dataset.benchLatencySpans);
  }

  private appendMissingSidecarRecords<T extends { id: string }>(
    filePath: string,
    records: readonly T[]
  ): void {
    if (records.length === 0) return;
    this.withPathLock(filePath, () => {
      ensureOwnerOnlyDirectory(dirname(filePath));
      repairJsonlTail(filePath);
      const existingIds = new Set(readBenchJsonlRecords<T>(filePath).map((record) => record.id));
      for (const record of records) {
        if (existingIds.has(record.id)) continue;
        appendFileSync(filePath, `${JSON.stringify(record)}\n`, OWNER_ONLY_FILE);
        existingIds.add(record.id);
      }
    });
  }

  override async reserveApprovalConsumption(approvalId: UUID, reservationId: UUID, consumedAt = new Date().toISOString()) {
    return this.mutate(() => this.reserveApprovalConsumptionSync(approvalId, reservationId, consumedAt));
  }

  override async compareAndSetSkillForgeCluster(cluster: HubDataset["skillForgeClusters"][number], expectedRevision: number): Promise<boolean> {
    return this.mutate(() => {
      const current = this.dataset.skillForgeClusters.find((item) => item.id === cluster.id);
      if (!current || (current.revision ?? 0) !== expectedRevision) return false;
      this.appendSkillForgeCluster(cluster);
      return true;
    });
  }

  override appendActor(actor: HubActor): HubActor {
    // Refresh under the cross-writer lock before comparing authority fields.
    return this.mutate(() => super.appendActor(actor));
  }

  override appendMemory(memory: MemoryRecord): MemoryRecord {
    // Supersession is a read-modify-write decision: catch up before choosing the live prior.
    // Otherwise a stale writer can have the peer event invalidate its pending record, persist
    // that already-invalid record, and leave both versions invalid after a clean replay.
    return this.mutate(() => super.appendMemory(memory));
  }

  // Fold the durable tuning-override sidecar back into this.dataset.workspaceTuningOverrides so
  // the parent's read-modify-write decisions see the freshest on-disk records — both prior
  // process state and a concurrent writer's appends. readLatestJsonlRecords keys by id and keeps
  // the last line per id, so status transitions (active -> superseded) are reflected correctly.
  private syncTuningOverridesFromDisk(): void {
    this.dataset.workspaceTuningOverrides = readLatestJsonlRecords<WorkspaceTuningOverrideRecord>(
      this.tuningOverridesPath()
    );
  }

  private syncBenchLatencySpansFromDisk(): void {
    const records = [
      ...this.dataset.benchLatencySpans,
      ...readBenchJsonlRecords<LatencySpanRecord>(this.benchLatencySpansPath())
    ];
    this.dataset.benchLatencySpans = [...new Map(records.map((record) => [record.id, record])).values()];
  }

  // Raw append. Always runs inside the file lock (directly via mutate, or reentrantly from a
  // journal() already under one) so JSONL lines never interleave/tear across writers, and the
  // synced cursor tracks our own write to EOF.
  private appendEvent(event: StoreEvent) {
    ensureOwnerOnlyDirectory(dirname(this.filePath));
    repairJsonlTail(this.filePath);
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, OWNER_ONLY_FILE);
    this.syncedBytes = existsSync(this.filePath) ? statSync(this.filePath).size : this.syncedBytes;
  }

  protected override journal(event: StoreEvent): void {
    // Inside a critical section the lock is held and state is already caught up — just append.
    // Otherwise serialize the append under the lock, folding in any concurrent writer's lines
    // first so syncedBytes stays aligned with applied state for append-only log paths.
    if (this.inJsonlCriticalSection) {
      this.appendEvent(event);
      return;
    }
    this.mutate(() => this.appendEvent(event));
  }

  // Run a read-modify-persist mutation with cross-writer isolation: hold the on-disk lock,
  // fold in events other local writers appended since our last sync (so idempotency dedup and
  // run-event sequencing see current state), then run the mutation. Reentrant — a composite
  // mutation (e.g. decideApproval -> appendReceipt) already inside the section runs inline
  // without re-acquiring the lock (the file lock is not itself reentrant).
  protected override mutate<T>(operation: () => T): T {
    if (this.inJsonlCriticalSection) return operation();
    return this.withFileLock(() => {
      this.inJsonlCriticalSection = true;
      try {
        this.catchUpFromDisk();
        // Tuning is a sidecar, so journal catch-up alone cannot observe a peer activation.
        // Refresh before any composite computes approval lifetimes from snapshot().
        this.syncTuningOverridesFromDisk();
        return operation();
      } finally {
        this.inJsonlCriticalSection = false;
      }
    });
  }

  // Incrementally replay only the bytes appended (by any writer) since syncedBytes. Cheap when
  // nothing changed (a single stat). Must be called under the lock; the new region always ends
  // on a complete line because every appendEvent terminates with a newline.
  private catchUpFromDisk() {
    if (!existsSync(this.filePath)) return;
    const size = statSync(this.filePath).size;
    if (size === this.syncedBytes) return;
    if (size < this.syncedBytes) {
      // Truncated/rotated out from under us — re-anchor the cursor to current EOF.
      this.syncedBytes = size;
      return;
    }
    const fd = openSync(this.filePath, "r");
    try {
      const length = size - this.syncedBytes;
      const buffer = Buffer.allocUnsafe(length);
      let readTotal = 0;
      while (readTotal < length) {
        const n = readSync(fd, buffer, readTotal, length - readTotal, this.syncedBytes + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      // Verify every receipt line in the region before folding any of it in, so a refused line
      // leaves this process's projection exactly where the cursor says it is.
      const events: StoreEvent[] = [];
      const regionStart = this.syncedBytes;
      const consumedBytes = readJsonlContent<StoreEvent>(buffer.toString("utf8", 0, readTotal), (event, lineOffset) => {
        assertJournaledReceipt(event, regionStart + lineOffset);
        events.push(event);
      });
      for (const event of events) this.applyJournalEvent(event);
      if (consumedBytes < readTotal) {
        truncateSync(this.filePath, this.syncedBytes + consumedBytes);
      }
      this.syncedBytes += consumedBytes;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Public read-refresh for polling loops (delegation `ask --wait` / `task watch`): fold
   * in any bytes other local writers appended since our cursor. Pure reads never trigger
   * catchUpFromDisk on their own, so a long-poll that only reads would otherwise never
   * observe a peer process's answer/question (the stale-snapshot failure mode called out
   * in ADR delegation-bridge.v1). Also refreshes the tuning sidecar projection so
   * synchronous consumers observe peer activations. Runs under the file lock.
   */
  syncFromDisk(): void {
    this.mutate(() => undefined);
    this.syncBenchLatencySpansFromDisk();
  }

  override async appendBenchTraces(records: BenchTraceRecord[]): Promise<void> {
    if (records.length === 0) return;
    const appended = this.appendBenchRecords(this.benchTracesPath(), records);
    await super.appendBenchTraces(appended);
  }

  override async appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void> {
    if (records.length === 0) return;
    const appended = this.appendBenchRecords(this.benchExperimentEventsPath(), records);
    await super.appendBenchExperimentEvents(appended);
  }

  override async appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void> {
    if (records.length === 0) return;
    const appended = this.appendBenchRecords(this.benchLatencySpansPath(), records);
    await super.appendBenchLatencySpans(appended);
  }

  override async listBenchTraces(query: {
    workspaceId: UUID;
    projectId?: UUID;
    sessionRef?: string;
    decisionKind?: BenchTraceDecisionKind;
    since?: string;
    limit?: number;
  }): Promise<BenchTraceRecord[]> {
    return filterBenchTraces(readBenchJsonlRecords<BenchTraceRecord>(this.benchTracesPath()), query);
  }

  override async listBenchExperimentEvents(query: {
    workspaceId: UUID;
    scenarioId?: string;
    runId?: string;
    since?: string;
    limit?: number;
  }): Promise<BenchExperimentEventRecord[]> {
    return filterBenchExperimentEvents(readBenchJsonlRecords<BenchExperimentEventRecord>(this.benchExperimentEventsPath()), query);
  }

  override async listBenchLatencySpans(query: LatencySpanQuery): Promise<LatencySpanRecord[]> {
    return filterBenchLatencySpans(readBenchJsonlRecords<LatencySpanRecord>(this.benchLatencySpansPath()), query);
  }

  override async proposeWorkspaceTuningOverride(input: ProposeWorkspaceTuningOverrideInput): ReturnType<EventSourcedHubStore["proposeWorkspaceTuningOverride"]> {
    // One lock order for both ledgers: main JSONL, then tuning sidecar. The synchronous
    // core keeps revision allocation and publication together without an await gap.
    return this.mutate(() => this.withPathLock(this.tuningOverridesPath(), () => {
      this.syncTuningOverridesFromDisk();
      const result = this.proposeWorkspaceTuningOverrideCore(input);
      this.appendTuningOverrideRecords([result.override]);
      return result;
    }));
  }

  override async activateWorkspaceTuningOverride(input: ActivateWorkspaceTuningOverrideInput): ReturnType<EventSourcedHubStore["activateWorkspaceTuningOverride"]> {
    return this.mutate(() => this.withPathLock(this.tuningOverridesPath(), () => {
      this.syncTuningOverridesFromDisk();
      const result = this.activateWorkspaceTuningOverrideCore(input);
      this.appendTuningOverrideRecords([result.override, ...result.superseded]);
      return result;
    }));
  }

  override async listWorkspaceTuningOverrides(query: ListWorkspaceTuningOverridesInput): Promise<WorkspaceTuningOverrideRecord[]> {
    return listWorkspaceTuningOverridesFromRecords(readLatestJsonlRecords<WorkspaceTuningOverrideRecord>(this.tuningOverridesPath()), query);
  }

  override async getActiveWorkspaceTuningOverride(workspaceId: UUID): Promise<WorkspaceTuningOverrideRecord | undefined> {
    return activeWorkspaceTuningOverride(readLatestJsonlRecords<WorkspaceTuningOverrideRecord>(this.tuningOverridesPath()), workspaceId);
  }

  private benchTracesPath(): string {
    return `${this.filePath}.bench-traces.jsonl`;
  }

  private benchExperimentEventsPath(): string {
    return `${this.filePath}.bench-experiments.jsonl`;
  }

  private benchLatencySpansPath(): string {
    return `${this.filePath}.bench-latency-spans.jsonl`;
  }

  private tuningOverridesPath(): string {
    return `${this.filePath}.tuning-overrides.jsonl`;
  }

  private appendTuningOverrideRecords(records: readonly WorkspaceTuningOverrideRecord[]): void {
    if (records.length === 0) return;
    // The caller already holds both the main journal and sidecar lock.
    ensureOwnerOnlyDirectory(dirname(this.tuningOverridesPath()));
    repairJsonlTail(this.tuningOverridesPath());
    for (const record of records) appendFileSync(this.tuningOverridesPath(), `${JSON.stringify(record)}\n`, OWNER_ONLY_FILE);
  }

  private appendBenchRecords<T extends { id: string }>(filePath: string, records: readonly T[]): T[] {
    return this.withPathLock(filePath, () => {
      ensureOwnerOnlyDirectory(dirname(filePath));
      repairJsonlTail(filePath);
      const identity = this.fileIdentity(filePath);
      const cached = this.benchIdIndexes.get(filePath);
      const existingIds = cached?.identity === identity
        ? cached.ids
        : new Set(readBenchJsonlRecords<T>(filePath).map((record) => record.id));
      const appended: T[] = [];
      for (const record of records) {
        if (existingIds.has(record.id)) continue;
        appendFileSync(filePath, `${JSON.stringify(record)}\n`, OWNER_ONLY_FILE);
        existingIds.add(record.id);
        appended.push(record);
      }
      this.benchIdIndexes.set(filePath, { identity: this.fileIdentity(filePath), ids: existingIds });
      return appended;
    });
  }

  private fileIdentity(filePath: string): string {
    if (!existsSync(filePath)) return "missing";
    const stat = statSync(filePath, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }

  private withFileLock<T>(operation: () => T): T {
    return this.withPathLock(this.filePath, operation);
  }

  private withPathLock<T>(targetPath: string, operation: () => T): T {
    // The lock creates a missing parent directory with the process umask, and it runs before any
    // append does. Creating the directory here first keeps a brand-new store directory owner-only.
    ensureOwnerOnlyDirectory(dirname(targetPath));
    return withSharedPathLock(targetPath, operation);
  }

  private replay() {
    if (!existsSync(this.filePath)) return;
    const content = readFileSync(this.filePath, "utf8");
    const consumedBytes = readJsonlContent<StoreEvent>(content, (event, lineOffset) => {
      assertJournaledReceipt(event, lineOffset);
      this.applyJournalEvent(event);
    });
    // Anchor the catch-up cursor at the bytes we just folded in. catchUpFromDisk reads forward
    // from here, so a concurrent writer's later appends are applied exactly once.
    this.syncedBytes = consumedBytes;
  }

}
