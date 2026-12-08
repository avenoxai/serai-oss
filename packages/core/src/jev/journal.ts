import { randomUUID } from "node:crypto";
import {
  ADVISORY_SCORER_CLAIM_TOOL,
  ADVISORY_SCORER_DRAW_TOOL,
  ADVISORY_SCORER_RECEIPT_PRODUCER,
  createReceipt,
  isAdvisoryScorerReceipt,
  manualReceiptMetadata
} from "../receipt.js";
import type { HubStore } from "../store.js";
import { scorerHash } from "./canonical.js";
import { JEV_LEDGER_AUTHORITATIVE_BACKENDS as SNAPSHOT_AUTHORITATIVE_BACKENDS } from "./consent.js";
import { JevFailure } from "./protocol.js";
import { replayJevDraw, type JevDrawIdentity, type JevMode, type JevScope, type StoredJevDraw } from "./records.js";

export type JevReceiptStore = Pick<HubStore, "snapshot" | "capabilities" | "appendReceipt" | "ensureScopedReceiptLoadedById">;

/**
 * At most this many Jev draws are claimed per workspace per UTC day, across every project, actor
 * and surface. A code constant bounding egress and vendor cost while every seam is shadow-only; it
 * is not a user control. An exhausted budget writes nothing and returns the incumbent.
 */
export const JEV_DAILY_DRAW_BUDGET = 200;

function utcDayStart(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}
/** The event a draw belongs to, plus the incumbent's content hash, recorded as provenance only. */
export interface JevEventScope extends JevDrawIdentity { readonly incumbentHash: string }
function eventReceiptId(identity: JevDrawIdentity, kind: "claim" | "answer"): string {
  // Identity is tied to a caller-supplied event, NOT to input content or model output.
  const h = scorerHash({ namespace: "jev-receipt.v1", kind, workspaceId: identity.workspaceId, projectId: identity.projectId ?? null, actorId: identity.actorId, eventId: identity.eventId, incumbentArm: identity.incumbentArm });
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export interface JevObservation { readonly receiptId: string; readonly answer: StoredJevDraw }
export type JevReservation =
  | { readonly kind: "acquired"; readonly claimId: string }
  | { readonly kind: "replayed"; readonly observation: JevObservation }
  | { readonly kind: "interrupted"; readonly claimId: string }
  | { readonly kind: "over-budget"; readonly reason: "daily-budget-exhausted" | "daily-budget-unverifiable" };

/**
 * Existing WORM receipt ledger only. No new table, cache-as-authority or schema dependency.
 *
 * A scored event writes two records at most: a claim and one final draw. The claim is its own
 * low-risk record kind (`hub_jev_claim`, write risk, executed): it is made durable BEFORE the vendor
 * call because an answer is a draw that must never be re-asked, and a claim whose answer never
 * lands retires that event id for good. In the ledger that reads as a `hub_jev_claim` with no
 * `hub_jev_draw` for the same event: the process stopped between claim and answer, no answer was
 * recorded, and none will be sampled for that event. The final draw (`hub_jev_draw`, external risk)
 * carries the numbers or the recorded fallback. An event whose request cannot be composed never
 * reaches the journal, so it writes nothing at all.
 */
export function createJevJournal(store: JevReceiptStore, flush: () => Promise<void>) {
  const load = async (scope: JevScope, receiptId: string) => {
    if (SNAPSHOT_AUTHORITATIVE_BACKENDS.has(store.capabilities.backendKind)) {
      return store.snapshot().receipts.find((r) => r.id === receiptId && r.workspaceId === scope.workspaceId && (r.projectId ?? null) === (scope.projectId ?? null) && r.actorId === scope.actorId);
    }
    if (!store.ensureScopedReceiptLoadedById) throw new JevFailure("audit-unavailable");
    // Never call ensureReceiptsLoaded: its service-role read is not scope constrained.
    return store.ensureScopedReceiptLoadedById({ ...scope, receiptId });
  };
  const replay = async (identity: JevDrawIdentity, receiptId: string): Promise<JevObservation> => {
    const receipt = await load(identity, receiptId);
    if (!receipt || receipt.toolName !== ADVISORY_SCORER_DRAW_TOOL || !["executed", "failed"].includes(receipt.status)) throw new JevFailure("audit-unavailable");
    return { receiptId: receipt.id, answer: replayJevDraw(receipt.metadata?.jevDraw, identity) };
  };
  /**
   * Claims this workspace already made today, or undefined when the ledger in hand is not the
   * whole ledger. Counted from claims, not answers: a claim is the commitment to one vendor call.
   */
  const claimsToday = (workspaceId: string): number | undefined => {
    if (!SNAPSHOT_AUTHORITATIVE_BACKENDS.has(store.capabilities.backendKind)) return undefined;
    const since = utcDayStart(new Date());
    return store.snapshot().receipts.filter((receipt) =>
      receipt.workspaceId === workspaceId &&
      receipt.toolName === ADVISORY_SCORER_CLAIM_TOOL &&
      isAdvisoryScorerReceipt(receipt) &&
      Date.parse(receipt.startedAt) >= since
    ).length;
  };
  return {
    replay,
    claimsToday,
    /** Claim the event before any provider call; a stored answer or an earlier claim wins. */
    async claim(scope: JevEventScope, mode: JevMode, inputHash: string): Promise<JevReservation> {
      const claimId = eventReceiptId(scope, "claim");
      const answerId = eventReceiptId(scope, "answer");
      if (await load(scope, answerId)) return { kind: "replayed", observation: await replay(scope, answerId) };
      const prior = await load(scope, claimId);
      if (prior) {
        // The event id is retired by its claim whatever the incumbent is now; only a claim made
        // under another mode is a caller error.
        if (prior.toolName !== ADVISORY_SCORER_CLAIM_TOOL || prior.metadata?.jevMode !== mode) throw new JevFailure("invalid-request");
        return { kind: "interrupted", claimId };
      }
      // Replays and retired events above never spend budget; a new claim does.
      const used = claimsToday(scope.workspaceId);
      if (used === undefined) return { kind: "over-budget", reason: "daily-budget-unverifiable" };
      if (used >= JEV_DAILY_DRAW_BUDGET) return { kind: "over-budget", reason: "daily-budget-exhausted" };
      const nonce = randomUUID();
      store.appendReceipt(createReceipt({
        workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorId, id: claimId, toolName: ADVISORY_SCORER_CLAIM_TOOL, riskLevel: "write", status: "executed",
        idempotencyKey: `jev-claim:${claimId}`,
        input: { mode, eventId: scope.eventId, incumbentArm: scope.incumbentArm },
        metadata: manualReceiptMetadata(ADVISORY_SCORER_RECEIPT_PRODUCER, { jevClaimNonce: nonce, jevMode: mode, incumbentHash: scope.incumbentHash, inputHash, unansweredMeans: "interrupted" })
      }));
      await flush();
      // The atomic append RPC/WORM row decides the winner. A cache hit is never a claim.
      const stored = await load(scope, claimId);
      if (!stored || stored.metadata?.jevClaimNonce !== nonce) return { kind: "interrupted", claimId };
      return { kind: "acquired", claimId };
    },
    async append(identity: JevDrawIdentity, answer: StoredJevDraw): Promise<JevObservation> {
      const verified = replayJevDraw(answer, identity);
      const receiptId = eventReceiptId(identity, "answer");
      store.appendReceipt(createReceipt({
        workspaceId: identity.workspaceId, projectId: identity.projectId, actorId: identity.actorId, id: receiptId, toolName: ADVISORY_SCORER_DRAW_TOOL, riskLevel: "external",
        status: verified.draw.fallbackReason ? "failed" : "executed",
        idempotencyKey: `jev-answer:${receiptId}`,
        input: { inputHash: verified.draw.inputHash, eventId: identity.eventId, incumbentArm: identity.incumbentArm },
        outputHash: verified.hash,
        // These are advisory observations, never successful governed tool-execution evidence.
        metadata: manualReceiptMetadata(ADVISORY_SCORER_RECEIPT_PRODUCER, { jevDraw: verified })
      }));
      await flush();
      return replay(identity, receiptId);
    }
  };
}
export type JevJournal = ReturnType<typeof createJevJournal>;
