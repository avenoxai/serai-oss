// Personal document pins ("favorites"), backed by the browser's localStorage so each viewer keeps
// their own set with no schema/store change. Pure, storage-agnostic helpers so the (DOM-bound)
// component stays thin and the logic is unit-testable in the node env.

const DOC_PINS_PREFIX = "serai:doc-pins";

// Per-(workspace, project) storage key. A global-scope source (no project) buckets under "_".
export function pinsStorageKey(workspaceId: string, projectId?: string): string {
  return `${DOC_PINS_PREFIX}:${workspaceId}:${projectId ?? "_"}`;
}

// Parse a stored pins payload into an ordered, de-duplicated id list. Tolerates null / malformed
// JSON / a non-array / non-string entries by degrading to an empty (or filtered) list — never throws.
export function readPins(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "string" || entry.length === 0 || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

// Add (most-recent-first) or remove an id, preserving order and de-duplicating.
export function togglePin(current: readonly string[], id: string): string[] {
  if (current.includes(id)) return current.filter((entry) => entry !== id);
  return [id, ...current.filter((entry) => entry !== id)];
}

export function isPinned(current: readonly string[], id: string): boolean {
  return current.includes(id);
}

export function serializePins(pins: readonly string[]): string {
  return JSON.stringify(pins);
}
