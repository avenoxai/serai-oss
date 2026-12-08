import type { ToolInvocationOutboxRecord, ToolInvocationOutboxState } from "../types.js";

const TERMINAL_STATES: ReadonlySet<ToolInvocationOutboxState> = new Set([
  "finalized",
  "compensated",
  "needs_manual"
]);

export function isTerminalOutboxState(state: ToolInvocationOutboxState): boolean {
  return TERMINAL_STATES.has(state);
}

/**
 * A recovery proposal over a durable row and a supplied effect-confirmation fact. The caller
 * owns provider confirmation, durable transitions, receipt writes and approval consumption.
 */
export type ReconcileAction =
  | { action: "noop"; reason: string }
  | { action: "finalize"; reason: string }
  | { action: "finalize_no_effect"; reason: string }
  | { action: "compensate"; reason: string }
  | { action: "needs_manual"; reason: string };

export function reconcileOutboxEntry(
  record: ToolInvocationOutboxRecord,
  effectConfirmed: boolean
): ReconcileAction {
  switch (record.state) {
    case "finalized":
    case "compensated":
    case "needs_manual":
      // Terminal: recovery is a no-op. This is what makes a second recovery pass idempotent.
      return { action: "noop", reason: `already ${record.state}` };
    case "effect_observed":
      // The side effect committed and we durably saw it; the only consistent terminal state is
      // to append the one final receipt and consume the approval once.
      return { action: "finalize", reason: "effect observed; finalize pending" };
    case "no_effect_observed":
      return record.resultEnvelope?.disposition === "accepted_noop"
        ? { action: "finalize", reason: "accepted no-op observed; finalize pending" }
        : { action: "finalize_no_effect", reason: "definitive no-effect outcome observed; blocked receipt pending" };
    case "pending_effect":
      if (effectConfirmed) {
        // The provider/native effect did commit even though we crashed before observing it.
        // Idempotent finalize converges to the same terminal state with no duplicate effect.
        return { action: "finalize", reason: "pending effect confirmed by provider" };
      }
      // Historical rows marked idempotent from a caller key do not prove provider dedupe.
      // Even real dedupe on one key cannot authorize releasing approval for a different key.
      // A negative/missing confirmation means unknown, not proof of no external effect.
      return { action: "needs_manual", reason: "effect unconfirmed; manual recovery" };
    default: {
      const exhaustive: never = record.state;
      return { action: "needs_manual", reason: `unknown state ${String(exhaustive)}` };
    }
  }
}
