import type { ContextRetrievalSummary } from "../types/context.js";

/** Fixed protocol hints only: raw provider errors must not enter agent instructions. */
export function renderExternalMemoryDegradationHint(
  externalMemory: ContextRetrievalSummary["externalMemory"]
): string | undefined {
  // ONLY missing-credential: a wired connection whose credential will not resolve is a real
  // misconfiguration the operator can act on. missing-connection means the workspace has no memory
  // provider at all — the normal state for every workspace that does not use mem0 — and hinting it
  // would put a standing nag (and its token cost) in every boot/reanchor frame for a non-condition.
  if (externalMemory?.status === "skipped" && externalMemory.reason === "missing-credential") {
    return "external memory unavailable (configuration required); configure the scoped provider before retrying; local retrieval remains separate; empty recall does not prove memory is absent";
  }
  if (externalMemory?.status !== "degraded") return undefined;
  if (externalMemory.reason === "quota-exceeded" || externalMemory.reason === "rate-limited") {
    return `external memory degraded (${externalMemory.reason}); do not repeat the provider request until quota or rate capacity is available; local retrieval remains separate; empty recall does not prove memory is absent`;
  }
  if (externalMemory.reason === "cancelled") {
    return "external memory degraded (cancelled, not timed out); local retrieval remains separate; reissue only when recall is still needed; empty recall does not prove memory is absent";
  }
  if (externalMemory.reason === "invalid-filters") {
    return 'external memory degraded (invalid-filters); use nested filters such as {"metadata":{"type":"decision"}}, not metadata.type, type or memory_type; local retrieval remains separate';
  }
  const cause = externalMemory.reason === "timeout" ? " (timeout)" : "";
  return `external memory degraded${cause}; local retrieval remains separate; run explicit \`hub context\` read before assuming memory is absent`;
}
