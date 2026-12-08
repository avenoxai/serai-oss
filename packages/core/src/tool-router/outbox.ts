// R01 — durable outbox / saga + idempotent recovery for the side-effect → receipt →
// approval-consume unit.
//
// The transactional-outbox / saga backbone for one governed tool invocation. The durable record
// (`ToolInvocationOutboxRecord`) is written BEFORE the external side effect runs, so a crash at
// any seam between the side effect and its receipt/approval-consume leaves a recoverable row
// rather than an orphaned effect or a lost approval consume.
//
// Lifecycle (one durable write per transition):
//
//   recordPendingEffect()   → pending_effect    (intent durable; side effect not yet known to run)
//        side effect runs (idempotent if at all possible)
//   markEffectObserved()    → effect_observed   (effect committed; finalization pending)
//   finalize()              → finalized         (final receipt appended + approval consumed)
//
// If the process dies before finalize(), `recoverOutbox()` walks every non-terminal row and
// reconciles it to a terminal state via the PURE `reconcileOutboxEntry` decision function:
//
//   - effect_observed  → finalize (append the ONE final receipt, consume the approval ONCE)
//   - pending_effect + effect-confirmed-by-provider → finalize
//   - pending_effect + NOT confirmed → needs_manual (retain approval; never blind-replay)
//   - finalized / compensated / needs_manual → no-op (terminal; recovery is idempotent)
//
// Running recovery twice is a no-op the second time: the first pass moves the row to a terminal
// state, and `reconcileOutboxEntry` returns `{ action: "noop" }` for every terminal state.
//
// The orchestrator enables this ledger through useOutboxLedger. Receipt idempotency and
// provider effect confirmation are separate contracts.

import { sha256 } from "../receipt.js";
import { isTerminalOutboxState, reconcileOutboxEntry } from "../decisions/outbox.js";
export { isTerminalOutboxState, reconcileOutboxEntry, type ReconcileAction } from "../decisions/outbox.js";
import type {
  ApprovalRequest,
  HubDataset,
  ResourceScope,
  ToolCallReceipt,
  ToolInvocationOutboxRecord,
  UUID
} from "../types.js";

/**
 * The minimal store port the outbox ledger needs. The InMemoryHubStore (and any HubStore)
 * satisfies this structurally; we depend on the narrow surface, not the full HubStore, so the
 * slice stays decoupled and standalone-testable.
 */
export interface ToolInvocationOutboxStorePort {
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  consumeApproval(
    approvalId: UUID,
    receiptId: UUID,
    consumedAt?: string
  ): ApprovalRequest | undefined;
  releaseApprovalConsumption(approvalId: UUID, receiptId: UUID): ApprovalRequest | undefined;
  releaseApprovalConsumptionReservation?(
    approvalId: UUID,
    reservationId: UUID
  ): Promise<ApprovalRequest | undefined>;
  appendToolInvocationOutboxRecord?(
    record: ToolInvocationOutboxRecord
  ): ToolInvocationOutboxRecord | void | Promise<ToolInvocationOutboxRecord | void>;
  flush?(): Promise<void>;
}

/** Probe a provider/native side effect for whether it actually committed, used during recovery. */
export type EffectConfirmer = (record: ToolInvocationOutboxRecord) => boolean | Promise<boolean>;


function ensureCollection(dataset: HubDataset): ToolInvocationOutboxRecord[] {
  dataset.toolInvocationOutbox ??= [];
  return dataset.toolInvocationOutbox;
}

export interface DatasetHost {
  readonly dataset: HubDataset;
}

export interface RecordPendingEffectInput {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  scope: ResourceScope;
  actorId: UUID;
  sessionId?: UUID;
  toolName: string;
  provider: string;
  inputHash: string;
  idempotent: boolean;
  finalReceiptId: UUID;
  approvalId?: UUID;
  providerIdempotencyKey?: string;
  inputPayload?: Record<string, unknown>;
  now?: string;
}


/**
 * Store-backed durable outbox ledger. Operates on a dataset host (the in-memory / JSONL store).
 * Each method is one durable transition; `recoverOutbox` is the idempotent recovery worker.
 */
export class ToolInvocationOutboxLedger {
  constructor(private readonly host: DatasetHost) {}

  private get records(): ToolInvocationOutboxRecord[] {
    return ensureCollection(this.host.dataset);
  }

  get(id: UUID): ToolInvocationOutboxRecord | undefined {
    return this.records.find((row) => row.id === id);
  }

  list(): ToolInvocationOutboxRecord[] {
    return [...this.records];
  }

  /**
   * Step 1 — record intent durably BEFORE the side effect runs. Idempotent on `id`: re-recording
   * the same id (e.g. a retry that re-enters before the first write was observed) returns the
   * existing row rather than duplicating it.
   */
  recordPendingEffect(input: RecordPendingEffectInput): ToolInvocationOutboxRecord {
    const existing = this.get(input.id);
    if (existing) {
      if (
        existing.workspaceId !== input.workspaceId ||
        existing.projectId !== input.projectId ||
        existing.actorId !== input.actorId ||
        existing.sessionId !== input.sessionId ||
        existing.toolName !== input.toolName ||
        existing.inputHash !== input.inputHash ||
        existing.finalReceiptId !== input.finalReceiptId ||
        existing.providerIdempotencyKey !== input.providerIdempotencyKey ||
        sha256(existing.inputPayload ?? {}) !== sha256(input.inputPayload ?? {})
      ) {
        throw new Error(`Tool invocation outbox record ${input.id} is already bound to a different invocation payload.`);
      }
      return existing;
    }
    const now = input.now ?? new Date().toISOString();
    const record: ToolInvocationOutboxRecord = {
      id: input.id,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.scope,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: input.toolName,
      provider: input.provider,
      inputHash: input.inputHash,
      idempotent: input.idempotent,
      finalReceiptId: input.finalReceiptId,
      approvalId: input.approvalId,
      providerIdempotencyKey: input.providerIdempotencyKey,
      inputPayload: input.inputPayload,
      state: "pending_effect",
      attemptCount: 1,
      createdAt: now,
      updatedAt: now
    };
    this.records.push(record);
    return record;
  }

  /**
   * Step 2 — the side effect committed; durably observe it. Idempotent: re-marking a row already
   * past pending_effect is a no-op that returns the current row.
   */
  markEffectObserved(
    id: UUID,
    effect: { providerTraceId?: string; outputHash?: string; now?: string }
  ): ToolInvocationOutboxRecord {
    const record = this.requireRecord(id);
    if (record.state !== "pending_effect") return record;
    record.state = "effect_observed";
    record.providerTraceId = effect.providerTraceId ?? record.providerTraceId;
    record.outputHash = effect.outputHash ?? record.outputHash;
    record.updatedAt = effect.now ?? new Date().toISOString();
    return record;
  }

  markNoEffectObserved(
    id: UUID,
    result: { disposition: "accepted_noop" | "stale" | "rejected"; result: Record<string, unknown>; now?: string }
  ): ToolInvocationOutboxRecord {
    const record = this.requireRecord(id);
    if (record.state !== "pending_effect") return record;
    record.state = "no_effect_observed";
    record.resultEnvelope = {
      proposalHash: record.inputHash,
      disposition: result.disposition,
      result: result.result
    };
    record.updatedAt = result.now ?? new Date().toISOString();
    return record;
  }

  /**
   * Step 3 — finalize: append the ONE final receipt (using the pre-allocated finalReceiptId) and
   * consume the approval EXACTLY ONCE. Idempotent: a row already finalized returns without
   * re-appending or re-consuming. The final receipt is only appended once because the row guards
   * the transition; the consume is exactly-once because the store consume keys on the reservation
   * id (the finalReceiptId pinned at reserve time).
   */
  finalize(
    store: ToolInvocationOutboxStorePort,
    id: UUID,
    buildReceipt: (record: ToolInvocationOutboxRecord) => ToolCallReceipt,
    options?: { consumeApproval?: boolean; now?: string }
  ): { record: ToolInvocationOutboxRecord; receipt?: ToolCallReceipt; consumed: boolean } {
    const record = this.requireRecord(id);
    if (isTerminalOutboxState(record.state)) {
      // Already terminal — recovery / retry must not append a second receipt or double-consume.
      return { record, consumed: false };
    }
    const now = options?.now ?? new Date().toISOString();
    const receipt = store.appendReceipt(buildReceipt(record));
    let consumed = false;
    const shouldConsume = options?.consumeApproval ?? Boolean(record.approvalId);
    if (shouldConsume && record.approvalId) {
      // Consume keyed on the pre-allocated final receipt id — the same logical owner that took the
      // reservation. The store collapses a re-consume by the same id to a single consume.
      const approval = store.consumeApproval(record.approvalId, record.finalReceiptId, now);
      consumed = Boolean(approval);
    }
    record.state = "finalized";
    record.outputHash = record.outputHash ?? receipt.outputHash;
    record.updatedAt = now;
    return { record, receipt, consumed };
  }

  /**
   * Compensate a pending unit whose side effect never committed: release the approval reservation
   * so it is not orphaned, and move the row to the terminal `compensated` state.
   */
  compensate(
    store: ToolInvocationOutboxStorePort,
    id: UUID,
    options?: { reason?: string; now?: string; releaseApproval?: boolean }
  ): ToolInvocationOutboxRecord {
    const record = this.requireRecord(id);
    if (isTerminalOutboxState(record.state)) return record;
    // Once an effect has been observed, no later request-local rejection or ambiguity may
    // downgrade it or release its approval owner. Only finalization can advance this state.
    if (record.state === "effect_observed") return record;
    if (record.approvalId && options?.releaseApproval !== false) {
      store.releaseApprovalConsumption(record.approvalId, record.finalReceiptId);
    }
    record.state = "compensated";
    record.lastError = options?.reason ?? record.lastError;
    record.updatedAt = options?.now ?? new Date().toISOString();
    return record;
  }

  markNeedsManual(id: UUID, reason: string, now?: string): ToolInvocationOutboxRecord {
    const record = this.requireRecord(id);
    if (isTerminalOutboxState(record.state)) return record;
    if (record.state === "effect_observed" || record.state === "no_effect_observed") return record;
    record.state = "needs_manual";
    record.lastError = reason;
    record.updatedAt = now ?? new Date().toISOString();
    return record;
  }

  /**
   * The idempotent recovery worker. Walks every non-terminal row and reconciles it to a terminal
   * state via `reconcileOutboxEntry`. Running it twice is a no-op the second time because the
   * first pass drives every row terminal and the decision function returns `noop` for terminals.
   *
   * - `confirmEffect`: probe whether a pending-effect's side effect actually committed.
   * - `buildReceipt`: construct the final receipt for a finalize action.
   */
  async recoverOutbox(
    store: ToolInvocationOutboxStorePort,
    deps: {
      confirmEffect?: EffectConfirmer;
      buildReceipt: (record: ToolInvocationOutboxRecord) => ToolCallReceipt;
      now?: string;
    }
  ): Promise<RecoveryReport> {
    const report: RecoveryReport = { finalized: [], compensated: [], needsManual: [], skipped: [] };
    for (const record of this.records) {
      if (isTerminalOutboxState(record.state)) {
        report.skipped.push(record.id);
        continue;
      }
      const confirmed =
        record.state === "pending_effect" && deps.confirmEffect
          ? Boolean(await deps.confirmEffect(record))
          : false;
      const decision = reconcileOutboxEntry(record, confirmed);
      switch (decision.action) {
        case "finalize": {
          const finalized = this.finalize(store, record.id, deps.buildReceipt, { now: deps.now });
          await this.persistRecoveryTransition(store, finalized.record);
          report.finalized.push(record.id);
          break;
        }
        case "finalize_no_effect": {
          const receipt = store.appendReceipt(deps.buildReceipt(record));
          await store.flush?.();
          await this.releaseReservationDurably(store, record);
          const compensated = this.compensate(store, record.id, {
            reason: decision.reason,
            now: deps.now,
            releaseApproval: false
          });
          compensated.outputHash = compensated.outputHash ?? receipt.outputHash;
          await this.persistRecoveryTransition(store, compensated);
          report.compensated.push(record.id);
          break;
        }
        case "compensate": {
          await this.releaseReservationDurably(store, record);
          const compensated = this.compensate(store, record.id, {
            reason: decision.reason,
            now: deps.now,
            releaseApproval: false
          });
          await this.persistRecoveryTransition(store, compensated);
          report.compensated.push(record.id);
          break;
        }
        case "needs_manual": {
          const manual = this.markNeedsManual(record.id, decision.reason, deps.now);
          await this.persistRecoveryTransition(store, manual);
          report.needsManual.push(record.id);
          break;
        }
        case "noop":
          report.skipped.push(record.id);
          break;
      }
    }
    return report;
  }

  private requireRecord(id: UUID): ToolInvocationOutboxRecord {
    const record = this.get(id);
    if (!record) throw new Error(`Tool invocation outbox record ${id} not found.`);
    return record;
  }

  private async persistRecoveryTransition(
    store: ToolInvocationOutboxStorePort,
    record: ToolInvocationOutboxRecord
  ): Promise<void> {
    await store.appendToolInvocationOutboxRecord?.(record);
    await store.flush?.();
  }

  private async releaseReservationDurably(
    store: ToolInvocationOutboxStorePort,
    record: ToolInvocationOutboxRecord
  ): Promise<void> {
    if (!record.approvalId) return;
    if (store.releaseApprovalConsumptionReservation) {
      await store.releaseApprovalConsumptionReservation(record.approvalId, record.finalReceiptId);
      return;
    }
    store.releaseApprovalConsumption(record.approvalId, record.finalReceiptId);
  }
}

export interface RecoveryReport {
  finalized: UUID[];
  compensated: UUID[];
  needsManual: UUID[];
  skipped: UUID[];
}

/** Stable input hash for an outbox unit, mirroring the receipt hashing convention. */
export function outboxInputHash(toolName: string, input: unknown): string {
  return sha256({ toolName, input });
}
