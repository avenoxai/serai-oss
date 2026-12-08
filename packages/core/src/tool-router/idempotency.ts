import { planToolRoute } from "../context.js";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import type {
  HubDataset,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolInspectionTrace,
  ToolInvocationEnrichment
} from "../types.js";
import { IdempotencyConflictError, ReceiptDurabilityUnconfirmedError } from "./recovery.js";
import type { EnrichedToolInvocationResult, ToolInvocationInput } from "./types.js";

// Preserve the existing import path and constructor identity for receipt replay callers.
export { ReceiptDurabilityUnconfirmedError } from "./recovery.js";

/**
 * How many durable candidates the point read may pull when the session predicate is dropped. The
 * per-session ledger key is unique, so this is "how many sessions of the same actor could have
 * touched one key" — a handful in any real retry story, and the window must stay bounded because
 * this read sits on the hot governed-invocation path.
 */
export const DURABLE_IDEMPOTENCY_CANDIDATE_LIMIT = 10;

/**
 * ONE selection rule, applied identically to snapshot rows and to durable candidates, so replay is
 * deterministic no matter which process or which row order the ledger hands back:
 *
 *   1. the caller's concrete OWN session wins outright when it has a receipt under this key;
 *      an omitted session supplies no ownership preference;
 *   2. otherwise a FINAL receipt (executed / failed) beats a non-final holder, so a stale dangling
 *      `planned` row left by a crashed sibling session cannot mask a real prior side effect and
 *      turn a legitimate replay into a "non-final holder" conflict;
 *   3. otherwise the NEWEST strict startedAt instant, with valid instants before unavailable
 *      timestamps and binary receipt id ascending for equal instants or unavailable times.
 *
 * The durable read orders by `started_at` desc / `id` asc and merges a bounded window. This
 * selector uses only timestamp precision present in those hydrated rows; it does not change
 * durable timestamp canonicalization or recover precision already lost during hydration.
 */
export function selectPriorReceiptForKey(
  candidates: readonly ToolCallReceipt[],
  sessionId: string | undefined
): ToolCallReceipt | undefined {
  const ownSession = sessionId === undefined ? undefined : candidates.find((item) => item.sessionId === sessionId);
  if (ownSession) return ownSession;
  const isFinal = (item: ToolCallReceipt) => item.status === "executed" || item.status === "failed";
  return [...candidates].sort((left, right) => {
    if (isFinal(left) !== isFinal(right)) return isFinal(left) ? -1 : 1;
    const leftAt = isoInstantToEpochNanos(left.startedAt);
    const rightAt = isoInstantToEpochNanos(right.startedAt);
    if (leftAt !== null && rightAt !== null && leftAt !== rightAt) return leftAt > rightAt ? -1 : 1;
    if ((leftAt === null) !== (rightAt === null)) return leftAt === null ? 1 : -1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  })[0];
}

type IdempotentFinalReceiptParams = {
  dataset: HubDataset;
  invocation: ToolInvocationInput;
  tool: ToolCatalogEntry;
  inputHash: string;
  enrichment: ToolInvocationEnrichment;
  inspection: ToolInspectionTrace;
};

function receiptAdmittedToolIdentity(receipt: ToolCallReceipt, toolName: string): boolean {
  if (receipt.metadata?.targetToolName === toolName) return true;
  // A provider-only invocation is admitted against a provisional `mcp.<slug>` identity, then
  // discovery replaces it with the connection-qualified target that is stored as targetToolName.
  // The final receipt records BOTH decisions. An honest retry reaches this guard before discovery,
  // so match the identity that was actually admitted — but only on receipts that prove the resolved
  // identity re-evaluation happened. Different inputs remain conflicts via targetInputHash below.
  return receipt.metadata?.resolvedIdentityPolicyReevaluation === true &&
    receipt.metadata?.provisionalTargetToolName === toolName;
}

export function replayIdempotentFinalReceipt(
  params: IdempotentFinalReceiptParams
): EnrichedToolInvocationResult | undefined {
  const { dataset, invocation, tool, inputHash, enrichment, inspection } = params;
  // Idempotency reservation check BEFORE any execution path. A bare-key receipt is the
  // final execution record for this scoped key: same tool+input replays it without a new
  // side effect; anything else fails closed here instead of executing and then returning
  // a prior receipt that lies about what ran.
  if (!invocation.idempotencyKey) return undefined;
  // SCOPE DECISION (A6): dedupe on workspace + project + actor + key, NOT on session.
  // The durable unique index includes session_id, so two sessions MAY each hold a receipt under
  // the same key — but the retry this guard exists to stop is precisely the one a session cannot
  // see: a crashed/restarted process re-issues the identical call under a NEW session id, and a
  // session-scoped match would report "key unused" and fire the side effect a second time. An
  // idempotency key is the CALLER's dedupe token for one logical effect; scoping it to a session
  // makes it silently weaker than the contract it advertises.
  //
  // OWNED BEHAVIOR CHANGE, not a no-op: widening the scope also widens the CONFLICT surface.
  // Same actor + same key + different session + different tool-or-input now raises
  // IdempotencyConflictError where the session-scoped guard executed happily. That is the
  // intended contract — a reused key that meant something else is exactly the case that must
  // fail closed, and the previous behavior only looked safe because the guard could not see the
  // other session's receipt. Callers that legitimately want independent effects must mint
  // independent keys. Pinned by the cross-session conflict tests in
  // test/tool-router-idempotency.test.ts.
  const scopedToKey = dataset.receipts.filter(
    (item) =>
      item.workspaceId === invocation.workspaceId &&
      item.projectId === invocation.projectId &&
      item.actorId === invocation.actorId &&
      item.idempotencyKey === invocation.idempotencyKey
  );
  const priorFinal = selectPriorReceiptForKey(scopedToKey, invocation.sessionId);
  if (!priorFinal) return undefined;
  if (priorFinal.status !== "executed" && priorFinal.status !== "failed") {
    throw new IdempotencyConflictError(
      `Idempotency key "${invocation.idempotencyKey}" is already held by a non-final receipt ${priorFinal.id} (status ${priorFinal.status}); retry with a fresh idempotency key.`
    );
  }
  if (
    !receiptAdmittedToolIdentity(priorFinal, tool.name) ||
    priorFinal.metadata?.targetInputHash !== inputHash
  ) {
    throw new IdempotencyConflictError(
      `Idempotency key "${invocation.idempotencyKey}" was already used by receipt ${priorFinal.id} for a different tool or input; refusing to execute a new side effect under a reused key.`
    );
  }
  // A prior FAILED receipt (adapter_failed / timed_out) may have produced a partial effect.
  // Neither replaying success nor recommending a fresh key is safe: reconcile this exact
  // invocation before another attempt. Only a prior EXECUTED receipt is safe to replay.
  if (priorFinal.status === "failed") {
    throw new ReceiptDurabilityUnconfirmedError(
      `Idempotency key "${invocation.idempotencyKey}" is held by a prior FAILED receipt ${priorFinal.id}; that attempt may have produced a partial side effect. Reconcile the original invocation before retrying with the same idempotency key.`
    );
  }
  if (invocation.approvalId && !invocation.store.consumeApproval(invocation.approvalId, priorFinal.id)) {
    throw new ReceiptDurabilityUnconfirmedError(`Approval ${invocation.approvalId} could not be consumed while replaying final receipt ${priorFinal.id}; reconcile the original invocation and retry only with the same idempotency key or approval id.`);
  }
  const output = {
    replayed: true,
    priorReceiptId: priorFinal.id,
    outputHash: priorFinal.outputHash
  };
  return {
    decision: "executed",
    reason: `${invocation.toolName} idempotent replay: receipt ${priorFinal.id} already recorded this invocation; no new side effect was executed.`,
    plan: planToolRoute(tool),
    inputHash,
    output,
    receipt: priorFinal,
    enrichment,
    inspection
  };
}

/**
 * Preserve the synchronous snapshot scan as the common fast path, then point-read the durable
 * receipt ledger before treating a caller-supplied idempotency key as unused. Supabase hydration
 * intentionally omits the large receipts facet, so a cold process cannot distinguish "absent"
 * from "not hydrated" without this targeted lookup. Backends that hydrate the whole ledger omit
 * the optional ensure hook and retain the existing behavior.
 *
 * The point read is issued with `sessionScope: "any"`. The cold-process case this exists for is
 * exactly a restart, and a restart mints a NEW session id: filtering the durable row by the
 * caller's current session would make the fallback miss the one receipt it was added to find and
 * let the retry re-fire the side effect. Matching is workspace + project + actor + key; the
 * tool/input-hash conflict check in the replay above still fails closed on a reused key, so a
 * cross-session hit can replay a prior effect but can never launder a different one.
 */
export async function replayIdempotentFinalReceiptWithDurableFallback(
  params: IdempotentFinalReceiptParams
): Promise<EnrichedToolInvocationResult | undefined> {
  if (!params.invocation.idempotencyKey) return undefined;
  const ensureReceiptLoaded = params.invocation.store.ensureReceiptLoadedByIdempotencyKey;
  // Stores that hydrate the complete ledger have no ensure hook; their snapshot is authoritative.
  if (!ensureReceiptLoaded) return replayIdempotentFinalReceipt(params);

  // A store with an ensure hook deliberately does NOT have a complete receipt snapshot. Always
  // consult its durable authority, even on a cache hit: appendReceipt places optimistic rows in
  // the snapshot before its queued insert settles, and replaying one after a failed flush would
  // falsely claim "already recorded" while the durable ledger remained empty. The hook contract
  // returns only a durably confirmed candidate and fails closed on conflicting optimistic residue.
  const durableCandidate = await ensureReceiptLoaded.call(params.invocation.store, {
    workspaceId: params.invocation.workspaceId,
    projectId: params.invocation.projectId,
    actorId: params.invocation.actorId,
    sessionId: params.invocation.sessionId,
    sessionScope: "any",
    idempotencyKey: params.invocation.idempotencyKey
  });
  if (!durableCandidate) return undefined;

  // Replay against the authoritative selection only. The rest of a partial process cache may
  // contain optimistic or out-of-window rows and cannot participate in precedence decisions.
  return replayIdempotentFinalReceipt({
    ...params,
    dataset: {
      ...params.invocation.store.snapshot(),
      receipts: [durableCandidate]
    }
  });
}
