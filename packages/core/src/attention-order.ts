/** Shared read projection: higher requested urgency is kept; category floors only lift it. */
export interface AttentionUrgencyInput {
  id: string;
  kind?: string;
  domain?: string;
  urgency?: "now" | "today" | "soon";
  ageMs?: number;
  at?: string;
  blocking?: boolean;
}
const URGENCY_RANK = { now: 0, today: 1, soon: 2 } as const;
const URGENT = new Set(["approval", "lane-failed", "gate-failed", "quarantined", "answer-error", "escalation"]);

export function rankAttentionItems<T extends AttentionUrgencyInput>(items: readonly T[], now: string): T[] {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error("Attention now must be an ISO timestamp.");
  const priority = (entry: T): number => {
    const category = entry.kind ?? entry.domain ?? "";
    const floor = URGENT.has(category) || entry.blocking === true ? 0
      : category === "question" || category === "delegation-question" ? 1 : 2;
    return Math.min(entry.urgency ? URGENCY_RANK[entry.urgency] : 2, floor);
  };
  const age = (entry: T): number => {
    if (entry.ageMs !== undefined && Number.isFinite(entry.ageMs)) return Math.max(0, entry.ageMs);
    const atMs = Date.parse(entry.at ?? "");
    return Number.isFinite(atMs) ? Math.max(0, nowMs - atMs) : 0;
  };
  return [...items].sort((a, b) => priority(a) - priority(b) || age(b) - age(a)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
