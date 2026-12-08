import type { WarRoomEventView } from "@serai/core";

// A freshly-applied event can change a DERIVED live item (an active run / tool call / delegation,
// or a status/decision transition) — as opposed to an ambient timeline/debug log line that only
// appends to the visible stream. Only the former is worth a full snapshot refetch.
//
// Deliberately conservative: any liveItemId, any status/decision in the payload, or any lifecycle
// event type counts, so nothing that mutates a live item is ever dropped from reconciliation.
function eventAffectsLiveItems(event: WarRoomEventView): boolean {
  if (event.liveItemId) return true;
  const payload = event.safePayload;
  if (typeof payload.status === "string" && payload.status.length > 0) return true;
  if (typeof payload.decision === "string" && payload.decision.length > 0) return true;
  const type = event.eventType;
  return (
    type.includes("tool_call") ||
    type.includes("run") ||
    type.includes("delegation") ||
    type.includes("status") ||
    type.includes("approval") ||
    type.includes("decision")
  );
}

/**
 * Whether a batch of freshly-applied realtime events warrants a reconcile (full snapshot refetch).
 * Previously EVERY applied event scheduled a reconcile, so a steady stream of ambient log lines
 * drove a perpetual ~1.2s-cadence 250-event refetch. Gating on this predicate keeps live items
 * fresh while letting pure log traffic flow through the instant in-memory apply alone.
 */
export function appliedEventsNeedReconcile(applied: WarRoomEventView[]): boolean {
  return applied.some(eventAffectsLiveItems);
}
