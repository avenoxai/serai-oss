import { hubStoreHydrationFacetNames } from "../store/hydration.js";
import {
  expandSemanticInvalidationSections,
  hydrationFacetsLeftUnapplied,
  invalidationSectionsForTables,
  normalizeRefreshSections,
  shouldRefreshSection,
  type SupabaseRefreshSectionName
} from "./refresh-config.js";

export const ALWAYS_FRESH_REFRESH_SECTIONS: readonly SupabaseRefreshSectionName[] = [
  "kernel",
  "approvals",
  "receipts",
  "policy",
  "resourceAudience",
  "encryption",
  "executionControl",
  // Explicit scratchpad consumers retain the freshness previously inherited from
  // executionControl's alias; splitting the diet must not cache mutable triage state.
  "scratchpad",
  // Both Forge hydration modes project into dataset.skillForgeObservations. A recent-window
  // evaluation may therefore replace a previously complete snapshot; explicit aggregation must
  // always re-read its full-history facet instead of trusting a shared TTL stamp.
  "skillForgeObservations"
];

export interface HubFreshnessPolicy {
  ttlMs: number;
  maxScopes?: number;
  alwaysFresh?: readonly SupabaseRefreshSectionName[];
  now?: () => number;
  onDecision?: (decision: FreshnessDecision) => void;
}

export interface FreshnessDecision {
  scopeKey: string;
  requested: SupabaseRefreshSectionName[] | "full";
  hydrated: SupabaseRefreshSectionName[];
  skippedFresh: SupabaseRefreshSectionName[];
}

export interface FreshnessPlan {
  hydrate: SupabaseRefreshSectionName[];
  skippedFresh: SupabaseRefreshSectionName[];
}

export interface FacetFreshnessDescription {
  evaluatedAt: string;
  facets: Record<SupabaseRefreshSectionName, {
    stampedAt: string | null;
    ageMs: number | null;
    alwaysFresh: boolean;
  }>;
}

export interface FacetFreshnessTelemetryEntry {
  hydrated: number;
  skippedFresh: number;
  failed: number;
  invalidatedLocal: number;
  lastHydratedAt?: string;
}

export interface FacetFreshnessTelemetrySnapshot {
  scopeKey?: string;
  facets: Record<SupabaseRefreshSectionName, FacetFreshnessTelemetryEntry>;
}

let processTelemetry: FacetFreshnessTelemetrySnapshot = {
  facets: Object.fromEntries(
    hubStoreHydrationFacetNames.map((section) => [section, {
      hydrated: 0,
      skippedFresh: 0,
      failed: 0,
      invalidatedLocal: 0
    }])
  ) as Record<SupabaseRefreshSectionName, FacetFreshnessTelemetryEntry>
};

function cloneTelemetry(snapshot: FacetFreshnessTelemetrySnapshot): FacetFreshnessTelemetrySnapshot {
  return {
    ...(snapshot.scopeKey ? { scopeKey: snapshot.scopeKey } : {}),
    facets: Object.fromEntries(
      hubStoreHydrationFacetNames.map((section) => [section, { ...snapshot.facets[section] }])
    ) as Record<SupabaseRefreshSectionName, FacetFreshnessTelemetryEntry>
  };
}

/** Latest tracker snapshot in this process. A process with no tracker reports zeroed counters. */
export function snapshotProcessFacetFreshnessTelemetry(): FacetFreshnessTelemetrySnapshot {
  return cloneTelemetry(processTelemetry);
}

function expandSections(sections: readonly SupabaseRefreshSectionName[] | undefined): SupabaseRefreshSectionName[] {
  const selected = normalizeRefreshSections(sections ? [...sections] : undefined);
  return hubStoreHydrationFacetNames.filter((section) => shouldRefreshSection(selected, section));
}

function clockDate(epochMs: number): Date | undefined {
  if (!Number.isFinite(epochMs)) return undefined;
  const date = new Date(epochMs);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

export class FacetFreshnessTracker {
  private readonly ttlMs: number;
  private readonly maxScopes: number;
  private readonly alwaysFresh: ReadonlySet<SupabaseRefreshSectionName>;
  private readonly now: () => number;
  private readonly onDecision?: (decision: FreshnessDecision) => void;
  private readonly stampsByScope = new Map<string, Map<SupabaseRefreshSectionName, number>>();
  private readonly telemetry = new Map<SupabaseRefreshSectionName, FacetFreshnessTelemetryEntry>(
    hubStoreHydrationFacetNames.map((section) => [section, {
      hydrated: 0,
      skippedFresh: 0,
      failed: 0,
      invalidatedLocal: 0
    }])
  );
  private lastStampedScopeKey?: string;

  constructor(policy: HubFreshnessPolicy) {
    this.ttlMs = policy.ttlMs;
    const maxScopes = policy.maxScopes ?? 8;
    this.maxScopes = Number.isFinite(maxScopes) ? Math.max(1, Math.floor(maxScopes)) : 8;
    this.alwaysFresh = new Set(
      policy.alwaysFresh === undefined
        ? expandSections(ALWAYS_FRESH_REFRESH_SECTIONS)
        : policy.alwaysFresh.length === 0
          ? []
          : expandSections(policy.alwaysFresh)
    );
    this.now = policy.now ?? Date.now;
    this.onDecision = policy.onDecision;
  }

  plan(input: {
    scopeKey: string;
    sections: SupabaseRefreshSectionName[] | undefined;
    requiredSections?: SupabaseRefreshSectionName[];
    /** Current context reads must observe changes made outside this process. */
    forceFresh?: boolean;
  }): FreshnessPlan | null {
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) return null;
    const stamps = this.touchScope(input.scopeKey);

    const requested = expandSections(input.sections);
    const now = this.now();
    const validNow = clockDate(now) !== undefined;
    const hydrate: SupabaseRefreshSectionName[] = [];
    const skippedFresh: SupabaseRefreshSectionName[] = [];
    for (const section of requested) {
      const stamp = stamps.get(section);
      if (input.forceFresh || this.alwaysFresh.has(section) || !validNow || stamp === undefined ||
          !clockDate(stamp) || now < stamp || now - stamp >= this.ttlMs) {
        hydrate.push(section);
      } else {
        skippedFresh.push(section);
      }
    }
    if (!hydrate.includes("kernel")) hydrate.unshift("kernel");

    for (const section of skippedFresh) this.telemetry.get(section)!.skippedFresh += 1;
    this.publishTelemetry();

    this.onDecision?.({
      scopeKey: input.scopeKey,
      requested: input.sections ? [...input.sections] : "full",
      hydrated: [...hydrate],
      skippedFresh: [...skippedFresh]
    });
    return { hydrate, skippedFresh };
  }

  stampHydrated(
    scopeKey: string,
    hydrated: Iterable<SupabaseRefreshSectionName>,
    failed: Iterable<SupabaseRefreshSectionName>
  ): void {
    const stamps = this.touchScope(scopeKey);
    const hydratedSections = [...hydrated];
    // A degraded documents read also left the sources it carried unapplied: never stamp them fresh.
    const failedSet = new Set(hydrationFacetsLeftUnapplied(failed));
    const historyHydrated = hydratedSections.includes("skillForgeObservations")
      && !failedSet.has("skillForgeObservations");
    const now = this.now();
    const stampedAt = clockDate(now)?.toISOString();
    for (const section of hydratedSections) {
      const entry = this.telemetry.get(section)!;
      if (failedSet.has(section)) {
        entry.failed += 1;
      } else if (section === "skillForgeObservationWindow" && historyHydrated) {
        // A full refresh selects both logical facets but executes only the history query.
        // Do not count or stamp the bounded facet as physically hydrated.
        continue;
      } else {
        entry.hydrated += 1;
        if (stampedAt !== undefined) {
          stamps.set(section, now);
          entry.lastHydratedAt = stampedAt;
        } else {
          // The read completed, but an unknown time cannot establish freshness or retain
          // the previous read's stamp as evidence for this replacement projection.
          stamps.delete(section);
          delete entry.lastHydratedAt;
        }
      }
    }
    for (const section of failedSet) {
      if (!this.telemetry.has(section) || hydratedSections.includes(section)) continue;
      this.telemetry.get(section)!.failed += 1;
    }
    if (historyHydrated) {
      // History and the bounded window replace the same in-memory projection. A successful
      // history read therefore makes any bounded-window stamp semantically stale, including
      // after an unsectioned refresh that reports both facets as hydrated from one history query.
      stamps.delete("skillForgeObservationWindow");
    }
    this.publishTelemetry();
  }

  invalidateTables(tables: Iterable<string>): void {
    const invalidation = invalidationSectionsForTables(tables);
    this.invalidateSections(invalidation.clearAll ? "all" : invalidation.sections);
  }

  invalidateSections(sections: Iterable<SupabaseRefreshSectionName> | "all"): void {
    if (sections === "all") {
      this.stampsByScope.clear();
      for (const section of hubStoreHydrationFacetNames) this.telemetry.get(section)!.invalidatedLocal += 1;
      this.publishTelemetry();
      return;
    }
    const requested = [...sections];
    if (requested.length === 0) return;
    for (const section of expandSemanticInvalidationSections(requested)) {
      for (const stamps of this.stampsByScope.values()) stamps.delete(section);
      this.telemetry.get(section)!.invalidatedLocal += 1;
    }
    this.publishTelemetry();
  }

  snapshotTelemetry(): FacetFreshnessTelemetrySnapshot {
    return cloneTelemetry({
      scopeKey: this.lastStampedScopeKey,
      facets: Object.fromEntries(
        hubStoreHydrationFacetNames.map((section) => [section, this.telemetry.get(section)!])
      ) as Record<SupabaseRefreshSectionName, FacetFreshnessTelemetryEntry>
    });
  }

  describe(scopeKey: string): FacetFreshnessDescription {
    const evaluatedAtMs = this.now();
    const evaluatedAt = clockDate(evaluatedAtMs);
    if (!evaluatedAt) throw new Error("Invalid facet freshness observation clock.");
    const stamps = this.stampsByScope.get(scopeKey);
    return {
      evaluatedAt: evaluatedAt.toISOString(),
      facets: Object.fromEntries(
        hubStoreHydrationFacetNames.map((section) => {
          const stamp = stamps?.get(section);
          const stampedAt = stamp === undefined ? undefined : clockDate(stamp);
          return [section, {
            stampedAt: stampedAt?.toISOString() ?? null,
            ageMs: stampedAt === undefined ? null : Math.max(0, evaluatedAtMs - stamp!),
            alwaysFresh: this.alwaysFresh.has(section)
          }];
        })
      ) as FacetFreshnessDescription["facets"]
    };
  }

  private touchScope(scopeKey: string): Map<SupabaseRefreshSectionName, number> {
    const existing = this.stampsByScope.get(scopeKey);
    if (existing) {
      this.stampsByScope.delete(scopeKey);
      this.stampsByScope.set(scopeKey, existing);
      this.lastStampedScopeKey = scopeKey;
      return existing;
    }

    while (this.stampsByScope.size >= this.maxScopes) {
      const leastRecentlyUsed = this.stampsByScope.keys().next().value as string | undefined;
      if (leastRecentlyUsed === undefined) break;
      this.stampsByScope.delete(leastRecentlyUsed);
    }
    const stamps = new Map<SupabaseRefreshSectionName, number>();
    this.stampsByScope.set(scopeKey, stamps);
    this.lastStampedScopeKey = scopeKey;
    return stamps;
  }

  private publishTelemetry(): void {
    processTelemetry = this.snapshotTelemetry();
  }
}
