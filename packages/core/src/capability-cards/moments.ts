export type CapabilityMomentKind =
  | "secret-write-guard"
  | "direct-connector-ask"
  | "direct-bypass-observed"
  | "destructive-no-checkpoint"
  | "skill-forge-cluster"
  | "memory-write-guard"
  | "skill-write-guard"
  | "fleet-write-boundary"
  | "approval-gate-hit"
  | "retry-loop"
  | "unlogged-session"
  | "concurrent-agents"
  | "retro-question"
  | "unfinished-handoff";

export interface CapabilityMomentRow {
  momentKind: CapabilityMomentKind;
  cardSlug: string;
}

export const CAPABILITY_MOMENT_ROWS = [
  { momentKind: "secret-write-guard", cardSlug: "vault" },
  { momentKind: "direct-connector-ask", cardSlug: "governed-routing" },
  { momentKind: "direct-bypass-observed", cardSlug: "governed-routing" },
  { momentKind: "destructive-no-checkpoint", cardSlug: "checkpoints-versions" },
  { momentKind: "skill-forge-cluster", cardSlug: "skills-loop" },
  { momentKind: "memory-write-guard", cardSlug: "memory" },
  { momentKind: "skill-write-guard", cardSlug: "skills-loop" },
  { momentKind: "fleet-write-boundary", cardSlug: "delegation-fleet" },
  { momentKind: "approval-gate-hit", cardSlug: "approvals" },
  { momentKind: "retry-loop", cardSlug: "scratchpad" },
  { momentKind: "unlogged-session", cardSlug: "worklog" },
  { momentKind: "concurrent-agents", cardSlug: "war-room" },
  { momentKind: "retro-question", cardSlug: "receipts-audit" },
  { momentKind: "unfinished-handoff", cardSlug: "handoffs" }
] as const satisfies readonly CapabilityMomentRow[];

/**
 * Catalogued moments that no Coach emitter raises today (RDM1001-30): Coach never surfaces a card
 * from them. The rows stay so a future emitter keeps its card routing; a drift test fails when an
 * emitter appears or disappears without this set changing.
 */
export const DORMANT_CAPABILITY_MOMENT_KINDS: ReadonlySet<CapabilityMomentKind> = new Set<CapabilityMomentKind>([
  "secret-write-guard",
  "direct-connector-ask",
  "skill-forge-cluster",
  "memory-write-guard",
  "skill-write-guard",
  "fleet-write-boundary",
  "approval-gate-hit"
]);

export function capabilityMomentsForKind(momentKind: CapabilityMomentKind): readonly CapabilityMomentRow[] {
  return CAPABILITY_MOMENT_ROWS.filter((row) => row.momentKind === momentKind);
}

export function capabilityMomentForKind(momentKind: CapabilityMomentKind): CapabilityMomentRow | undefined {
  return capabilityMomentsForKind(momentKind)[0];
}
