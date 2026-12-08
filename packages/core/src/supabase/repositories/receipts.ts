import type { SupabaseStoreContext } from "../context.js";
import type { AppendPersistOptions } from "../../contracts/kernel-ledgers.js";
import { redactDiagnosticsText } from "../../diagnostics-redaction.js";
import { isTransientInfrastructureError, transientErrorMessage } from "../../store/transient-retry.js";
import { retryTransientRead } from "../runtime-config.js";
import {
  deterministicUuid,
  getRowNumber,
  getRowObject,
  getRowOptionalObject,
  getRowString,
  isUuid,
  mapRetrievalReceiptRow,
  nullableEq,
  projectScopedRows,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import { canonicalReceiptTimestamp, canonicalReceiptTimestamps, hashReceipt, stableJson } from "../../receipt.js";
import { receiptLedgerKey, recomputeReceiptHash } from "../../store/internal.js";
import {
  DURABLE_IDEMPOTENCY_CANDIDATE_LIMIT,
  ReceiptDurabilityUnconfirmedError,
  selectPriorReceiptForKey
} from "../../tool-router/idempotency.js";
import type { RetrievalReceipt, RetrievalUsageRecord, ToolCallReceipt, UUID } from "../../types.js";

export const RECEIPT_INSERT_MAX_ATTEMPTS = 3;
export const RECEIPT_INSERT_RETRY_BASE_MS = 10;
export const RECEIPT_INSERT_RETRY_JITTER_MS = 10;
const RECEIPT_LEDGER_LOOKUP_RETRIES = 1;
const RECEIPT_LEDGER_LOOKUP_RETRY_BASE_MS = 100;
const RECEIPT_READ_CHUNK_SIZE = 200;
const RECEIPT_ATOMIC_APPEND_RPC = "append_tool_call_receipt_atomic";

const RECEIPT_ATOMIC_ROW_COLUMNS = [
  "id",
  "workspace_id",
  "project_id",
  "actor_id",
  "session_id",
  "approval_id",
  "tool_name",
  "risk",
  "input_hash",
  "output_hash",
  "status",
  "previous_receipt_hash",
  "receipt_hash",
  "idempotency_key",
  "request_hash",
  "sequence",
  "safe_summary",
  "metadata",
  "started_at",
  "completed_at"
] as const;

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function isReceiptAtomicAppendRow(
  value: unknown,
  expected: {
    id: string;
    workspaceId: string;
    projectId: string | null;
    actorId: string;
    sessionId: string | null;
    toolName: string;
    risk: string;
    inputHash: string;
    status: string;
  }
): value is DbRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as DbRecord;
  for (const column of RECEIPT_ATOMIC_ROW_COLUMNS) {
    if (!Object.hasOwn(row, column)) return false;
  }
  if (
    row.id !== expected.id
    || row.workspace_id !== expected.workspaceId
    || row.project_id !== expected.projectId
    || row.actor_id !== expected.actorId
    || row.session_id !== expected.sessionId
    || row.tool_name !== expected.toolName
    || row.risk !== expected.risk
    || row.input_hash !== expected.inputHash
    || row.status !== expected.status
  ) return false;
  if (
    typeof row.receipt_hash !== "string"
    || !/^[0-9a-f]{64}$/i.test(row.receipt_hash)
    || (row.previous_receipt_hash !== null
      && (typeof row.previous_receipt_hash !== "string"
        || !/^[0-9a-f]{64}$/i.test(row.previous_receipt_hash)))
    || typeof row.sequence !== "number"
    || !Number.isInteger(row.sequence)
    || row.sequence < 1
    || typeof row.started_at !== "string"
    || !row.started_at
  ) return false;
  if (
    !isNullableString(row.approval_id)
    || !isNullableString(row.output_hash)
    || !isNullableString(row.idempotency_key)
    || !isNullableString(row.request_hash)
    || !isNullableString(row.completed_at)
  ) return false;
  if (!row.metadata || typeof row.metadata !== "object" || Array.isArray(row.metadata)) return false;
  return row.safe_summary === null
    || (typeof row.safe_summary === "object" && !Array.isArray(row.safe_summary));
}

// The database owns the chain fields, but hashReceipt owns canonical JSON encoding. Send each
// already-canonical top-level value so Postgres can splice in its locked predecessor/sequence
// without changing nested JSON number or string encoding.
export function receiptStableJsonFields(receipt: ToolCallReceipt): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(receipt)) {
    if (
      value === undefined
      || key === "receiptHash"
      || key === "previousReceiptHash"
      || key === "sequence"
    ) continue;
    fields[key] = stableJson(value);
  }
  return fields;
}

/**
 * True only when THIS process has proof the receipt's `tool_call_receipts` row exists —
 * it either hydrated the row or watched its insert land ({@link mutateReceipt}).
 */
export function receiptRowKnownPersisted(ctx: SupabaseStoreContext, receiptId: UUID): boolean {
  const resolved = ctx.resolveAlias(receiptId);
  return isUuid(resolved) && ctx.persistedReceiptIds.has(resolved);
}

/** Records the write sequence of a receipt's enqueued persist so dependents can depend on it. */
function trackReceiptWriteSequence(ctx: SupabaseStoreContext, receipt: ToolCallReceipt, sequence: number): void {
  ctx.receiptWriteSequences.set(receipt.id, sequence);
  const resolved = ctx.resolveAlias(receipt.id);
  if (resolved !== receipt.id) ctx.receiptWriteSequences.set(resolved, sequence);
}

/**
 * The write-queue prerequisite for a row that carries `receiptId` across a foreign key.
 *
 * Returns the sequence of the receipt's enqueued `persistReceipt` when one is still in flight,
 * so the caller can `ctx.enqueue(..., { dependsOn: [sequence] })`. If that receipt write FAILS,
 * the store SKIPS the dependent (supabase-store `enqueue`) instead of letting it hit
 * `delegation_messages_request_receipt_id_fkey` / `war_room_events_receipt_id_fkey` /
 * `run_events_receipt_id_fkey` against a row that was never written.
 *
 * Deferral, never falsification: the dependent's receipt column is still written verbatim, so no
 * audit link is ever downgraded to NULL and a later full-row upsert cannot silently drop one.
 * A retry re-enqueues the receipt (see {@link appendReceipt}) and the dependent lands with its
 * link intact.
 *
 * `undefined` (no dependency) is the correct default for every receipt this process is not
 * currently writing — an out-of-window row, another lane's row, or one already persisted.
 * Sequences from a settled drain are inert: the store clears `failedWriteSequences` on settle,
 * so a stale entry can never skip a later write.
 */
export function receiptWriteDependency(ctx: SupabaseStoreContext, receiptId: UUID | undefined): number | undefined {
  if (!receiptId) return undefined;
  return ctx.receiptWriteSequences.get(receiptId) ?? ctx.receiptWriteSequences.get(ctx.resolveAlias(receiptId));
}

/** Collects the distinct in-flight receipt prerequisites for a row with several receipt columns. */
export function receiptWriteDependencies(
  ctx: SupabaseStoreContext,
  receiptIds: Array<UUID | undefined>
): number[] {
  const sequences = new Set<number>();
  for (const receiptId of receiptIds) {
    const sequence = receiptWriteDependency(ctx, receiptId);
    if (sequence !== undefined) sequences.add(sequence);
  }
  return [...sequences];
}

/** `ctx.enqueue` options that defer a dependent row behind its in-flight receipt writes. */
export function receiptDependentEnqueueOptions(
  ctx: SupabaseStoreContext,
  receiptIds: Array<UUID | undefined>,
  dependencyLabel: string
): { dependsOn: number[]; dependencyLabel: string } | undefined {
  const dependsOn = receiptWriteDependencies(ctx, receiptIds);
  return dependsOn.length > 0 ? { dependsOn, dependencyLabel } : undefined;
}

function mergeLoadedReceipt(ctx: SupabaseStoreContext, receipt: ToolCallReceipt): ToolCallReceipt {
  const receiptId = ctx.resolveAlias(receipt.id);
  if (isUuid(receiptId)) ctx.persistedReceiptIds.add(receiptId);
  const existing = ctx.dataset.receipts.find((item) => ctx.resolveAlias(item.id) === receiptId);
  if (existing) return existing;
  ctx.dataset.receipts.push(receipt);
  return receipt;
}

function durableReceiptContent(
  ctx: SupabaseStoreContext,
  receipt: ToolCallReceipt
): Record<string, string> {
  return receiptStableJsonFields({
    ...receipt,
    id: ctx.resolveAlias(receipt.id),
    workspaceId: ctx.resolveAlias(receipt.workspaceId),
    actorId: ctx.resolveAlias(receipt.actorId),
    ...(receipt.projectId !== undefined ? { projectId: ctx.resolveAlias(receipt.projectId) } : {}),
    ...(receipt.sessionId !== undefined ? { sessionId: ctx.resolveAlias(receipt.sessionId) } : {}),
    ...(receipt.approvalId !== undefined ? { approvalId: ctx.resolveAlias(receipt.approvalId) } : {}),
    metadata: receipt.metadata ?? {}
  });
}

/**
 * Merge an exact durable recovery read without letting row existence bless different cached
 * bytes. Ledger-owned chain fields can legitimately change when an optimistic append lands;
 * every caller-owned field must remain identical after alias normalization.
 */
function mergeExactLoadedReceipt(
  ctx: SupabaseStoreContext,
  row: DbRecord,
  label: string
): ToolCallReceipt {
  const durable = mapReceiptRow(row);
  const durableId = ctx.resolveAlias(durable.id);
  const existing = ctx.dataset.receipts.find((receipt) => ctx.resolveAlias(receipt.id) === durableId);
  if (!existing) return mergeLoadedReceipt(ctx, durable);
  if (stableJson(durableReceiptContent(ctx, existing)) !== stableJson(durableReceiptContent(ctx, durable))) {
    throw new Error(`${label} durable receipt ${durableId} conflicts with cached receipt content.`);
  }
  mutateReceipt(ctx, existing, row);
  return existing;
}

function resolveOptionalAlias(ctx: SupabaseStoreContext, value: string | undefined): string | undefined {
  return value === undefined ? undefined : ctx.resolveAlias(value);
}

export async function ensureReceiptsLoaded(
  ctx: SupabaseStoreContext,
  receiptIds: string[],
  scope?: { workspaceId: string; projectId?: string; includeGlobal?: boolean }
): Promise<ToolCallReceipt[]> {
  const uniqueIds = [...new Set(receiptIds.map((id) => ctx.resolveAlias(id)))];
  if (uniqueIds.length === 0) return [];

  const inReadScope = (receipt: ToolCallReceipt) => !scope || receipt.workspaceId === scope.workspaceId &&
    (receipt.projectId === scope.projectId || scope.includeGlobal === true && receipt.projectId === undefined);
  const loadedIds = new Set(ctx.dataset.receipts.filter(inReadScope).map((receipt) => ctx.resolveAlias(receipt.id)));
  const missingIds = uniqueIds.filter((id) => !loadedIds.has(id));
  for (let offset = 0; offset < missingIds.length; offset += RECEIPT_READ_CHUNK_SIZE) {
    const chunk = missingIds.slice(offset, offset + RECEIPT_READ_CHUNK_SIZE);
    const rows = await ctx.selectRows("tool_call_receipts", "*", (query) => {
      query = query.in("id", chunk);
      if (!scope) return query;
      query = query.eq("workspace_id", scope.workspaceId);
      return scope.includeGlobal ? projectScopedRows(query, scope.projectId) : nullableEq(query, "project_id", scope.projectId);
    });
    for (const row of rows) {
      const receipt = mapReceiptRow(row);
      if (inReadScope(receipt) && chunk.includes(receipt.id)) mergeLoadedReceipt(ctx, receipt);
    }
  }

  const resolvedById = new Map(ctx.dataset.receipts.filter(inReadScope).map((receipt) => [ctx.resolveAlias(receipt.id), receipt]));
  return uniqueIds.flatMap((id) => {
    const receipt = resolvedById.get(id);
    return receipt ? [receipt] : [];
  });
}

// Resolve ONE durably confirmed receipt by its idempotency scope and merge it into the snapshot. The delegation
// diets stopped carrying the `receipts` facet on 2026-07-25, so callers that used to scan the
// hydrated ledger for a caller-supplied idempotency key now find nothing — and a retried
// delegate-batch would mint a fresh fanOutGroupId instead of rejoining its own fan-out. Keyed
// against the same durable unique index persistReceipt's own exact-session idempotency fast path
// uses (20260529000300_receipt_idempotency_scope). Session-agnostic replay uses the dedicated
// 20260831020000 ordered lookup index, so both forms stay bounded and index-backed.
export async function ensureReceiptLoadedByIdempotencyKey(
  ctx: SupabaseStoreContext,
  scope: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    sessionId?: string;
    // "exact" (default) keeps the full ledger key. "any" drops the session_id predicate for
    // callers whose dedupe contract is per-actor: tool-router idempotent replay must find the
    // receipt written by the process it is REPLACING, and a restarted process carries a new
    // session id, so a session-pinned read would report "unused key" and re-fire the effect.
    sessionScope?: "exact" | "any";
    idempotencyKey: string;
  }
): Promise<ToolCallReceipt | undefined> {
  const workspaceId = ctx.resolveAlias(scope.workspaceId);
  const projectId = resolveOptionalAlias(ctx, scope.projectId);
  const actorId = ctx.resolveAlias(scope.actorId);
  const sessionId = resolveOptionalAlias(ctx, scope.sessionId);
  const cached = ctx.dataset.receipts.filter(
    (receipt) =>
      receipt.idempotencyKey === scope.idempotencyKey &&
      ctx.resolveAlias(receipt.workspaceId) === workspaceId &&
      resolveOptionalAlias(ctx, receipt.projectId) === projectId &&
      ctx.resolveAlias(receipt.actorId) === actorId &&
      (scope.sessionScope === "any" || resolveOptionalAlias(ctx, receipt.sessionId) === sessionId)
  );
  // The exact ledger key is unique and a persisted cache hit is complete authority for that key.
  // A session-agnostic hit is never complete: another session may hold the final candidate that
  // outranks it, so that mode always executes the ordered durable read below.
  if (scope.sessionScope !== "any" && cached.length === 1 && receiptRowKnownPersisted(ctx, cached[0]!.id)) {
    return cached[0];
  }

  const rows = await ctx.selectRows("tool_call_receipts", "*", (query) => {
    let scoped = query
      .eq("workspace_id", workspaceId)
      .eq("actor_id", actorId)
      .eq("idempotency_key", scope.idempotencyKey);
    scoped = nullableEq(scoped, "project_id", projectId);
    // Tenant isolation is carried by the workspace_id + actor_id + project_id predicates above and
    // is NOT negotiable by sessionScope: dropping the session filter widens the read to the same
    // actor's other sessions and never past them.
    if (scope.sessionScope !== "any") return nullableEq(scoped, "session_id", sessionId).limit(1);
    // Session-agnostic reads can match several rows (the durable unique index is per-session), so
    // the window must be BOTH bounded and totally ordered — an unordered limit(1) would let two
    // processes replay different receipts for the same key. Newest first, receipt id as the
    // tiebreak, mirroring selectPriorReceiptForKey in tool-router/idempotency.ts; every row in the
    // window is merged so that rule can apply its final-beats-non-final precedence over the
    // complete candidate set rather than over whichever row the ledger happened to return.
    return scoped
      .order("started_at", { ascending: false })
      .order("id", { ascending: true })
      .limit(DURABLE_IDEMPOTENCY_CANDIDATE_LIMIT);
  });
  const merged = rows.map((row) => mergeExactLoadedReceipt(ctx, row, "Idempotency receipt read"));
  const unconfirmed = cached.filter((receipt) => !receiptRowKnownPersisted(ctx, receipt.id));
  if (unconfirmed.length > 0) {
    throw new ReceiptDurabilityUnconfirmedError(
      `Idempotency key "${scope.idempotencyKey}" has process-local receipt ${unconfirmed.map((receipt) => receipt.id).join(", ")} whose durable row could not be confirmed; refusing both replay and a second side effect. Reconcile the original receipt before retrying.`
    );
  }
  return scope.sessionScope === "any"
    ? selectPriorReceiptForKey(merged, sessionId)
    : merged[0];
}

/**
 * Scoped point read of ONE receipt by id, safe for a CALLER-SUPPLIED id.
 *
 * {@link ensureReceiptsLoaded} issues `.in("id", chunk)` with NO tenant predicate over a
 * service-role client that bypasses RLS. That is defensible only for ids this process itself
 * produced; feeding it an id parsed out of a CLI flag turns it into a cross-workspace
 * receipt-existence oracle and pulls foreign rows into `ctx.dataset.receipts`. This entry point
 * carries `workspace_id`/`actor_id`/`project_id` into the PostgREST query the same way
 * {@link ensureReceiptLoadedByIdempotencyKey} does, so a foreign-tenant row is never returned and
 * never merged into the in-process cache — "out of scope" and "absent" are the same answer.
 *
 * The in-process cache is trusted ONLY when the row is durably proven
 * ({@link receiptRowKnownPersisted}): `appendReceipt` mutates `ctx.dataset` synchronously and only
 * ENQUEUES the durable insert, so an in-cache receipt is not evidence that anything landed. Every
 * id is alias-resolved on both sides, so a receipt held under its pre-insert id still resolves
 * from its durable id and vice versa.
 */
export async function ensureScopedReceiptLoadedById(
  ctx: SupabaseStoreContext,
  scope: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    receiptId: string;
  }
): Promise<ToolCallReceipt | undefined> {
  const workspaceId = ctx.resolveAlias(scope.workspaceId);
  const projectId = resolveOptionalAlias(ctx, scope.projectId);
  const actorId = ctx.resolveAlias(scope.actorId);
  const receiptId = ctx.resolveAlias(scope.receiptId);
  if (!isUuid(receiptId)) return undefined;

  const cached = ctx.dataset.receipts.find(
    (receipt) =>
      ctx.resolveAlias(receipt.id) === receiptId &&
      ctx.resolveAlias(receipt.workspaceId) === workspaceId &&
      resolveOptionalAlias(ctx, receipt.projectId) === projectId &&
      ctx.resolveAlias(receipt.actorId) === actorId
  );
  if (cached && receiptRowKnownPersisted(ctx, cached.id)) return cached;

  const rows = await ctx.selectRows("tool_call_receipts", "*", (query) => {
    const scoped = query
      .eq("id", receiptId)
      .eq("workspace_id", workspaceId)
      .eq("actor_id", actorId);
    return nullableEq(scoped, "project_id", projectId).limit(1);
  });
  const merged = rows.map((row) => mergeExactLoadedReceipt(ctx, row, "Scoped receipt point read"));
  return merged[0];
}

/**
 * Load tool-catalog recovery attempts without relying on bounded receipt hydration.
 *
 * The hash field is deliberately closed: both variants match the partial expression indexes in
 * 20260831010000_tool_catalog_recovery_hash_indexes. Scope and immutable attempt identity stay in
 * the service-role query, so this cannot degrade into a general metadata or tenant-ledger scan.
 */
export async function ensureToolCatalogReconcileAttemptsLoadedByHash(
  ctx: SupabaseStoreContext,
  scope: {
    workspaceId: string;
    projectId: string;
    actorId: string;
    hashField: "planHash" | "postPlanHash";
    hash: string;
    limit?: number;
  }
): Promise<ToolCallReceipt[]> {
  const workspaceId = ctx.resolveAlias(scope.workspaceId);
  const projectId = ctx.resolveAlias(scope.projectId);
  const actorId = ctx.resolveAlias(scope.actorId);
  const limit = scope.limit ?? 4;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
    throw new Error("Scoped receipt recovery limit must be an integer between 1 and 32.");
  }
  if (scope.hashField !== "planHash" && scope.hashField !== "postPlanHash") {
    throw new Error("Tool catalog receipt recovery requires the indexed planHash or postPlanHash field.");
  }
  if (typeof scope.hash !== "string" || !scope.hash.trim()) {
    throw new Error("Tool catalog receipt recovery requires a non-empty plan hash.");
  }
  const rows = await ctx.selectRows("tool_call_receipts", "*", (query) => {
    const scoped = query
      .eq("workspace_id", workspaceId)
      .eq("project_id", projectId)
      .eq("actor_id", actorId)
      .eq("tool_name", "hub.reconcile_tool_catalog")
      .eq("status", "planned")
      .eq("metadata->>operation", "tool_catalog_reconcile")
      .eq("metadata->>phase", "attempt")
      .eq(`metadata->>${scope.hashField}`, scope.hash);
    return scoped.order("started_at", { ascending: false })
      .order("id", { ascending: true })
      .limit(limit);
  });
  return rows.map((row) => mergeExactLoadedReceipt(ctx, row, "Tool catalog receipt recovery read"));
}

export function isTransientReceiptInsertError(error: unknown): boolean {
  return isTransientInfrastructureError(error);
}

export function receiptInsertRetryDelayMs(attempt: number, rng: () => number = Math.random): number {
  const validAttempt = Number.isFinite(attempt) && attempt >= 0 ? Math.floor(attempt) : 0;
  const baseMs = RECEIPT_INSERT_RETRY_BASE_MS * (validAttempt + 1);
  const random = rng();
  const ratio = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0;
  return baseMs + Math.floor(ratio * RECEIPT_INSERT_RETRY_JITTER_MS);
}

export function appendReceipt(
  ctx: SupabaseStoreContext,
  receipt: ToolCallReceipt,
  options: AppendPersistOptions = {}
): ToolCallReceipt {
  return appendReceiptWithPersistence(ctx, receipt, (item) => persistReceipt(ctx, item), options);
}

/** Backend-local seam for a receipt that commits with an authoritative mutation. */
export function appendReceiptWithPersistence(
  ctx: SupabaseStoreContext,
  receipt: ToolCallReceipt,
  persist: (receipt: ToolCallReceipt) => Promise<void>,
  options: AppendPersistOptions = {}
): ToolCallReceipt {
  // Resolve aliases WITHOUT introducing explicit-undefined keys: stableJson hashes a
  // present-but-undefined key differently from an absent one, so adding
  // `approvalId: undefined` here forked the receiptHash from InMemoryHubStore's for
  // the same logical receipt (pinned by receipt-chain-parity.test.ts).
  const resolvedReceipt: ToolCallReceipt = {
    ...receipt,
    workspaceId: ctx.resolveAlias(receipt.workspaceId),
    actorId: ctx.resolveAlias(receipt.actorId),
    ...(receipt.projectId !== undefined ? { projectId: ctx.resolveAlias(receipt.projectId) } : {}),
    ...(receipt.sessionId !== undefined ? { sessionId: ctx.resolveAlias(receipt.sessionId) } : {}),
    ...(receipt.approvalId !== undefined ? { approvalId: ctx.resolveAlias(receipt.approvalId) } : {})
  };
  if (resolvedReceipt.idempotencyKey) {
    // Scope the same-instance fast path to the FULL receipt-ledger key
    // (workspace + project + actor + session + idempotencyKey), matching the
    // durable unique index (20260529000300_receipt_idempotency_scope) and
    // InMemoryHubStore. A narrower scope returned the wrong prior receipt — or
    // silently dropped a distinct one — when a caller-supplied idempotency key
    // was reused across sessions/projects in one long-lived store.
    const existing = ctx.dataset.receipts.find(
      (item) =>
        // Exact identity is STRONGER evidence of "already in this ledger" than the ledger key,
        // and it is the only match that survives alias skew: a re-append of a receipt this store
        // already holds resolves its scope ids through idAliases while the held copy still
        // carries the pre-alias ids, so the key comparison below misses and would mint a second
        // receipt for one logical event. Callers re-append deliberately (mirror retry, the ask
        // replay re-arming a write prerequisite), never by accident — every other caller passes
        // a freshly minted id.
        item.id === resolvedReceipt.id ||
        (item.workspaceId === resolvedReceipt.workspaceId &&
        item.projectId === resolvedReceipt.projectId &&
        item.actorId === resolvedReceipt.actorId &&
        item.sessionId === resolvedReceipt.sessionId &&
        item.idempotencyKey === resolvedReceipt.idempotencyKey)
    );
    if (existing) {
      // Mirror drains may retry against the same long-lived SupabaseHubStore after
      // flush() rejected. The first attempt already mutated the in-memory dataset,
      // so the normal idempotency fast path must not turn the retry into a durable
      // no-op. persistReceipt is itself idempotent on this full ledger key.
      //
      // The same hazard reaches every retried caller, not just the mirror: a receipt
      // whose insert FAILED still sits in ctx.dataset.receipts, so the second attempt
      // matched it here and returned WITHOUT enqueuing anything. Its dependents
      // (delegation_messages.request_receipt_id, run_events.receipt_id,
      // war_room_events.receipt_id, workflow_live_items.receipt_id) were re-created and
      // re-enqueued, then died on their foreign keys against a tool_call_receipts row that
      // was never written — a delegate's `task ask` could neither persist its question nor
      // heal by retrying. A receipt is only a durable no-op once its ROW exists, so
      // re-enqueue whenever this process has not proven the row landed.
      if (options.forcePersist || !receiptRowKnownPersisted(ctx, existing.id)) {
        trackReceiptWriteSequence(ctx, existing, ctx.enqueue(() => persist(existing)));
      }
      return existing;
    }
  }

  const ledgerKey = receiptLedgerKey(resolvedReceipt);
  const prior = [...ctx.dataset.receipts].reverse().find((item) => receiptLedgerKey(item) === ledgerKey);
  const sequenced = recomputeReceiptHash({
    ...resolvedReceipt,
    previousReceiptHash: prior?.receiptHash,
    sequence: (prior?.sequence ?? 0) + 1
  });
  ctx.dataset.receipts.push(sequenced);
  trackReceiptWriteSequence(ctx, sequenced, ctx.enqueue(() => persist(sequenced)));
  return sequenced;
}

export function appendRetrievalReceipt(ctx: SupabaseStoreContext, receipt: RetrievalReceipt): RetrievalReceipt {
  const index = ctx.dataset.retrievalReceipts.findIndex((item) => item.id === receipt.id);
  if (index >= 0) {
    ctx.dataset.retrievalReceipts[index] = receipt;
  } else {
    ctx.dataset.retrievalReceipts.push(receipt);
  }
  ctx.enqueue(() => persistRetrievalReceipt(ctx, receipt));
  return receipt;
}

export function appendRetrievalUsage(ctx: SupabaseStoreContext, record: RetrievalUsageRecord): RetrievalUsageRecord {
  ctx.dataset.retrievalUsage ??= [];
  const index = ctx.dataset.retrievalUsage.findIndex((item) =>
    item.id === record.id
    || (item.workspaceId === record.workspaceId && item.sourceKind === record.sourceKind && item.sourceId === record.sourceId)
  );
  if (index >= 0) {
    ctx.dataset.retrievalUsage[index] = record;
  } else {
    ctx.dataset.retrievalUsage.push(record);
  }
  ctx.enqueue(() => persistRetrievalUsage(ctx, record));
  return record;
}

export interface AtomicApprovalDecision {
  decision: "approved" | "rejected" | "expired";
  reason?: string;
  ownerOverride?: boolean;
  onCommitted(approval: DbRecord): void;
}

/**
 * Write one receipt durably.
 *
 * Build a separate canonical signing candidate with resolved durable identities. The cached
 * receipt and caller's handle remain one object with their original identity on failure, so a
 * retry still finds that object and re-arms its original-id write prerequisite. Only confirmed
 * success publishes the stored row, aliases and allocated chain fields through mutateReceipt.
 */
export async function persistReceipt(
  ctx: SupabaseStoreContext,
  receipt: ToolCallReceipt,
  approvalDecision?: AtomicApprovalDecision
) {
  // Last gate before the durable write: `p_started_at`, the insert row, and the hash fragments the
  // SQL allocator signs must all carry ONE spelling of the instant, or the row that lands can never
  // verify against its own hash. Normalize a copy; publication belongs to the success seam.
  const normalized = canonicalReceiptTimestamps({ ...receipt });
  // Same gate for the two free-form fields. They travel as JSON and are stored as JSONB, so a
  // value that serialises differently from its in-memory shape (a Date, anything with toJSON)
  // would be signed as one thing and stored as another: the row would land and never verify.
  // Sign the JSON form. For a value that is already plain JSON this changes nothing.
  for (const field of ["metadata", "safeSummary"] as const) {
    if (normalized[field] === undefined) continue;
    const json = JSON.stringify(normalized[field]) as string | undefined;
    // A value JSON text cannot carry at all (its toJSON renders nothing, or it is not data) is
    // not a member of the stored receipt: the local stores write the receipt without the key, so
    // drop it here too rather than sign a shape the stored row cannot reproduce.
    if (json === undefined) delete normalized[field];
    else normalized[field] = JSON.parse(json) as Record<string, unknown>;
  }
  const refs = await ctx.resolveActorRefs(receipt);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, receipt.sessionId);
  const approvalId = receipt.approvalId ? ctx.resolveAlias(receipt.approvalId) : undefined;
  const findExistingIdempotentReceipt = async (label: string): Promise<DbRecord | undefined> => {
    if (!receipt.idempotencyKey) return undefined;
    let query = ctx.client
      .from("tool_call_receipts")
      .select("*")
      .eq("workspace_id", refs.workspaceId)
      .eq("actor_id", refs.actorId)
      .eq("idempotency_key", receipt.idempotencyKey);
    query = nullableEq(query, "project_id", refs.projectId);
    query = nullableEq(query, "session_id", sessionId);
    const { data, error } = await query.maybeSingle() as SupabaseResult<DbRecord>;
    if (error) throw new Error(`tool_call_receipts ${label} failed: ${error.message}`);
    return data?.id ? data : undefined;
  };

  if (receipt.idempotencyKey && !approvalDecision) {
    const existing = await findExistingIdempotentReceipt("idempotency lookup");
    if (existing) {
      mutateReceipt(ctx, receipt, existing);
      return;
    }
  }
  const resolvedApprovalId = approvalId && isUuid(approvalId) ? approvalId : undefined;
  const receiptId = isUuid(receipt.id) ? receipt.id : deterministicUuid(`receipt:${receipt.id}`);
  const acceptStoredReceipt = (row: DbRecord): void => {
    mutateReceipt(ctx, receipt, row);
  };
  // Sign the identity the row actually persists. Session materialization can derive a UUID
  // without adding a global alias (native labels are scoped), and scope/id resolution can also
  // happen after appendReceipt's optimistic signature. Both the RPC fragments and fallback
  // signature must use these durable references, not the caller's aliases.
  const signingReceipt: ToolCallReceipt = {
    ...normalized,
    id: receiptId,
    workspaceId: refs.workspaceId,
    projectId: refs.projectId,
    actorId: refs.actorId,
    sessionId,
    approvalId: resolvedApprovalId
  };
  let sequenced = signingReceipt;
  if (approvalDecision && (!resolvedApprovalId || typeof ctx.client.rpc !== "function")) {
    throw new Error("Atomic approval decisions require a durable approval id and RPC support.");
  }
  const confirmApprovalDecision = async (returned?: unknown): Promise<void> => {
    if (!approvalDecision) return;
    let row = returned as DbRecord | undefined;
    if (!row) {
      // An interrupted response is not proof of rollback. Reconcile BOTH halves by the
      // exact receipt id; a pre-existing orphan receipt must never bless a pending decision.
      const { data, error } = await ctx.client.from("approval_requests").select("*")
        .eq("id", resolvedApprovalId!).eq("workspace_id", refs.workspaceId)
        .eq("decision_receipt_id", receiptId).maybeSingle() as SupabaseResult<DbRecord>;
      if (error) throw new Error(`Atomic approval decision reconciliation failed: ${redactDiagnosticsText(error.message)}`);
      row = data ?? undefined;
    }
    if (!row || row.id !== resolvedApprovalId || row.workspace_id !== refs.workspaceId
      || (row.project_id !== null && row.project_id !== (refs.projectId ?? null))
      || row.decision_receipt_id !== receiptId || row.status !== approvalDecision.decision
      || row.decision_reason !== (approvalDecision.reason ?? null)
      || row.decided_by !== (approvalDecision.decision === "expired" ? null : refs.ownerId)) {
      throw new Error("Atomic approval decision has no matching durable decision and receipt.");
    }
    approvalDecision.onCommitted(row);
  };
  const sameTimestamp = (actual: unknown, expected: string | undefined): boolean => {
    if (expected === undefined) return actual === null;
    if (typeof actual !== "string") return false;
    const actualMs = Date.parse(actual);
    const expectedMs = Date.parse(expected);
    return Number.isFinite(actualMs) && Number.isFinite(expectedMs) && actualMs === expectedMs;
  };
  const receiptRowMatchesExactIdentity = (row: DbRecord): boolean => {
    if (!isReceiptAtomicAppendRow(row, {
      id: receiptId,
      workspaceId: refs.workspaceId,
      projectId: refs.projectId ?? null,
      actorId: refs.actorId,
      sessionId: sessionId ?? null,
      toolName: signingReceipt.toolName,
      risk: signingReceipt.riskLevel,
      inputHash: signingReceipt.inputHash,
      status: signingReceipt.status
    })) return false;
    if (
      row.owner_id !== refs.ownerId
      || row.scope !== (refs.projectId ? "project" : "global")
      || row.approval_id !== (resolvedApprovalId ?? null)
      || row.output_hash !== (signingReceipt.outputHash ?? null)
      || row.idempotency_key !== (signingReceipt.idempotencyKey ?? null)
      || row.request_hash !== (signingReceipt.requestHash ?? null)
      || !sameTimestamp(row.started_at, signingReceipt.startedAt)
      || !sameTimestamp(row.completed_at, signingReceipt.completedAt)
      || stableJson(row.safe_summary) !== stableJson(signingReceipt.safeSummary ?? null)
      || stableJson(row.metadata) !== stableJson(signingReceipt.metadata ?? {})
    ) return false;
    const recomputed = recomputeReceiptHash({
      ...signingReceipt,
      approvalId: resolvedApprovalId,
      previousReceiptHash: getRowString(row, "previous_receipt_hash"),
      sequence: getRowNumber(row, "sequence")
    });
    return row.receipt_hash === recomputed.receiptHash;
  };
  const reconcileReceiptById = async (label: string): Promise<DbRecord | undefined> => {
    let data: DbRecord | null;
    try {
      data = await retryTransientRead(async () => {
        let query = ctx.client
          .from("tool_call_receipts")
          .select("*")
          .eq("id", receiptId)
          .eq("workspace_id", refs.workspaceId)
          .eq("actor_id", refs.actorId);
        query = nullableEq(query, "project_id", refs.projectId);
        query = nullableEq(query, "session_id", sessionId);
        const { data: receiptRow, error } = await query.limit(1).maybeSingle() as SupabaseResult<DbRecord>;
        if (error) throw error;
        return receiptRow ?? null;
      }, {
        retries: RECEIPT_LEDGER_LOOKUP_RETRIES,
        baseMs: RECEIPT_LEDGER_LOOKUP_RETRY_BASE_MS
      });
    } catch (error) {
      const message = redactDiagnosticsText(
        transientErrorMessage(error) || "Receipt identity reconciliation failed without a safe diagnostic."
      );
      throw new Error(`tool_call_receipts ${label} failed: ${message}`);
    }
    if (!data) return undefined;
    if (!receiptRowMatchesExactIdentity(data)) {
      throw new Error(`tool_call_receipts ${label} found receipt identity mismatch for ${receiptId}`);
    }
    return data;
  };
  // Deployments may run application code before the forward migration, while test and adapter
  // clients often expose one generic rpc method without implementing this function. Treat the
  // ordinary receipt atomic path as an optimization. Approval decisions require the new RPC;
  // only a complete exact receipt AND matching decision prove their success.
  // Every RPC error or unusable response first reconciles the deterministic receipt id; only an
  // authoritative absence may fall through to the legacy path below.
  let atomicAppendAvailable = typeof ctx.client.rpc === "function";
  let receiptHashFields: Record<string, string> | undefined;
  for (let attempt = 0; attempt < RECEIPT_INSERT_MAX_ATTEMPTS; attempt += 1) {
    let insertError: { message: string } | null = null;
    if (atomicAppendAvailable) {
      receiptHashFields ??= receiptStableJsonFields({
        ...signingReceipt,
        approvalId: resolvedApprovalId
      });
      const rpcName = approvalDecision ? "append_approval_decision_atomic" : RECEIPT_ATOMIC_APPEND_RPC;
      ctx.recordStoreWrite(rpcName, "rpc");
      let rpcResult: SupabaseResult<DbRecord | DbRecord[]> | undefined;
      let rpcFailure: unknown;
      try {
        rpcResult = await ctx.client.rpc(rpcName, {
          p_id: receiptId,
          p_workspace_id: refs.workspaceId,
          p_project_id: refs.projectId ?? null,
          p_owner_id: refs.ownerId,
          p_scope: refs.projectId ? "project" : "global",
          p_actor_id: refs.actorId,
          p_session_id: sessionId ?? null,
          p_approval_id: resolvedApprovalId ?? null,
          p_tool_name: signingReceipt.toolName,
          p_risk: signingReceipt.riskLevel,
          p_input_hash: signingReceipt.inputHash,
          p_output_hash: signingReceipt.outputHash ?? null,
          p_status: signingReceipt.status,
          p_idempotency_key: signingReceipt.idempotencyKey ?? null,
          p_request_hash: signingReceipt.requestHash ?? null,
          p_safe_summary: signingReceipt.safeSummary ?? null,
          p_metadata: signingReceipt.metadata ?? {},
          p_started_at: signingReceipt.startedAt,
          p_completed_at: signingReceipt.completedAt ?? null,
          p_receipt_hash_fields: receiptHashFields,
          ...(approvalDecision ? {
            p_decision: approvalDecision.decision,
            p_reason: approvalDecision.reason ?? null,
            p_owner_override: approvalDecision.ownerOverride ?? false
          } : {})
        }) as SupabaseResult<DbRecord | DbRecord[]>;
      } catch (error) {
        rpcFailure = error;
        // Reconcile exact durable identity before deciding whether retry/fallback is safe.
      }
      const payload = Array.isArray(rpcResult?.data) ? rpcResult.data[0] : rpcResult?.data;
      const inserted = approvalDecision ? payload?.receipt as DbRecord | undefined : payload;
      if (!rpcResult?.error && inserted && receiptRowMatchesExactIdentity(inserted)) {
        await confirmApprovalDecision(payload?.approval);
        acceptStoredReceipt(inserted);
        return;
      }
      const reconciled = await reconcileReceiptById("atomic append reconciliation");
      if (reconciled) {
        await confirmApprovalDecision();
        acceptStoredReceipt(reconciled);
        return;
      }
      if (approvalDecision) {
        // Never degrade a transactional decision into the old receipt-then-decision writes.
        // Missing migration, denied transition and ambiguous network results all fail closed.
        const detail = redactDiagnosticsText(transientErrorMessage(rpcResult?.error ?? rpcFailure)
          || "RPC returned no exact receipt and decision");
        throw new Error(`Atomic approval decision failed: ${detail}`);
      }
      atomicAppendAvailable = false;
    }

    if (!atomicAppendAvailable) {
      let data: DbRecord | null;
      try {
        data = await retryTransientRead(async () => {
          let query = ctx.client
            .from("tool_call_receipts")
            .select("receipt_hash, sequence")
            .eq("workspace_id", refs.workspaceId)
            .eq("actor_id", refs.actorId)
            .order("sequence", { ascending: false })
            .limit(1);
          query = nullableEq(query, "project_id", refs.projectId);
          query = nullableEq(query, "session_id", sessionId);
          const { data: ledgerRow, error } = await query.maybeSingle() as SupabaseResult<DbRecord>;
          if (error) throw error;
          return ledgerRow ?? null;
        }, {
          retries: RECEIPT_LEDGER_LOOKUP_RETRIES,
          baseMs: RECEIPT_LEDGER_LOOKUP_RETRY_BASE_MS
        });
      } catch (error) {
        const message = redactDiagnosticsText(
          transientErrorMessage(error) || "Receipt ledger lookup failed without a safe diagnostic."
        );
        throw new Error(`tool_call_receipts ledger lookup failed: ${message}`);
      }
      sequenced = recomputeReceiptHash({
        ...signingReceipt,
        approvalId: resolvedApprovalId,
        previousReceiptHash: getRowString(data ?? {}, "receipt_hash"),
        sequence: getRowNumber(data ?? {}, "sequence") + 1
      });
      const row = {
        id: receiptId,
        ...scopedRow(refs, { scope: refs.projectId ? "project" : "global" }),
        actor_id: refs.actorId,
        session_id: sessionId ?? null,
        approval_id: resolvedApprovalId ?? null,
        tool_name: sequenced.toolName,
        risk: sequenced.riskLevel,
        input_hash: sequenced.inputHash,
        output_hash: sequenced.outputHash ?? null,
        status: sequenced.status,
        previous_receipt_hash: sequenced.previousReceiptHash ?? null,
        receipt_hash: sequenced.receiptHash ?? hashReceipt(sequenced),
        idempotency_key: sequenced.idempotencyKey ?? null,
        request_hash: sequenced.requestHash ?? null,
        sequence: sequenced.sequence ?? null,
        safe_summary: sequenced.safeSummary ?? null,
        metadata: sequenced.metadata ?? {},
        started_at: sequenced.startedAt,
        completed_at: sequenced.completedAt ?? null
      };
      ctx.recordStoreWrite("tool_call_receipts", "insert");
      const result = await ctx.client
        .from("tool_call_receipts")
        .insert(row)
        .select("*")
        .single() as SupabaseResult<DbRecord>;
      insertError = result.error;
      if (!insertError && result.data) {
        acceptStoredReceipt(result.data);
        return;
      }
    }
    if (insertError) {
      const reconciled = await reconcileReceiptById("legacy insert reconciliation");
      if (reconciled) {
        acceptStoredReceipt(reconciled);
        return;
      }
    }
    if (!isTransientReceiptInsertError(insertError)) {
      throw new Error(`tool_call_receipts insert failed: ${insertError?.message ?? "unknown error"}`);
    }
    if (signingReceipt.idempotencyKey) {
      const duplicate = await findExistingIdempotentReceipt("idempotency duplicate lookup");
      if (duplicate) {
        acceptStoredReceipt(duplicate);
        return;
      }
    }
    if (attempt === RECEIPT_INSERT_MAX_ATTEMPTS - 1) {
      throw new Error(`tool_call_receipts insert failed: ${insertError?.message ?? "unknown error"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, receiptInsertRetryDelayMs(attempt)));
  }
}

// P2.A5: workspace-level usage aggregate per retrieved source. The record id is
// deterministic over (workspace, sourceKind, sourceId), so this upsert-by-id is
// idempotent against the table's natural unique constraint.
export async function persistRetrievalUsage(ctx: SupabaseStoreContext, record: RetrievalUsageRecord) {
  const scope = await ctx.resolveScope(record.workspaceId, record.projectId);
  await ctx.upsert("retrieval_usage_records", {
    id: isUuid(record.id) ? record.id : deterministicUuid(`retrieval-usage:${record.id}`),
    ...scopedRow(scope, record),
    owner_id: scope.ownerId,
    source_kind: record.sourceKind,
    source_id: record.sourceId,
    use_count: record.useCount,
    last_used_at: record.lastUsedAt,
    injection_count: record.injectionCount ?? 0,
    used_after_injection_count: record.usedAfterInjectionCount ?? 0,
    unused_injection_count: record.unusedInjectionCount ?? 0,
    used_without_injection_count: record.usedWithoutInjectionCount ?? 0,
    last_injected_at: record.lastInjectedAt ?? null,
    last_used_after_injection_at: record.lastUsedAfterInjectionAt ?? null,
    last_unused_injection_at: record.lastUnusedInjectionAt ?? null,
    last_used_without_injection_at: record.lastUsedWithoutInjectionAt ?? null,
    created_at: record.createdAt,
    updated_at: record.updatedAt
  });
}

export async function persistRetrievalReceipt(ctx: SupabaseStoreContext, receipt: RetrievalReceipt) {
  const workspaceId = ctx.resolveAlias(receipt.workspaceId);
  const projectId = receipt.projectId ? ctx.resolveAlias(receipt.projectId) : undefined;
  const scope = await ctx.resolveScope(workspaceId, projectId);
  const actorId = receipt.actorId ? ctx.resolveAlias(receipt.actorId) : undefined;
  ctx.recordStoreWrite("retrieval_receipts", "upsert");
  const { data, error } = await ctx.client
    .from("retrieval_receipts")
    .upsert({
      id: isUuid(receipt.id) ? receipt.id : deterministicUuid(`retrieval-receipt:${receipt.id}`),
      ...scopedRow(scope, receipt),
      owner_id: scope.ownerId,
      actor_id: actorId && isUuid(actorId) ? actorId : null,
      surface: receipt.surface,
      task: receipt.task ?? null,
      task_hint: receipt.taskHint ?? null,
      event_name: receipt.eventName ?? null,
      query: receipt.query,
      budget: receipt.budget,
      item_ids: receipt.itemIds,
      citation_ids: receipt.citationIds,
      truncated: receipt.truncated,
      cache_status: receipt.cacheStatus,
      source_counts: receipt.sourceCounts,
      metadata: receipt.metadata ?? {},
      created_at: receipt.createdAt
    }, { onConflict: "id" })
    .select("*")
    .single() as SupabaseResult<DbRecord>;
  if (error) throw new Error(`retrieval_receipts upsert failed: ${error.message}`);
  if (data) {
    const stored = mapRetrievalReceiptRow(data);
    Object.assign(receipt, stored);
  }
}

export function mutateReceipt(ctx: SupabaseStoreContext, receipt: ToolCallReceipt, row: DbRecord) {
  const previousId = receipt.id;
  const stored = mapReceiptRow(row);
  // Native omission recovery can remove metadata entirely. Publish that absence too,
  // rather than retaining the caller's pre-write value beside the stored signature.
  if (!Object.hasOwn(stored, "metadata")) delete receipt.metadata;
  Object.assign(receipt, stored);
  ctx.idAliases.set(previousId, stored.id);
  if (isUuid(stored.id)) ctx.persistedReceiptIds.add(stored.id);
  // The row landed, so its write prerequisite is spent — release it as soon as we know, rather
  // than waiting for the drain to settle. Dependents already captured the sequence at enqueue
  // time, and a settled sequence is inert either way.
  //
  // This is the SUCCESS half of the reclaim only. A receipt whose insert fails never reaches
  // here; the settle seam (supabase-store `settlePendingWrites`) clears the whole map once every
  // queued write has settled, which is what actually bounds it to in-flight writes.
  ctx.receiptWriteSequences.delete(previousId);
  ctx.receiptWriteSequences.delete(stored.id);
  const index = ctx.dataset.receipts.findIndex((item) => item.id === previousId || item.id === stored.id);
  if (index >= 0) {
    ctx.dataset.receipts[index] = receipt;
  } else {
    ctx.dataset.receipts.push(receipt);
  }
}

export function mapReceiptRow(row: DbRecord): ToolCallReceipt {
  const receipt: ToolCallReceipt = {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: getRowString(row, "project_id"),
    actorId: String(row.actor_id),
    sessionId: getRowString(row, "session_id"),
    toolName: String(row.tool_name),
    riskLevel: String(row.risk) as ToolCallReceipt["riskLevel"],
    inputHash: String(row.input_hash),
    outputHash: getRowString(row, "output_hash"),
    approvalId: getRowString(row, "approval_id"),
    status: String(row.status) as ToolCallReceipt["status"],
    idempotencyKey: getRowString(row, "idempotency_key"),
    requestHash: getRowString(row, "request_hash"),
    sequence: row.sequence === null || row.sequence === undefined ? undefined : getRowNumber(row, "sequence"),
    // PostgREST renders a `timestamptz` as `…+00:00` with trailing fractional zeros trimmed, which
    // is NOT the spelling the hash was taken over. Emit the canonical form so every downstream
    // recomputation (recovery metadata, skill attribution, the version ledger) can verify.
    startedAt: canonicalReceiptTimestamp(String(row.started_at)),
    completedAt: canonicalReceiptTimestamp(getRowString(row, "completed_at")),
    previousReceiptHash: getRowString(row, "previous_receipt_hash"),
    receiptHash: getRowString(row, "receipt_hash"),
    safeSummary: getRowOptionalObject(row, "safe_summary") as ToolCallReceipt["safeSummary"],
    metadata: getRowObject(row, "metadata")
  };
  // The column default turns omitted metadata into `{}`. Preserve an explicitly signed empty
  // object, but recover omission when (and only when) the stored hash proves that was the signed
  // shape. Check the raw JSON value: getRowObject also maps arrays and scalars to `{}`, which
  // must not make tampered metadata eligible for omission recovery.
  const rawMetadata = row.metadata;
  if (
    rawMetadata !== null
    && typeof rawMetadata === "object"
    && !Array.isArray(rawMetadata)
    && Object.keys(rawMetadata).length === 0
    && receipt.receiptHash
  ) {
    const { receiptHash, ...withEmptyMetadata } = receipt;
    if (hashReceipt(withEmptyMetadata) !== receiptHash) {
      const { metadata: _metadata, ...withoutMetadata } = withEmptyMetadata;
      if (hashReceipt(withoutMetadata) === receiptHash) return { ...withoutMetadata, receiptHash };
    }
  }
  return receipt;
}
