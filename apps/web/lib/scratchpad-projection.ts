import type { ScratchpadListItem } from "@serai/core";

export type ScratchpadCanonicalGroup = {
  canonical: ScratchpadListItem;
  duplicates: ScratchpadListItem[];
};

const SEVERITY_RANK = {
  low: 0,
  medium: 1,
  high: 2
} as const;

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function parsedAt(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function earliest(values: readonly string[]): string {
  return values.reduce((selected, value) => parsedAt(value) < parsedAt(selected) ? value : selected);
}

function latest(values: readonly string[]): string {
  return values.reduce((selected, value) => parsedAt(value) > parsedAt(selected) ? value : selected);
}

function aggregateCanonical(
  canonical: ScratchpadListItem,
  duplicates: readonly ScratchpadListItem[]
): ScratchpadListItem {
  if (duplicates.length === 0) return canonical;

  const members = [canonical, ...duplicates];
  const severity = members.reduce<ScratchpadListItem["severity"]>((selected, item) => {
    if (!item.severity) return selected;
    if (!selected || SEVERITY_RANK[item.severity] > SEVERITY_RANK[selected]) return item.severity;
    return selected;
  }, canonical.severity);

  return {
    ...canonical,
    severity,
    labels: unique(members.flatMap((item) => item.labels)).sort(),
    occurrenceCount: members.reduce((total, item) => total + item.occurrenceCount, 0),
    firstSeenAt: earliest(members.map((item) => item.firstSeenAt)),
    lastSeenAt: latest(members.map((item) => item.lastSeenAt)),
    reporterActorIds: unique(members.flatMap((item) => item.reporterActorIds)),
    reporterSurfaces: unique(members.flatMap((item) => item.reporterSurfaces)),
    relatedNoteIds: unique([
      ...members.flatMap((item) => item.relatedNoteIds),
      ...duplicates.map((item) => item.id)
    ]),
    updatedAt: latest(members.map((item) => item.updatedAt))
  };
}

/**
 * Preserve every persisted row while making the canonical finding the default unit of display.
 * A duplicate whose canonical row is outside the current filter remains visible as a solo row
 * instead of disappearing.
 */
export function groupScratchpadListItems(items: readonly ScratchpadListItem[]): ScratchpadCanonicalGroup[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const duplicatesByCanonical = new Map<string, ScratchpadListItem[]>();
  const canonicalRows: ScratchpadListItem[] = [];

  for (const item of items) {
    const canonical = item.duplicateOfId ? byId.get(item.duplicateOfId) : undefined;
    if (!canonical || canonical.duplicateOfId !== undefined) {
      canonicalRows.push(item);
      continue;
    }
    const duplicates = duplicatesByCanonical.get(canonical.id) ?? [];
    duplicates.push(item);
    duplicatesByCanonical.set(canonical.id, duplicates);
  }

  return canonicalRows
    .map((canonical) => {
      const duplicates = [...(duplicatesByCanonical.get(canonical.id) ?? [])]
        .sort((left, right) => parsedAt(right.lastSeenAt) - parsedAt(left.lastSeenAt));
      return {
        canonical: aggregateCanonical(canonical, duplicates),
        duplicates
      };
    })
    .sort((left, right) =>
      parsedAt(right.canonical.lastSeenAt) - parsedAt(left.canonical.lastSeenAt)
      || left.canonical.id.localeCompare(right.canonical.id)
    );
}
