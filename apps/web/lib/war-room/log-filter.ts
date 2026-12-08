import type { WarRoomExecutionLog } from "@serai/core";

export type WarRoomLogTab = "all" | "timeline" | "execution" | "debug";

export const warRoomLogTabs: { id: WarRoomLogTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "timeline", label: "Timeline" },
  { id: "execution", label: "Execution" },
  { id: "debug", label: "Debug" }
];

function matchesTab(log: WarRoomExecutionLog, tab: WarRoomLogTab): boolean {
  if (tab === "all") return true;
  if (tab === "debug") return log.lane === "debug" || log.level === "debug";
  return log.lane === tab;
}

// Logs are immutable per event, so cache the searchable string keyed by the log object: the
// (potentially large) safePayload is JSON.stringified once per log instead of on every keystroke
// / re-filter pass. The WeakMap drops entries automatically when logs leave the snapshot.
const searchableTextCache = new WeakMap<WarRoomExecutionLog, string>();

function searchableText(log: WarRoomExecutionLog): string {
  const cached = searchableTextCache.get(log);
  if (cached !== undefined) return cached;
  const text = [
    log.message,
    log.surface,
    log.lane,
    log.level,
    log.eventType,
    log.actorId,
    JSON.stringify(log.safePayload ?? {})
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  searchableTextCache.set(log, text);
  return text;
}

export function filterWarRoomExecutionLogs(
  logs: readonly WarRoomExecutionLog[],
  input: { tab?: WarRoomLogTab; query?: string }
): WarRoomExecutionLog[] {
  const tab = input.tab ?? "all";
  const query = input.query?.trim().toLowerCase() ?? "";
  return logs.filter((log) => matchesTab(log, tab) && (!query || searchableText(log).includes(query)));
}

export function countWarRoomExecutionLogs(logs: readonly WarRoomExecutionLog[]): Record<WarRoomLogTab, number> {
  // Single traversal accumulating all four tallies, instead of three separate filter passes.
  const counts: Record<WarRoomLogTab, number> = { all: logs.length, timeline: 0, execution: 0, debug: 0 };
  for (const log of logs) {
    if (log.lane === "timeline") counts.timeline += 1;
    if (log.lane === "execution") counts.execution += 1;
    if (log.lane === "debug" || log.level === "debug") counts.debug += 1;
  }
  return counts;
}
