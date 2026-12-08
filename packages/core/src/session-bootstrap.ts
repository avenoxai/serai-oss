import { randomUUID } from "node:crypto";

import type { UUID } from "./types.js";

export type BootstrapSessionIdentitySource = "flag" | "env-serai" | "env-host" | "generated";

export interface BootstrapSessionIdentity {
  id: UUID;
  source: BootstrapSessionIdentitySource;
}

/**
 * Give an explicit one-call bootstrap a durable correlation id when the caller has none.
 *
 * This helper is intentionally not used by generic lifecycle hooks: on filesystem hook
 * surfaces the host owns session identity, and an absent payload must stay unattributed.
 * Bootstrap callers receive the generated id and must echo it on later calls; no process-
 * global session state is hidden here.
 *
 * CALLER CONTRACT — provenance is part of the identity, not a response-envelope detail.
 * A `source: "generated"` id is hub invention, not caller correlation, so every caller that
 * persists the id MUST also persist the source (`metadata.sessionIdSource` on the hook event and
 * the bootstrap receipt) and MUST NOT key caller-correlated side effects on it — session-intent
 * binding and the per-session contract-hash cache stay gated on a caller/host-supplied id.
 * Without both, a synthetic session becomes indistinguishable from a real one in the audit trail,
 * the adoption funnel, and DB review, and the distinction is not backfillable once rows land.
 */
export function ensureBootstrapSessionIdentity(input: {
  id?: UUID | null;
  source?: Exclude<BootstrapSessionIdentitySource, "generated"> | "none";
}): BootstrapSessionIdentity {
  if (input.id) {
    return {
      id: input.id,
      source: input.source && input.source !== "none" ? input.source : "flag"
    };
  }
  return { id: randomUUID(), source: "generated" };
}
