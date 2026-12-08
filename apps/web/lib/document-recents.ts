import { readPins as readIdList, serializePins as serializeIdList } from "./document-pins";

// Recently-opened documents ("recents"), per-(workspace, project), persisted in localStorage so the
// quick-switcher can lead with them like Obsidian's. Reuses the generic id-list parse/serialize from
// document-pins. Pure + storage-agnostic so the logic is unit-testable in the node env.

const DOC_RECENTS_PREFIX = "serai:doc-recents";
export const MAX_RECENTS = 8;

export function recentsStorageKey(workspaceId: string, projectId?: string): string {
  return `${DOC_RECENTS_PREFIX}:${workspaceId}:${projectId ?? "_"}`;
}

// Parse a stored recents payload into an ordered, de-duplicated id list (most-recent-first).
export function readRecents(raw: string | null): string[] {
  return readIdList(raw);
}

// Record an opened id at the FRONT, de-duplicating and capping to `max` (drops the oldest).
export function pushRecent(current: readonly string[], id: string, max: number = MAX_RECENTS): string[] {
  return [id, ...current.filter((entry) => entry !== id)].slice(0, Math.max(0, max));
}

export function serializeRecents(recents: readonly string[]): string {
  return serializeIdList(recents);
}
