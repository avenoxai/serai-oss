// Canonical query-key registry for the hub data layer (hub-warp-v1 contract file).
// Client-safe: no server imports, no runtime deps. Every client cache entry for hub data
// MUST be keyed through this registry — sync-bus invalidation (lib/sync/sync-map.ts)
// resolves table changes to these keys, so an ad-hoc key is invisible to live sync.

export type HubScopeKey = {
  workspaceId: string;
  projectId?: string | null;
};

// One domain per dashboard surface; aligned 1:1 with /api/dashboards/<domain> route paths.
export const DASHBOARD_DOMAINS = [
  "agents",
  "command-center",
  "approvals",
  "receipts",
  "crew",
  "soul",
  "skills",
  "memory",
  "knowledge",
  "tools",
  "recipes",
  "activity",
  "fleet",
  "health",
  "lifecycle",
  "automations",
  "scratchpad",
  "graph",
  "documents",
  "documents-graph",
  "documents-tags",
  "workspace",
  "workspace-setup-progress",
  "members",
  "positions",
  "elevation",
  "projects"
] as const;

export type DashboardDomain = (typeof DASHBOARD_DOMAINS)[number];

function scopeSegment(scope: HubScopeKey): readonly [string, string, string | null] {
  return ["hub", scope.workspaceId, scope.projectId ?? null] as const;
}

export const hubKeys = {
  // Root of everything scoped to a workspace/project pair. Invalidate this to nuke a scope.
  scope: (scope: HubScopeKey) => scopeSegment(scope),
  // A dashboard page's primary payload.
  dashboard: (scope: HubScopeKey, domain: DashboardDomain) =>
    [...scopeSegment(scope), "dashboard", domain] as const,
  // Parameterized variants under a domain (search, filters, pagination). `params` must be
  // JSON-stable (sorted, primitive) — callers own normalization.
  dashboardWith: (scope: HubScopeKey, domain: DashboardDomain, params: Record<string, string | number | null>) =>
    [...scopeSegment(scope), "dashboard", domain, params] as const,
  // Shell invalidation is user-global, while project-bearing cache entries are workspace-scoped.
  // Calling without a workspace returns the prefix used by sync and mutation invalidations.
  shell: (workspaceId?: string | null) =>
    workspaceId === undefined ? (["hub-shell"] as const) : (["hub-shell", workspaceId] as const)
};

// Prefix used by useHubSync to invalidate a whole domain across parameterized variants:
// queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scope, domain) }) matches both
// dashboard() and dashboardWith() entries because of TanStack prefix matching.
